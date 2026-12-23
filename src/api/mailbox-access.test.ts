/**
 * Per-Agent mailbox access on the conversation and draft endpoints
 * (specs/auth/agents-and-auth.md §3.4), through the real `createInboxApi`
 * pipeline.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createPgliteDb, type Db } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import type { EmailSender } from '../providers/index.js'
import { type AgentStore, createAgentStore } from '../store/agents.js'
import { createAssistantStore } from '../store/assistants.js'
import { createConversationStore } from '../store/conversations.js'
import { createMailboxStore } from '../store/mailboxes.js'
import { createSavedReplyStore } from '../store/saved-replies.js'
import { createInboxApi } from './index.js'
import type { WebhooksApiDeps } from './webhooks.js'

const TOKEN = 'test-token-for-the-mailbox-access-suite'
const RANDOM_UUID = '00000000-0000-4000-8000-000000000000'
const FROM = 'support@example.test'

describe('per-Agent mailbox access', () => {
  let db: Db
  let agentStore: AgentStore
  let api: (request: Request) => Promise<Response>
  let sent: number
  let sales: string
  let billing: string
  /** One conversation per mailbox, plus one with no mailbox; each holds an Assistant draft. */
  let conv: Record<'sales' | 'billing' | 'none', { id: string; draftId: string }>

  beforeEach(async () => {
    db = await createPgliteDb()
    await migrate(db)
    sent = 0
    const store = createConversationStore(db)
    agentStore = createAgentStore(db)
    const mailboxStore = createMailboxStore(db)
    const assistants = createAssistantStore(db)
    const sender: EmailSender = {
      maxSendMs: 30_000,
      async send() {
        sent += 1
        return {}
      },
    }
    api = createInboxApi({
      store,
      apiToken: TOKEN,
      sender,
      senderResolver: { resolve: async () => ({ sender, from: FROM }) },
      keyring: { current: { keyId: 'k1', secret: 'a'.repeat(32) } },
      mailDomain: 'mail.example.test',
      supportAddress: FROM,
      agents: { store: agentStore, providers: [], mailboxStore },
      assistants: { store: assistants },
      webhooks: {
        store: {} as unknown as WebhooksApiDeps['store'],
        queue: { async enqueue() {} },
      },
      savedReplies: { store: createSavedReplyStore(db), mailboxStore },
    })

    sales = (
      await mailboxStore.upsertConnectedMailbox({ address: 'sales@example.test', provider: 'imap' })
    ).id
    billing = (
      await mailboxStore.upsertConnectedMailbox({
        address: 'billing@example.test',
        provider: 'imap',
      })
    ).id
    const [assistant] = await db.query<{ id: string }>(
      `INSERT INTO assistants (name, module, token_hash) VALUES ('Bot', 'bot', 'hash') RETURNING id`,
    )
    const seed = async (mailboxId: string | null) => {
      const { conversationId } = await store.createConversation({
        subject: 'Help',
        customerEmail: 'customer@example.test',
        ...(mailboxId !== null ? { mailboxId } : {}),
        firstMessage: {
          direction: 'inbound',
          messageId: `<${mailboxId}@customer.example.test>`,
          fromAddress: 'customer@example.test',
          bodyText: 'Hello',
        },
      })
      const draft = await store.appendDraft(conversationId, {
        assistantId: assistant.id,
        bodyText: 'Drafted',
        fromAddress: FROM,
        idempotencyKey: 'd1',
      })
      if (!draft.ok) throw new Error('draft not created')
      return { id: conversationId, draftId: draft.thread.id }
    }
    conv = { sales: await seed(sales), billing: await seed(billing), none: await seed(null) }
  })

  afterEach(async () => {
    await db.close()
  })

  async function agent(role: 'agent' | 'admin', mailboxIds: string[]): Promise<string> {
    const created = await agentStore.createAgent({
      email: `${role}@example.test`,
      name: role,
      role,
      status: 'active',
    })
    if (!created.ok) throw new Error('agent not created')
    await agentStore.replaceAgentMailboxAccess(created.agent.id, mailboxIds)
    return created.agent.id
  }

  function call(method: string, path: string, agentId?: string, body?: unknown) {
    return api(
      new Request(`https://x.example.test/api/v1${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          'Idempotency-Key': 'k1',
          ...(agentId !== undefined ? { 'X-Helpthread-Agent-Id': agentId } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    )
  }

  /** Every endpoint that names one conversation or draft, with a valid body. */
  const itemCalls = (c: { id: string; draftId: string }): [string, string, unknown?][] => [
    ['GET', `/conversations/${c.id}`],
    ['PUT', `/conversations/${c.id}/tags`, { tags: ['vip'] }],
    ['PUT', `/conversations/${c.id}/assignee`, { assigneeAgentId: null }],
    ['POST', `/conversations/${c.id}/notes`, { text: 'A note' }],
    ['POST', `/conversations/${c.id}/replies`, { text: 'A reply' }],
    ['PATCH', `/conversations/${c.id}`, { status: 'closed' }],
    ['POST', `/drafts/${c.draftId}/approve`],
    ['POST', `/drafts/${c.draftId}/discard`],
    ['DELETE', `/conversations/${c.id}`],
  ]

  const listedIds = async (agentId?: string) => {
    const res = await call('GET', '/conversations', agentId)
    const body = (await res.json()) as { conversations: { id: string }[] }
    return body.conversations.map((c) => c.id).sort()
  }
  const listedDraftIds = async (agentId?: string) => {
    const res = await call('GET', '/drafts?status=awaiting_review', agentId)
    const body = (await res.json()) as { drafts: { id: string }[] }
    return body.drafts.map((d) => d.id).sort()
  }

  it('lists only conversations and drafts in granted mailboxes, plus those with no mailbox', async () => {
    const id = await agent('agent', [sales])
    expect(await listedIds(id)).toEqual([conv.sales.id, conv.none.id].sort())
    expect(await listedDraftIds(id)).toEqual([conv.sales.draftId, conv.none.draftId].sort())
  })

  it('answers every endpoint on another mailbox with the 404 of an unknown id, and changes nothing', async () => {
    const id = await agent('agent', [sales])
    const before = await db.query('SELECT * FROM conversations ORDER BY id')
    const threadsBefore = await db.query('SELECT * FROM threads ORDER BY id')
    const unknown = itemCalls({ id: RANDOM_UUID, draftId: RANDOM_UUID })
    for (const [i, [method, path, body]] of itemCalls(conv.billing).entries()) {
      const res = await call(method, path, id, body)
      expect(res.status, `${method} ${path}`).toBe(404)
      const missing = await call(method, unknown[i][1], id, body)
      expect(await res.json()).toEqual(await missing.json())
    }
    expect(sent).toBe(0)
    expect(await db.query('SELECT * FROM conversations ORDER BY id')).toEqual(before)
    expect(await db.query('SELECT * FROM threads ORDER BY id')).toEqual(threadsBefore)
  })

  it.each(['sales', 'none'] as const)(
    'lets a granted Agent work a conversation (%s)',
    async (k) => {
      const id = await agent('agent', [sales])
      for (const [method, path, body] of itemCalls(conv[k])) {
        // Approving uses the draft up, so discarding has its own test below.
        if (path.endsWith('/discard')) continue
        const res = await call(method, path, id, body)
        expect([200, 201, 204], `${method} ${path}`).toContain(res.status)
      }
    },
  )

  it('lets a granted Agent discard a draft', async () => {
    const id = await agent('agent', [sales])
    const res = await call('POST', `/drafts/${conv.sales.draftId}/discard`, id)
    expect(res.status).toBe(200)
    expect(await listedDraftIds(id)).toEqual([conv.none.draftId])
  })

  it('gives an admin every mailbox whatever their grants say', async () => {
    const id = await agent('admin', [])
    expect(await listedIds(id)).toHaveLength(3)
    expect(await listedDraftIds(id)).toHaveLength(3)
    expect((await call('GET', `/conversations/${conv.billing.id}`, id)).status).toBe(200)
  })

  it('takes a revoked grant away on the next request', async () => {
    const id = await agent('agent', [sales, billing])
    expect((await call('GET', `/conversations/${conv.billing.id}`, id)).status).toBe(200)
    await agentStore.replaceAgentMailboxAccess(id, [sales])
    expect((await call('GET', `/conversations/${conv.billing.id}`, id)).status).toBe(404)
  })

  it('refuses a disabled or unknown Agent instead of falling back to full access', async () => {
    const id = await agent('agent', [sales])
    await agent('admin', [])
    await agentStore.updateAgent(id, { status: 'disabled' })
    for (const bad of [id, RANDOM_UUID, 'not-a-uuid']) {
      expect((await call('GET', '/conversations', bad)).status).toBe(401)
      expect((await call('GET', `/conversations/${conv.sales.id}`, bad)).status).toBe(401)
    }
  })

  it('keeps full access for a service call that names no Agent', async () => {
    expect(await listedIds()).toHaveLength(3)
    expect((await call('GET', `/conversations/${conv.billing.id}`)).status).toBe(200)
  })
})
