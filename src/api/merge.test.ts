/**
 * End-to-end tests for merging conversations (specs/api/agent-inbox-v1.md
 * §4k), through the real `createInboxApi` and mail ingestion pipelines.
 */

import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { createPasswordAuthProvider } from '../auth/password-provider.js'
import { createPgliteDb, type Db } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { ingestInboundMessage } from '../mail/ingest.js'
import type { Keyring } from '../mail/reply-token.js'
import type { BlobStore, EmailSender, OutboundEmail } from '../providers/index.js'
import { type AgentStore, createAgentStore } from '../store/agents.js'
import { createAssistantStore } from '../store/assistants.js'
import { type ConversationStore, createConversationStore } from '../store/conversations.js'
import { createInboundDeliveryStore } from '../store/inbound-deliveries.js'
import { createMailboxStore, type MailboxStore } from '../store/mailboxes.js'
import { createSavedReplyStore } from '../store/saved-replies.js'
import { ENCRYPTION_KEY_BYTES } from '../store/token-crypto.js'
import { createWebhookEndpointStore } from '../store/webhook-endpoints.js'
import { createInboxApi } from './index.js'

const WEBHOOKS_ENC_KEY = randomBytes(ENCRYPTION_KEY_BYTES)
const TOKEN = 'test-token-for-the-merge-suite'
const MAIL_DOMAIN = 'mail.example.test'
const SUPPORT_ADDRESS = 'support@example.test'
const KEYRING: Keyring = { current: { keyId: 'k1', secret: 'a'.repeat(32) } }
const AGENT_HEADER = 'X-Helpthread-Agent-Id'
const CUSTOMER = 'jordan@customer.test'

describe('/api/v1/conversations/{id}/merge', () => {
  let db: Db | undefined
  let sent: OutboundEmail[] = []
  /** Runs while an email is being sent; may throw to refuse it. */
  let duringSend: () => Promise<unknown> = async () => {}
  const sender: EmailSender = {
    maxSendMs: 30_000,
    async send(email) {
      await duringSend()
      sent.push(email)
      return {}
    },
  }

  afterEach(async () => {
    await db?.close()
    db = undefined
    sent = []
    duringSend = async () => {}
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
        resolve: async () => ({ sender, from: SUPPORT_ADDRESS }),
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

  /** Two mailboxes, an admin, and an Agent who can only see the first mailbox. */
  async function setup() {
    const ctx = await freshApi()
    const mailbox = await ctx.mailboxStore.upsertConnectedMailbox({
      address: SUPPORT_ADDRESS,
      provider: 'gmail',
    })
    const otherMailbox = await ctx.mailboxStore.upsertConnectedMailbox({
      address: 'private@example.test',
      provider: 'gmail',
    })
    const agent = async (email: string, role: 'admin' | 'agent') => {
      const created = await ctx.agentStore.createAgent({
        email,
        name: email,
        role,
        status: 'active',
      })
      if (!created.ok) throw new Error('could not create the Agent')
      return created.agent
    }
    const admin = await agent('admin@example.test', 'admin')
    const limited = await agent('limited@example.test', 'agent')
    await ctx.agentStore.replaceAgentMailboxAccess(limited.id, [mailbox.id])

    const conversation = async (
      subject: string,
      overrides: { customerEmail?: string; mailboxId?: string } = {},
    ) => {
      const { conversationId } = await ctx.store.createConversation({
        subject,
        customerEmail: CUSTOMER,
        mailboxId: mailbox.id,
        firstMessage: {
          direction: 'inbound',
          messageId: null,
          fromAddress: overrides.customerEmail ?? CUSTOMER,
          bodyText: `about ${subject}`,
        },
        ...overrides,
      })
      return conversationId
    }
    const merge = (target: string, source: unknown, agentId = admin.id) =>
      ctx.api(
        req('POST', `/api/v1/conversations/${target}/merge`, {
          agentId,
          body: { conversationId: source },
        }),
      )
    const candidates = async (id: string, agentId = admin.id) => {
      const res = await ctx.api(req('GET', `/api/v1/conversations/${id}/merge`, { agentId }))
      const body = (await res.json()) as { conversations?: { id: string }[] }
      return body.conversations?.map((c) => c.id) ?? res.status
    }
    const postReply = (id: string, text: string, key: string) =>
      ctx.api(
        req('POST', `/api/v1/conversations/${id}/replies`, {
          agentId: admin.id,
          key,
          body: { text },
        }),
      )
    const reply = async (id: string, text: string, key: string) => {
      expect((await postReply(id, text, key)).status).toBe(201)
    }
    /** Mail from the customer answering the last message sent. */
    const answer = async (text: string) => {
      const raw = [
        `From: ${CUSTOMER}`,
        `To: ${SUPPORT_ADDRESS}`,
        'Subject: Re: anything',
        `Message-ID: <${text}@customer.test>`,
        `In-Reply-To: ${sent.at(-1)?.messageId}`,
        '',
        text,
      ].join('\r\n')
      const outcome = await ingestInboundMessage(
        {
          mailboxId: mailbox.id,
          providerMessageId: text,
          content: { kind: 'inline', bytes: new TextEncoder().encode(raw) },
        } as Parameters<typeof ingestInboundMessage>[0],
        {
          db: ctx.db,
          inboundDeliveryStore: createInboundDeliveryStore(ctx.db),
          blobStore: {} as BlobStore,
          keyring: KEYRING,
        },
      )
      if (outcome.kind !== 'stored') throw new Error(outcome.kind)
      return outcome.conversationId
    }
    const texts = async (id: string) =>
      (await ctx.store.getConversation(id))?.threads.map((t) => t.bodyText)
    return {
      ...ctx,
      admin,
      limited,
      otherMailbox,
      conversation,
      merge,
      candidates,
      postReply,
      reply,
      answer,
      texts,
    }
  }

  it('moves every message over and retires the other conversation', async () => {
    const { conversation, merge, reply, texts, api, store } = await setup()
    const target = await conversation('kettle')
    const source = await conversation('kettle again')
    // The same key in both conversations must not clash.
    await reply(target, 'first', 'same-key')
    await reply(source, 'second', 'same-key')

    const res = await merge(target, source)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ id: target, subject: 'kettle', threadCount: 5 })
    expect(await texts(target)).toEqual([
      'about kettle',
      'about kettle again',
      'first',
      'second',
      'Merged conversation #2 (kettle again) into this one.',
    ])
    expect(await texts(source)).toEqual([])
    expect((await api(req('GET', `/api/v1/conversations/${source}`))).status).toBe(404)
    expect((await merge(target, source)).status).toBe(404)
    expect((await store.listConversations({ limit: 10 })).map((c) => c.id)).toEqual([target])
  })

  it("puts the customer's answer to a moved message in the merged conversation", async () => {
    const { conversation, merge, reply, answer, store } = await setup()
    const [first, second, third] = [
      await conversation('one'),
      await conversation('two'),
      await conversation('three'),
    ]
    await reply(first, 'hello', 'k')
    await merge(second, first)
    expect(await answer('after-one-merge')).toBe(second)
    // Merged again: still found, though the first one now points two steps away.
    await merge(third, second)
    expect(await answer('after-two-merges')).toBe(third)
    // Deleting the merged conversation keeps meaning deleted.
    await store.deleteConversation(third)
    expect([first, second, third]).not.toContain(await answer('after-delete'))
  })

  it('keeps tags, an assignee and open work', async () => {
    const { conversation, merge, store, admin } = await setup()
    const target = await conversation('a')
    const source = await conversation('b')
    await store.setConversationTags(target, ['vip', 'refund'])
    await store.setConversationTags(source, ['refund', 'kettle'])
    await store.setConversationAssignee(source, admin.id)
    await store.setConversationStatus(target, 'closed')
    expect(await (await merge(target, source)).json()).toMatchObject({
      tags: ['vip', 'refund', 'kettle'],
      assigneeAgentId: admin.id,
      status: 'active',
    })
  })

  it('leaves a closed conversation closed when both were', async () => {
    const { conversation, merge, store } = await setup()
    const target = await conversation('a')
    const source = await conversation('b')
    await store.setConversationStatus(target, 'closed')
    await store.setConversationStatus(source, 'closed')
    expect(await (await merge(target, source)).json()).toMatchObject({ status: 'closed' })
  })

  it("doesn't let a moved reply's key swallow a new reply", async () => {
    const { conversation, merge, reply, texts } = await setup()
    const target = await conversation('a')
    const source = await conversation('b')
    await reply(source, 'old', 'k')
    await merge(target, source)
    await reply(target, 'new', 'k')
    await reply(target, 'newer', `${source}:k`)
    expect(sent).toHaveLength(3)
    expect(await texts(target)).toEqual(expect.arrayContaining(['old', 'new', 'newer']))
  })

  it("won't strand an undelivered reply in another mailbox's conversation", async () => {
    const { conversation, merge, postReply, otherMailbox, texts } = await setup()
    const failed = await conversation('a')
    const sameMailbox = await conversation('b')
    const elsewhere = await conversation('c', { mailboxId: otherMailbox.id })
    duringSend = async () => {
      throw new Error('refused')
    }
    expect((await postReply(failed, 'undelivered', 'k')).status).toBe(502)
    expect((await merge(elsewhere, failed)).status).toBe(409)
    expect(await texts(elsewhere)).toEqual(['about c'])
    // The other way round, and within one mailbox, the retry still works.
    expect((await merge(failed, elsewhere)).status).toBe(200)
    expect((await merge(sameMailbox, failed)).status).toBe(200)
  })

  it('still confirms a reply whose conversation is merged while it is being sent', async () => {
    const { conversation, merge, postReply } = await setup()
    const target = await conversation('a')
    const source = await conversation('b')
    duringSend = async () => expect((await merge(target, source)).status).toBe(200)
    const res = await postReply(source, 'on its way', 'k')
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ bodyText: 'on its way', deliveryStatus: 'sent' })
  })

  it("won't move a draft awaiting review into another mailbox's conversation", async () => {
    const { conversation, merge, otherMailbox, store, db } = await setup()
    const source = await conversation('a')
    const sameMailbox = await conversation('b')
    const elsewhere = await conversation('c', { mailboxId: otherMailbox.id })
    const assistant = await createAssistantStore(db).create({
      name: 'Helper',
      module: 'test',
      tokenHash: 'x',
    })
    await store.appendDraft(source, {
      assistantId: assistant.id,
      bodyText: 'suggested',
      fromAddress: SUPPORT_ADDRESS,
      idempotencyKey: 'd',
    })
    expect((await merge(elsewhere, source)).status).toBe(409)
    expect((await merge(sameMailbox, source)).status).toBe(200)
  })

  it('wakes a pending conversation at the earlier of the two snooze times', async () => {
    const { conversation, merge, store } = await setup()
    const [soon, later] = [new Date(Date.now() + 3_600_000), new Date(Date.now() + 7_200_000)]
    const pending = async (subject: string, snoozedUntil: Date | null) => {
      const id = await conversation(subject)
      await store.setConversationStatus(id, 'pending', { snoozedUntil })
      return id
    }
    const target = await pending('a', null)
    expect((await merge(target, await pending('b', later))).status).toBe(200)
    expect((await store.getConversation(target))?.snoozedUntil).toEqual(later)
    await merge(target, await pending('c', soon))
    expect((await store.getConversation(target))?.snoozedUntil).toEqual(soon)
    // Open work stays open.
    const open = await conversation('d')
    expect(await (await merge(open, target)).json()).toMatchObject({ status: 'active' })
    expect((await store.getConversation(open))?.snoozedUntil).toBeNull()
  })

  it('opens a snoozed conversation when open work is merged into it', async () => {
    const { conversation, merge, store } = await setup()
    const [target, closed] = [await conversation('a'), await conversation('b')]
    const snoozedUntil = new Date(Date.now() + 3_600_000)
    await store.setConversationStatus(target, 'pending', { snoozedUntil })
    await store.setConversationStatus(closed, 'closed')
    expect(await (await merge(target, closed)).json()).toMatchObject({ status: 'pending' })
    const open = await conversation('c')
    expect(await (await merge(target, open)).json()).toMatchObject({ status: 'active' })
    expect((await store.getConversation(target))?.snoozedUntil).toBeNull()
  })

  it('finds a message that is moved while its conversation is being read', async () => {
    const { conversation, merge, store, db } = await setup()
    const target = await conversation('a')
    const source = await conversation('b')
    const threadId = (await store.getConversation(source))?.threads[0]?.id as string
    let merged = false
    const reader = createConversationStore({
      transaction: (fn) => db.transaction(fn),
      close: () => db.close(),
      query: async (sql, params) => {
        if (!merged && sql.includes('FROM threads WHERE conversation_id')) {
          merged = true
          await merge(target, source)
        }
        return db.query(sql, params)
      },
    })
    expect((await reader.getConversationByThreadId(threadId))?.id).toBe(target)
  })

  it('only offers and accepts conversations with the same customer', async () => {
    const { conversation, merge, candidates, store, texts } = await setup()
    const target = await conversation('a')
    const same = await conversation('b', { customerEmail: 'Jordan@Customer.test' })
    const other = await conversation('c', { customerEmail: 'sam@customer.test' })
    const spam = await conversation('d')
    await store.setConversationStatus(spam, 'spam')
    expect(await candidates(target)).toEqual([same])
    expect((await merge(target, other)).status).toBe(400)
    expect((await merge(target, spam)).status).toBe(404)
    expect((await merge(spam, target)).status).toBe(404)
    expect(await candidates(spam)).toBe(404)
    expect((await merge(target, target)).status).toBe(400)
    expect((await merge(target, 'nope')).status).toBe(400)
    expect(await texts(target)).toEqual(['about a'])
  })

  it("hides conversations in mailboxes the Agent can't see", async () => {
    const { conversation, merge, candidates, limited, otherMailbox, api } = await setup()
    const target = await conversation('a')
    const allowed = await conversation('b')
    const hidden = await conversation('c', { mailboxId: otherMailbox.id })
    expect(await candidates(target, limited.id)).toEqual([allowed])
    expect(await candidates(hidden, limited.id)).toBe(404)
    expect((await merge(target, hidden, limited.id)).status).toBe(404)
    expect((await merge(hidden, target, limited.id)).status).toBe(404)
    expect((await merge(target, allowed, limited.id)).status).toBe(200)
    expect((await api(req('GET', `/api/v1/conversations/${target}/merge`))).status).toBe(401)
  })
})
