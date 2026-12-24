/**
 * End-to-end tests for the notifications bell (specs/api/agent-inbox-v1.md
 * §4i), driven through the real `createInboxApi` pipeline.
 */

import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { createPasswordAuthProvider } from '../auth/password-provider.js'
import { createPgliteDb, type Db } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import type { Keyring } from '../mail/reply-token.js'
import type { EmailSender } from '../providers/index.js'
import { type AgentRecord, type AgentStore, createAgentStore } from '../store/agents.js'
import { createAssistantStore } from '../store/assistants.js'
import { type ConversationStore, createConversationStore } from '../store/conversations.js'
import { createMailboxStore, type MailboxStore } from '../store/mailboxes.js'
import { createSavedReplyStore } from '../store/saved-replies.js'
import { ENCRYPTION_KEY_BYTES } from '../store/token-crypto.js'
import { createWebhookEndpointStore } from '../store/webhook-endpoints.js'
import { createInboxApi } from './index.js'
import type { NotificationJson } from './notifications.js'

const WEBHOOKS_ENC_KEY = randomBytes(ENCRYPTION_KEY_BYTES)
const TOKEN = 'test-token-for-the-notifications-suite'
const MAIL_DOMAIN = 'mail.example.test'
const SUPPORT_ADDRESS = 'support@example.test'
const KEYRING: Keyring = { current: { keyId: 'k1', secret: 'a'.repeat(32) } }
const AGENT_HEADER = 'X-Helpthread-Agent-Id'

function createFakeSender(): EmailSender {
  return {
    maxSendMs: 30_000,
    async send() {
      return {}
    },
  }
}

describe('Notifications API', () => {
  let db: Db | undefined

  afterEach(async () => {
    await db?.close()
    db = undefined
  })

  async function freshApi(): Promise<{
    db: Db
    agentStore: AgentStore
    mailboxStore: MailboxStore
    store: ConversationStore
    api: (request: Request) => Promise<Response>
  }> {
    db = await createPgliteDb()
    await migrate(db)
    const agentStore = createAgentStore(db)
    const mailboxStore = createMailboxStore(db)
    const store = createConversationStore(db)
    const api = createInboxApi({
      store,
      apiToken: TOKEN,
      sender: createFakeSender(),
      senderResolver: {
        resolve: async () => ({ sender: createFakeSender(), from: SUPPORT_ADDRESS }),
      },
      keyring: KEYRING,
      mailDomain: MAIL_DOMAIN,
      supportAddress: SUPPORT_ADDRESS,
      agents: {
        store: agentStore,
        providers: [createPasswordAuthProvider({ agentStore })],
        mailboxStore,
      },
      webhooks: {
        store: createWebhookEndpointStore(db, WEBHOOKS_ENC_KEY),
        queue: { async enqueue() {} },
      },
      assistants: { store: createAssistantStore(db) },
      savedReplies: { store: createSavedReplyStore(db), mailboxStore },
    })
    return { db, agentStore, mailboxStore, store, api }
  }

  /** Build a `Request`, always Bearer-authenticated, optionally with an acting-Agent header and/or a JSON body. */
  function req(
    method: string,
    path: string,
    opts: { agentId?: string; body?: unknown; token?: string | null } = {},
  ): Request {
    const headers: Record<string, string> = {}
    const token = 'token' in opts ? opts.token : TOKEN
    if (token !== null) headers.Authorization = `Bearer ${token}`
    if (opts.agentId !== undefined) headers[AGENT_HEADER] = opts.agentId
    const init: RequestInit = { method, headers }
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(opts.body)
    }
    return new Request(`https://x.example.test${path}`, init)
  }

  async function createActiveAgent(
    agentStore: AgentStore,
    overrides: { email?: string; role?: 'admin' | 'agent'; name?: string } = {},
  ): Promise<AgentRecord> {
    const result = await agentStore.createAgent({
      name: overrides.name ?? 'Test Agent',
      email: overrides.email ?? 'agent@example.test',
      role: overrides.role ?? 'agent',
      status: 'active',
      passwordHash: 'scrypt$N=16384,r=8,p=1$c2FsdA$aGFzaA',
    })
    if (!result.ok) throw new Error('expected ok')
    return result.agent
  }

  /** Two Agents and one conversation a customer has just opened. */
  async function setup(role: 'admin' | 'agent' = 'agent') {
    const ctx = await freshApi()
    const me = await createActiveAgent(ctx.agentStore, {
      role,
      name: 'Me',
      email: 'me@example.test',
    })
    const priya = await createActiveAgent(ctx.agentStore, {
      role: 'admin',
      name: 'Priya',
      email: 'priya@example.test',
    })
    const open = async (subject: string) =>
      (
        await ctx.store.createConversation({
          subject,
          customerEmail: 'jordan@customer.test',
          firstMessage: {
            direction: 'inbound',
            messageId: null,
            fromAddress: 'jordan@customer.test',
            bodyText: 'Hello',
          },
        })
      ).conversationId
    const feed = async (agentId = me.id) => {
      const res = await ctx.api(req('GET', '/api/v1/notifications', { agentId }))
      expect(res.status).toBe(200)
      return (await res.json()) as {
        notifications: NotificationJson[]
        unreadCount: number
      }
    }
    const kinds = async (agentId?: string) => (await feed(agentId)).notifications.map((n) => n.kind)
    const assign = async (id: string, to: string | null, by: string) => {
      const res = await ctx.api(
        req('PUT', `/api/v1/conversations/${id}/assignee`, {
          agentId: by,
          body: { assigneeAgentId: to },
        }),
      )
      expect(res.status).toBe(200)
    }
    const note = async (id: string, by: string) => {
      const res = await ctx.api(
        req('POST', `/api/v1/conversations/${id}/notes`, { agentId: by, body: { text: 'A note' } }),
      )
      expect(res.status).toBe(201)
    }
    const seen = (through: unknown, agentId = me.id) =>
      ctx.api(req('POST', '/api/v1/notifications/seen', { agentId, body: { through } }))
    return { ...ctx, me, priya, open, feed, kinds, assign, note, seen }
  }

  it('needs an acting Agent', async () => {
    const { api } = await freshApi()
    expect((await api(req('GET', '/api/v1/notifications'))).status).toBe(401)
    const seen = await api(
      req('POST', '/api/v1/notifications/seen', { body: { through: '2026-01-01T00:00:00Z' } }),
    )
    expect(seen.status).toBe(401)
  })

  it('tells everyone about a customer message nobody has taken', async () => {
    const { open, feed, priya } = await setup()
    const id = await open('Broken invoice')
    for (const result of [await feed(), await feed(priya.id)]) {
      expect(result.unreadCount).toBe(1)
      expect(result.notifications).toEqual([
        {
          kind: 'customer_message',
          at: expect.any(String),
          unread: true,
          actorName: null,
          conversation: {
            id,
            number: expect.any(Number),
            subject: 'Broken invoice',
            customerEmail: 'jordan@customer.test',
          },
        },
      ])
    }
  })

  it('tells the new assignee who assigned it, and stops telling everyone else', async () => {
    const { open, feed, kinds, assign, me, priya } = await setup()
    const id = await open('Mine now')
    await assign(id, me.id, priya.id)
    const { notifications } = await feed()
    expect(notifications).toHaveLength(1)
    expect(notifications[0]).toMatchObject({ kind: 'assigned', actorName: 'Priya' })
    expect(await kinds(priya.id)).toEqual([])
  })

  it('does not notify an Agent about their own assignment or note', async () => {
    const { open, kinds, assign, note, me } = await setup()
    const id = await open('Self-assigned')
    await assign(id, me.id, me.id)
    expect(await kinds()).toEqual(['customer_message'])
    await note(id, me.id)
    expect(await kinds()).toEqual([])
  })

  it('drops a customer message once anyone replies, but not for a draft in review', async () => {
    const { db, open, kinds } = await setup()
    const id = await open('Answered')
    const [assistant] = await db.query<{ id: string }>(
      "INSERT INTO assistants (name, module, token_hash) VALUES ('Helper', 'helper', 'x') RETURNING id",
    )
    const [draft] = await db.query<{ id: string }>(
      `INSERT INTO threads (conversation_id, direction, from_address, body_text, author_kind, author_assistant_id, draft_status)
         VALUES ($1, 'outbound', $2, 'Draft', 'assistant',
           $3, 'awaiting_review') RETURNING id`,
      [id, SUPPORT_ADDRESS, assistant?.id ?? ''],
    )
    expect(await kinds()).toEqual(['customer_message'])
    await db.query(
      "UPDATE threads SET draft_status = 'approved', delivery_status = 'sent' WHERE id = $1",
      [draft?.id ?? ''],
    )
    expect(await kinds()).toEqual([])
  })

  it('counts an approved draft from its approval, not from when it was written', async () => {
    const { db, open, kinds } = await setup()
    const id = await open('Drafted early')
    const [assistant] = await db.query<{ id: string }>(
      "INSERT INTO assistants (name, module, token_hash) VALUES ('Helper', 'helper', 'x') RETURNING id",
    )
    await db.query(
      `INSERT INTO threads (conversation_id, direction, from_address, body_text, author_kind, author_assistant_id,
                            draft_status, delivery_status, created_at, draft_resolved_at)
         VALUES ($1, 'outbound', $2, 'Draft', 'assistant', $3, 'approved', 'sent', now() - interval '1 hour', now())`,
      [id, SUPPORT_ADDRESS, assistant?.id ?? ''],
    )
    expect(await kinds()).toEqual([])
  })

  it('keeps a customer message whose reply failed to send', async () => {
    const { db, open, kinds, me } = await setup()
    const id = await open('Send failed')
    await db.query(
      `INSERT INTO threads (conversation_id, direction, from_address, body_text, author_kind, author_agent_id, delivery_status)
         VALUES ($1, 'outbound', $2, 'Reply', 'agent', $3, 'failed')`,
      [id, SUPPORT_ADDRESS, me.id],
    )
    expect(await kinds()).toEqual(['customer_message'])
    await db.query("UPDATE threads SET delivery_status = 'sent' WHERE direction = 'outbound'")
    expect(await kinds()).toEqual([])
  })

  it('keeps the original assignment when the same Agent is set again', async () => {
    const { open, feed, assign, me, priya } = await setup()
    const id = await open('Twice')
    await assign(id, me.id, priya.id)
    const first = (await feed()).notifications[0]
    await assign(id, me.id, me.id)
    expect((await feed()).notifications[0]).toEqual(first)
  })

  it("notifies about someone else's note only on the Agent's own conversation", async () => {
    const { open, feed, kinds, assign, note, me, priya } = await setup()
    const unassigned = await open('Nobody has it')
    await note(unassigned, priya.id)
    expect(await kinds()).toEqual(['customer_message'])
    await assign(unassigned, me.id, me.id)
    expect((await feed()).notifications[0]).toMatchObject({ kind: 'note', actorName: 'Priya' })
  })

  it('leaves out closed, spam and deleted conversations, and anything older than the window', async () => {
    const { db, store, open, feed } = await setup()
    await store.setConversationStatus(await open('Closed'), 'closed')
    await store.setConversationStatus(await open('Spam'), 'spam')
    await store.deleteConversation(await open('Deleted'))
    const old = await open('Old')
    await db.query(
      "UPDATE threads SET created_at = now() - interval '31 days' WHERE conversation_id = $1",
      [old],
    )
    expect(await feed()).toEqual({ notifications: [], unreadCount: 0 })
  })

  it('hides mailboxes a non-admin has not been given, and shows them to an admin', async () => {
    const { db, mailboxStore, agentStore, open, kinds, me, priya } = await setup()
    const mailbox = await mailboxStore.upsertConnectedMailbox({
      address: SUPPORT_ADDRESS,
      provider: 'gmail',
    })
    await db.query('UPDATE conversations SET mailbox_id = $1 WHERE id = $2', [
      mailbox.id,
      await open('Private'),
    ])
    expect(await kinds()).toEqual([])
    expect(await kinds(priya.id)).toEqual(['customer_message'])
    await agentStore.replaceAgentMailboxAccess(me.id, [mailbox.id])
    expect(await kinds()).toEqual(['customer_message'])
  })

  it('marks as seen only what the Agent was shown, for that Agent only', async () => {
    const { open, feed, seen, priya } = await setup()
    await open('First')
    const shown = (await feed()).notifications[0]
    await new Promise((resolve) => setTimeout(resolve, 5))
    await open('Second')

    expect((await seen(shown?.at)).status).toBe(204)
    const after = await feed()
    expect(after.unreadCount).toBe(1)
    expect(after.notifications.map((n) => [n.conversation.subject, n.unread])).toEqual([
      ['Second', true],
      ['First', false],
    ])
    expect((await feed(priya.id)).unreadCount).toBe(2)
  })

  it('never moves the seen time backwards or into the future', async () => {
    const { open, feed, seen } = await setup()
    await seen('2999-01-01T00:00:00Z')
    await new Promise((resolve) => setTimeout(resolve, 5))
    await open('Later')
    expect((await feed()).unreadCount).toBe(1)
    await seen((await feed()).notifications[0]?.at)
    await seen('2000-01-01T00:00:00Z')
    expect((await feed()).unreadCount).toBe(0)
  })

  it('counts unread conversations past the end of the list', async () => {
    const { open, feed } = await setup()
    for (let i = 0; i < 22; i++) await open(`Conversation ${i}`)
    const result = await feed()
    expect(result.notifications).toHaveLength(20)
    expect(result.unreadCount).toBe(22)
  })

  it('refuses a body without a usable time', async () => {
    const { seen } = await setup()
    for (const through of [undefined, 'yesterday', 5]) {
      expect((await seen(through)).status).toBe(400)
    }
  })
})
