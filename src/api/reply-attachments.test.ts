/**
 * End-to-end tests for files on replies (specs/api/agent-inbox-v1.md §4l),
 * through the real `createInboxApi` pipeline.
 */

import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { createPasswordAuthProvider } from '../auth/password-provider.js'
import { createPgliteDb, type Db } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { runDeliveryWorker } from '../mail/delivery-worker.js'
import type { Keyring } from '../mail/reply-token.js'
import { assertLeaseExceedsSenderBound } from '../mail/send.js'
import type { BlobStore, EmailSender, OutboundEmail } from '../providers/index.js'
import { type AgentStore, createAgentStore } from '../store/agents.js'
import { createAssistantStore } from '../store/assistants.js'
import { createThreadAttachmentStore } from '../store/attachments.js'
import { type ConversationStore, createConversationStore } from '../store/conversations.js'
import { createMailboxStore, type MailboxStore } from '../store/mailboxes.js'
import { createSavedReplyStore } from '../store/saved-replies.js'
import { ENCRYPTION_KEY_BYTES } from '../store/token-crypto.js'
import { createWebhookEndpointStore } from '../store/webhook-endpoints.js'
import { createInboxApi } from './index.js'
import { MAX_ATTACHMENT_BYTES } from './reply-attachments.js'

const WEBHOOKS_ENC_KEY = randomBytes(ENCRYPTION_KEY_BYTES)
const TOKEN = 'test-token-for-the-attachments-suite'
const MAIL_DOMAIN = 'mail.example.test'
const SUPPORT_ADDRESS = 'support@example.test'
const KEYRING: Keyring = { current: { keyId: 'k1', secret: 'a'.repeat(32) } }

interface Uploaded {
  id: string
  filename: string
  contentType: string
  size: number
}

describe('files on replies', () => {
  let db: Db | undefined
  let sent: OutboundEmail[] = []
  let refuse = false
  let stored = new Map<string, Uint8Array>()
  const sender: EmailSender = {
    maxSendMs: 30_000,
    async send(email) {
      if (refuse) throw new Error('refused')
      sent.push(email)
      return {}
    },
  }
  const blobStore: BlobStore = {
    async put(key, data) {
      stored.set(key, data)
    },
    async get(key) {
      const data = stored.get(key)
      if (data === undefined) throw new Error('no such blob')
      return data
    },
    async getSignedUrl(key) {
      return `https://files.example.test/${key}`
    },
    async delete(key) {
      stored.delete(key)
    },
    async exists(key) {
      return stored.has(key)
    },
  }

  afterEach(async () => {
    await db?.close()
    db = undefined
    sent = []
    refuse = false
    stored = new Map()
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
      attachments: { store: createThreadAttachmentStore(db), blobStore },
      savedReplies: { store: createSavedReplyStore(db), mailboxStore },
    })
    return { db, agentStore, mailboxStore, store, api }
  }

  async function setup() {
    const ctx = await freshApi()
    const conversation = async () =>
      (
        await ctx.store.createConversation({
          subject: 'Broken kettle',
          customerEmail: 'jordan@customer.test',
          firstMessage: {
            direction: 'inbound',
            messageId: null,
            fromAddress: 'jordan@customer.test',
            bodyText: 'help',
          },
        })
      ).conversationId
    const call = (path: string, body: BodyInit, headers: Record<string, string>) =>
      ctx.api(
        new Request(`https://x.example.test/api/v1/conversations/${path}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${TOKEN}`, ...headers },
          body,
        }),
      )
    const upload = (
      id: string,
      content: string | Uint8Array<ArrayBuffer>,
      filename = 'a.txt',
      type = 'text/plain',
    ) =>
      call(`${id}/attachments?filename=${encodeURIComponent(filename)}`, content, {
        'Content-Type': type,
      })
    const uploaded = async (...args: Parameters<typeof upload>) => {
      const res = await upload(...args)
      expect(res.status).toBe(201)
      return (await res.json()) as Uploaded
    }
    const reply = (id: string, attachments: unknown, key = 'k') =>
      call(`${id}/replies`, JSON.stringify({ text: 'Here you go', attachments }), {
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
      })
    return { ...ctx, id: await conversation(), conversation, upload, uploaded, reply }
  }

  const contents = () =>
    sent.map((email) =>
      email.attachments?.map((file) => [
        file.filename,
        file.contentType,
        new TextDecoder().decode(file.content),
      ]),
    )

  it('sends uploaded files and lists them on the message', async () => {
    const { id, uploaded, reply, api } = await setup()
    const one = await uploaded(id, 'first', 'Größe "1".txt', 'text/plain; charset=utf-8')
    const two = await uploaded(id, 'second', 'b.pdf', 'application/pdf')
    expect(one).toMatchObject({ filename: 'Größe "1".txt', contentType: 'text/plain', size: 5 })

    expect((await reply(id, [one.id, two.id])).status).toBe(201)
    expect(contents()).toEqual([
      [
        ['Größe "1".txt', 'text/plain', 'first'],
        ['b.pdf', 'application/pdf', 'second'],
      ],
    ])
    const detail = await api(
      new Request(`https://x.example.test/api/v1/conversations/${id}`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      }),
    )
    const { threads } = (await detail.json()) as { threads: { attachments: Uploaded[] }[] }
    expect(threads[1]?.attachments.map((a) => a.filename).sort()).toEqual([
      'Größe "1".txt',
      'b.pdf',
    ])
  })

  it('leaves a reply without files exactly as it was', async () => {
    const { id, reply, store } = await setup()
    await reply(id, undefined)
    expect(sent[0]).not.toHaveProperty('attachments')
    const thread = (await store.getConversation(id))?.threads[1]
    expect(thread?.sendEnvelope).not.toHaveProperty('attachments')
  })

  it('sends the files again on a retry, once', async () => {
    const { id, uploaded, reply, db } = await setup()
    const file = await uploaded(id, 'first')
    refuse = true
    expect((await reply(id, [file.id])).status).toBe(502)
    refuse = false
    expect((await reply(id, [file.id])).status).toBe(201)
    expect((await reply(id, [file.id])).status).toBe(201)
    expect(contents()).toEqual([[['a.txt', 'text/plain', 'first']]])
    expect(await db.query('SELECT 1 FROM thread_attachments')).toHaveLength(1)
  })

  it('never sends a message without the files it should have', async () => {
    const { id, uploaded, reply, store } = await setup()
    const file = await uploaded(id, 'first')
    const kept = new Map(stored)
    stored.clear()
    expect((await reply(id, [file.id])).status).toBe(502)
    expect(sent).toHaveLength(0)

    stored = kept
    // The background sweep too: it fails when it has no file storage, and sends once it does.
    const deps = {
      store,
      senderResolver: { resolve: async () => ({ sender, from: SUPPORT_ADDRESS }) },
    }
    expect(await runDeliveryWorker(deps)).toMatchObject({ failed: 1, sent: 0 })
    expect(sent).toHaveLength(0)
    expect(await runDeliveryWorker({ ...deps, blobStore })).toMatchObject({ failed: 0, sent: 1 })
    expect(contents()).toEqual([[['a.txt', 'text/plain', 'first']]])
  })

  it('refuses ids that are altered, made up or from another conversation', async () => {
    const { id, conversation, uploaded, reply, store } = await setup()
    const file = await uploaded(id, 'first')
    const elsewhere = await uploaded(await conversation(), 'other')
    const [payload = '', signature] = file.id.split('.')
    const forged = Buffer.from(
      Buffer.from(payload, 'base64url').toString().replace('outbound/', 'inbound/'),
    ).toString('base64url')
    for (const bad of [
      [elsewhere.id],
      [`${forged}.${signature}`],
      [`${file.id}.x`],
      ['nope'],
      [''],
      [1],
      'nope',
      Array(11).fill(file.id),
    ]) {
      expect((await reply(id, bad)).status).toBe(400)
    }
    expect(sent).toHaveLength(0)
    expect((await store.getConversation(id))?.threads).toHaveLength(1)
  })

  it('lists the files in the answer to the reply, also when it is repeated', async () => {
    const { id, uploaded, reply } = await setup()
    const file = await uploaded(id, 'first')
    for (let i = 0; i < 2; i++) {
      const res = await reply(id, [file.id])
      expect(await res.json()).toMatchObject({ attachments: [{ filename: 'a.txt', size: 5 }] })
    }
    expect(sent).toHaveLength(1)
    // A sent reply is never reported as failed over a missing link.
    const { getSignedUrl } = blobStore
    blobStore.getSignedUrl = async () => {
      throw new Error('no link')
    }
    const res = await reply(id, [file.id])
    blobStore.getSignedUrl = getSignedUrl
    expect(res.status).toBe(201)
  })

  it('sends an attached email or multipart file as plain bytes', async () => {
    const { id, uploaded } = await setup()
    for (const type of ['message/rfc822', 'Multipart/Mixed']) {
      expect(await uploaded(id, 'x', 'a.eml', type)).toMatchObject({
        contentType: 'application/octet-stream',
      })
    }
  })

  it('stops reading a file that is too large, whatever size it claims', async () => {
    const { id, api } = await setup()
    let read = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        read++
        controller.enqueue(new Uint8Array(1024 * 1024))
      },
    })
    const res = await api(
      new Request(`https://x.example.test/api/v1/conversations/${id}/attachments?filename=a`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}` },
        body,
        duplex: 'half',
      } as RequestInit),
    )
    expect(res.status).toBe(400)
    expect(read).toBeLessThan(10)
  })

  it('refuses a lease too short for reading the files as well', () => {
    expect(() => assertLeaseExceedsSenderBound(sender, 50_000)).not.toThrow()
    expect(() => assertLeaseExceedsSenderBound(sender, 50_000, true)).toThrow('read its files')
  })

  it('limits the size of a file and of a reply', async () => {
    const { id, upload, uploaded, reply } = await setup()
    const largest = new Uint8Array(MAX_ATTACHMENT_BYTES)
    expect((await upload(id, new Uint8Array(MAX_ATTACHMENT_BYTES + 1))).status).toBe(400)
    expect((await upload(id, '')).status).toBe(400)
    expect((await upload(id, 'x', ' ')).status).toBe(400)
    expect((await upload('nope', 'x')).status).toBe(404)
    const big = await uploaded(id, largest)
    expect((await reply(id, Array(5).fill(big.id))).status).toBe(400)
    expect((await reply(id, Array(4).fill(big.id))).status).toBe(201)
  })
})
