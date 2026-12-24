/**
 * End-to-end tests for starting a conversation (specs/api/agent-inbox-v1.md
 * §4j), driven through the real `createInboxApi` pipeline.
 */

import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { createPasswordAuthProvider } from '../auth/password-provider.js'
import { createPgliteDb, type Db } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import type { ParsedEmail } from '../mail/parse.js'
import type { Keyring } from '../mail/reply-token.js'
import { decideThreading } from '../mail/thread.js'
import type { EmailSender, OutboundEmail } from '../providers/index.js'
import { type AgentRecord, type AgentStore, createAgentStore } from '../store/agents.js'
import { createAssistantStore } from '../store/assistants.js'
import { type ConversationStore, createConversationStore } from '../store/conversations.js'
import { createMailboxStore, type MailboxStore } from '../store/mailboxes.js'
import { createSavedReplyStore } from '../store/saved-replies.js'
import { ENCRYPTION_KEY_BYTES } from '../store/token-crypto.js'
import { createWebhookEndpointStore } from '../store/webhook-endpoints.js'
import { createInboxApi } from './index.js'

const WEBHOOKS_ENC_KEY = randomBytes(ENCRYPTION_KEY_BYTES)
const TOKEN = 'test-token-for-the-new-conversation-suite'
const MAIL_DOMAIN = 'mail.example.test'
const SUPPORT_ADDRESS = 'support@example.test'
const KEYRING: Keyring = { current: { keyId: 'k1', secret: 'a'.repeat(32) } }
const AGENT_HEADER = 'X-Helpthread-Agent-Id'

describe('POST /api/v1/conversations', () => {
  let db: Db | undefined
  let sent: OutboundEmail[] = []
  /** What the mail provider does with the next messages. */
  let refuse = false
  /** The mailboxes asked to send, in order. */
  let sentThrough: (string | null)[] = []
  const sender: EmailSender = {
    maxSendMs: 30_000,
    async send(email) {
      if (refuse) throw new Error('refused')
      sent.push(email)
      return {}
    },
  }

  afterEach(async () => {
    await db?.close()
    db = undefined
    sent = []
    refuse = false
    sentThrough = []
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
      sender,
      senderResolver: {
        resolve: async (mailboxId) => {
          sentThrough.push(mailboxId)
          return { sender, from: SUPPORT_ADDRESS }
        },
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
    opts: { agentId?: string; body?: unknown; token?: string | null; key?: string } = {},
  ): Request {
    const headers: Record<string, string> = {}
    const token = 'token' in opts ? opts.token : TOKEN
    if (token !== null) headers.Authorization = `Bearer ${token}`
    if (opts.agentId !== undefined) headers[AGENT_HEADER] = opts.agentId
    if (opts.key !== undefined) headers['Idempotency-Key'] = opts.key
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

  interface Created {
    conversationId: string
    number: number
    thread: { id: string; deliveryStatus: string; authorAgentId?: string }
  }

  async function setup(role: 'admin' | 'agent' = 'agent') {
    const ctx = await freshApi()
    const mailbox = await ctx.mailboxStore.upsertConnectedMailbox({
      address: SUPPORT_ADDRESS,
      provider: 'gmail',
    })
    // Created after the mailbox, so a non-admin is given it automatically.
    const me = await createActiveAgent(ctx.agentStore, { role })
    const valid = {
      mailboxId: mailbox.id,
      to: 'jordan@customer.test',
      subject: 'Your order',
      text: 'It has shipped.',
    }
    const start = (body: Record<string, unknown> = {}, key: string | undefined = 'key-1') =>
      ctx.api(
        req('POST', '/api/v1/conversations', {
          agentId: me.id,
          key,
          body: { ...valid, ...body },
        }),
      )
    const count = async () =>
      Number((await ctx.db.query<{ n: number }>('SELECT count(*) AS n FROM conversations'))[0]?.n)
    return { ...ctx, mailbox, me, valid, start, count }
  }

  it('sends the message and stores it as a conversation assigned to its author', async () => {
    const { start, store, me, mailbox, db } = await setup()
    const res = await start()
    expect(res.status).toBe(201)
    const created = (await res.json()) as Created
    expect(created.thread.deliveryStatus).toBe('sent')

    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      from: SUPPORT_ADDRESS,
      to: ['jordan@customer.test'],
      subject: 'Your order',
      text: 'It has shipped.',
    })
    expect(sent[0]?.inReplyTo).toBeUndefined()

    expect(await store.getConversation(created.conversationId)).toMatchObject({
      number: created.number,
      subject: 'Your order',
      customerEmail: 'jordan@customer.test',
      status: 'active',
      mailboxId: mailbox.id,
      assigneeAgentId: me.id,
      threads: [{ direction: 'outbound', authorAgentId: me.id, bodyText: 'It has shipped.' }],
    })
    const events = await db.query<{ type: string }>(
      'SELECT type FROM event_outbox ORDER BY occurred_at, type',
    )
    expect(events.map((event) => event.type)).toEqual([
      'conversation.created',
      'conversation.reply_sent',
    ])
  })

  it("threads the customer's answer into the same conversation, by either header", async () => {
    const { start } = await setup()
    const { conversationId } = (await (await start()).json()) as Created
    const messageId = sent[0]?.messageId ?? ''
    expect(sent[0]?.references).toEqual([messageId])
    for (const headers of [
      { inReplyTo: messageId, references: [] },
      // A provider that rewrote our Message-ID leaves only References.
      { inReplyTo: '<rewritten@provider.test>', references: [messageId] },
    ]) {
      expect(decideThreading({ ...headers } as ParsedEmail, KEYRING)).toMatchObject({
        kind: 'append',
        conversationId,
      })
    }
  })

  it('a retry returns the first conversation and sends nothing', async () => {
    const { start, count } = await setup()
    const first = (await (await start()).json()) as Created
    const again = (await (await start({ text: 'Something else' })).json()) as Created
    expect(again).toEqual(first)
    expect(sent).toHaveLength(1)
    expect(await count()).toBe(1)
  })

  it('a refused send keeps the conversation, and a retry delivers it', async () => {
    const { start, count } = await setup()
    refuse = true
    const first = await start()
    expect(first.status).toBe(201)
    const failed = (await first.json()) as Created
    expect(failed.thread.deliveryStatus).toBe('failed')
    refuse = false
    const second = (await (await start()).json()) as Created
    expect(second.conversationId).toBe(failed.conversationId)
    expect(second.thread).toMatchObject({ id: failed.thread.id, deliveryStatus: 'sent' })
    expect(sent).toHaveLength(1)
    expect(await count()).toBe(1)
  })

  it('a retry goes through the first mailbox, and needs access to it', async () => {
    const { start, count, mailbox, mailboxStore, agentStore, me } = await setup()
    const other = await mailboxStore.upsertConnectedMailbox({
      address: 'sales@example.test',
      provider: 'gmail',
    })
    await agentStore.replaceAgentMailboxAccess(me.id, [mailbox.id, other.id])
    refuse = true
    await start()
    await start({ mailboxId: other.id })
    expect(sentThrough).toEqual([mailbox.id, mailbox.id])
    refuse = false
    await agentStore.replaceAgentMailboxAccess(me.id, [other.id])
    expect((await start({ mailboxId: other.id })).status).toBe(400)
    expect(sent).toHaveLength(0)
    expect(await count()).toBe(1)
  })

  it('different keys, or the same key from different Agents, are separate conversations', async () => {
    const { start, count, api, agentStore, valid } = await setup()
    await start({}, 'key-1')
    await start({}, 'key-2')
    const other = await createActiveAgent(agentStore, { email: 'other@example.test' })
    const res = await api(
      req('POST', '/api/v1/conversations', { agentId: other.id, key: 'key-1', body: valid }),
    )
    expect(res.status).toBe(201)
    expect(await count()).toBe(3)
  })

  it('can close the conversation as it sends', async () => {
    const { start, store } = await setup()
    const { conversationId } = (await (await start({ thenSetStatus: 'closed' })).json()) as Created
    expect((await store.getConversation(conversationId))?.status).toBe('closed')
  })

  it('refuses anything invalid without storing or sending it', async () => {
    const { start, count, mailboxStore } = await setup()
    const disconnected = await mailboxStore.upsertConnectedMailbox({
      address: 'old@example.test',
      provider: 'gmail',
    })
    await mailboxStore.markDisconnected(disconnected.id)
    const bad: Record<string, unknown>[] = [
      { to: 'not an address' },
      { to: 'a@x.test, b@x.test' },
      { to: 'Jordan <jordan@customer.test>' },
      { to: 'jordan@customer.test\r\nBcc: other@x.test' },
      { to: 'jordan\0@customer.test' },
      { to: SUPPORT_ADDRESS },
      { to: 'Support@EXAMPLE.test' },
      { subject: '  ' },
      { subject: 'Hello\r\nBcc: other@x.test' },
      { subject: 'x'.repeat(256) },
      { text: '' },
      { mailboxId: undefined },
      { mailboxId: 'nope' },
      { mailboxId: '00000000-0000-4000-8000-000000000000' },
      { mailboxId: disconnected.id },
    ]
    for (const body of bad) {
      expect([body, (await start(body)).status]).toEqual([body, 400])
    }
    expect((await start({}, '')).status).toBe(400)
    expect(await count()).toBe(0)
    expect(sent).toHaveLength(0)
  })

  it('needs an acting Agent who has access to the mailbox', async () => {
    const { api, start, agentStore, me, valid, count } = await setup()
    const anonymous = await api(req('POST', '/api/v1/conversations', { key: 'k', body: valid }))
    expect(anonymous.status).toBe(401)
    await agentStore.replaceAgentMailboxAccess(me.id, [])
    expect((await start()).status).toBe(400)
    expect(await count()).toBe(0)
  })

  describe('forwarding', () => {
    async function withOriginal() {
      const ctx = await setup()
      const { conversationId: original } = await ctx.store.createConversation({
        subject: 'Broken kettle',
        customerEmail: 'sam@customer.test',
        mailboxId: ctx.mailbox.id,
        firstMessage: {
          direction: 'inbound',
          messageId: null,
          fromAddress: 'sam@customer.test',
          bodyText: null,
          bodyHtml: '<style>p{}</style><p>It is &lt;broken&gt;</p><p>Please help</p>',
        },
      })
      const post = (path: string, body: unknown, key?: string) =>
        ctx.api(
          req('POST', `/api/v1/conversations/${original}/${path}`, {
            agentId: ctx.me.id,
            key,
            body,
          }),
        )
      expect((await post('notes', { text: 'SECRET NOTE' })).status).toBe(201)
      expect((await post('replies', { text: 'On its way' }, 'r1')).status).toBe(201)
      await ctx.store.appendThread(original, {
        direction: 'inbound',
        messageId: null,
        fromAddress: 'someone-else@other.test',
        bodyText: 'SECRET FROM A THIRD PARTY',
      })
      refuse = true
      expect((await post('replies', { text: 'NEVER ARRIVED' }, 'r2')).status).toBe(502)
      refuse = false
      sent = []
      return { ...ctx, original }
    }

    it('sends what the customer could see, and nothing else', async () => {
      const { start, original } = await withOriginal()
      const res = await start({ forwardOf: original, text: 'Can you look?', html: '<b>Look</b>' })
      expect(res.status).toBe(201)
      const text = sent[0]?.text ?? ''
      expect(text.startsWith('Can you look?\n\n---------- Forwarded')).toBe(true)
      expect(text).toContain('Subject: Broken kettle')
      expect(text).toMatch(
        /From: sam@customer\.test\nDate: .+\n\nIt is <broken>\nPlease help\n\nFrom: support@/,
      )
      expect(text).toContain('On its way')
      const html = sent[0]?.html ?? ''
      expect(html.startsWith('<b>Look</b>')).toBe(true)
      expect(html).toContain('It is &lt;broken&gt;')
      for (const body of [text, html]) {
        expect(body).not.toContain('SECRET')
        expect(body).not.toContain('NEVER ARRIVED')
      }
    })

    it('leaves one note on the original, also when retried, and no reply there', async () => {
      const { start, original, store } = await withOriginal()
      const { number } = (await (await start({ forwardOf: original })).json()) as Created
      await start({ forwardOf: original })
      const threads = (await store.getConversation(original))?.threads ?? []
      expect(threads.filter((t) => t.bodyText?.startsWith('Forwarded to'))).toMatchObject([
        {
          direction: 'note',
          bodyText: `Forwarded to jordan@customer.test in conversation #${number}.`,
        },
      ])
      expect(threads).toHaveLength(6)
    })

    it('a retry sends the stored copy, even when the original is gone', async () => {
      const { start, original, store, count } = await withOriginal()
      refuse = true
      const first = (await (await start({ forwardOf: original })).json()) as Created
      refuse = false
      await store.deleteConversation(original)

      const again = await start({ forwardOf: original })
      expect(again.status).toBe(201)
      expect(((await again.json()) as Created).conversationId).toBe(first.conversationId)
      expect(sent.at(-1)?.text).toContain('It is <broken>')
      expect(await count()).toBe(2)
    })

    it('forwards nothing when the original is deleted while it runs', async () => {
      const { start, original, store, count } = await withOriginal()
      const append = store.appendThread
      store.appendThread = async (...args) => {
        await store.deleteConversation(original)
        return append(...args)
      }
      expect((await start({ forwardOf: original })).status).toBe(400)
      expect(await count()).toBe(1)
      expect(sent).toHaveLength(0)
    })

    it('answers with the stored copy when the same request finished first', async () => {
      const { start, original, store, count } = await withOriginal()
      const append = store.appendThread
      let first: Created | undefined
      store.appendThread = async (...args) => {
        store.appendThread = append
        first = (await (await start({ forwardOf: original })).json()) as Created
        await store.deleteConversation(original)
        return append(...args)
      }
      const res = await start({ forwardOf: original })
      expect(res.status).toBe(201)
      expect(((await res.json()) as Created).conversationId).toBe(first?.conversationId)
      expect(await count()).toBe(2)
      expect(sent).toHaveLength(1)
    })

    it("refuses a conversation the Agent can't see", async () => {
      const { start, original, db, mailboxStore, count } = await withOriginal()
      const other = await mailboxStore.upsertConnectedMailbox({
        address: 'private@example.test',
        provider: 'gmail',
      })
      await db.query('UPDATE conversations SET mailbox_id = $1', [other.id])
      expect((await start({ forwardOf: original })).status).toBe(400)
      expect((await start({ forwardOf: 'nope' })).status).toBe(400)
      expect(await count()).toBe(1)
      expect(sent).toHaveLength(0)
    })
  })
})
