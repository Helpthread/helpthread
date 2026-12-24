/**
 * `POST /api/v1/conversations` — an Agent writes to a customer first
 * (specs/api/agent-inbox-v1.md §4j).
 *
 * The message goes out exactly the way a reply does (`src/mail/send.ts`).
 * The only difference is that the conversation is created along with it.
 */

import { createHash } from 'node:crypto'
import { withForwardedConversation } from '../mail/forward.js'
import type { Keyring } from '../mail/reply-token.js'
import { type SelfEchoGuardDeps, sendReply } from '../mail/send.js'
import { SenderResolutionError, type SenderResolver } from '../mail/sender-resolver.js'
import type { AgentRecord, AgentStore } from '../store/agents.js'
import type { ConversationStore } from '../store/conversations.js'
import type { MailboxStore } from '../store/mailboxes.js'
import {
  parseJsonBody,
  parseReplyBody,
  readIdempotencyKey,
  toThreadViewJson,
} from './conversations.js'
import { apiError, json } from './responses.js'
import { isUuid } from './uuid.js'

const MAX_SUBJECT_LENGTH = 255
const MAX_ADDRESS_LENGTH = 254

/** One bare address: no display name, no list, nothing a mail header could be split on. */
const ADDRESS = /^[^\s\p{Cc}@,;:<>()"\\]+@[^\s\p{Cc}@,;:<>()"\\]+\.[^\s\p{Cc}@,;:<>()"\\]+$/u

const NO_ORIGINAL = 'forwardOf must name a conversation you have access to.'

const invalid = (message: string) => apiError(400, 'validation_failed', message)

/**
 * The id a new conversation gets: a UUID computed from who is sending and
 * their Idempotency-Key. A retry computes the same one, so it finds the
 * conversation the first attempt made and never starts a second.
 */
function conversationIdFor(agentId: string, idempotencyKey: string): string {
  const bytes = createHash('sha256').update(`${agentId}:${idempotencyKey}`).digest().subarray(0, 16)
  // RFC 9562's version 8 is the one reserved for application-defined UUIDs.
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-')
}

export async function handleCreateConversation(
  actingAgent: AgentRecord | null,
  request: Request,
  deps: {
    store: ConversationStore
    agentStore: AgentStore
    mailboxStore: MailboxStore
    senderResolver: SenderResolver
    keyring: Keyring
    mailDomain: string
    openTracking?: { publicBaseUrl: string }
    selfEchoGuard?: SelfEchoGuardDeps
  },
): Promise<Response> {
  if (actingAgent === null) {
    return apiError(401, 'unauthorized', 'Missing or invalid Agent identity.')
  }
  const idempotencyKey = readIdempotencyKey(request)
  if (idempotencyKey instanceof Response) return idempotencyKey

  const parsedBody = await parseJsonBody(request)
  if (!parsedBody.ok) return invalid('Request body must be valid JSON.')
  const written = parseReplyBody(parsedBody.value)
  if (written === null) return invalid('text is required and must be 1-5000 characters.')

  const raw = parsedBody.value as Record<string, unknown>
  const to = typeof raw.to === 'string' ? raw.to.trim() : ''
  if (to.length > MAX_ADDRESS_LENGTH || !ADDRESS.test(to)) {
    return invalid('The recipient (to) must be one email address.')
  }
  const subject = typeof raw.subject === 'string' ? raw.subject.trim() : ''
  // No control characters: a line break here could add a mail header.
  if (subject === '' || subject.length > MAX_SUBJECT_LENGTH || /\p{Cc}/u.test(subject)) {
    return invalid(`subject is required, on one line, up to ${MAX_SUBJECT_LENGTH} characters.`)
  }

  const conversationId = conversationIdFor(actingAgent.id, idempotencyKey)
  const earlier = await deps.store.getConversation(conversationId)
  // A retry sends the message the first attempt stored, so it has to go
  // through that conversation's mailbox, whatever this request names.
  const mailboxId = earlier?.mailboxId ?? raw.mailboxId
  const mailbox =
    typeof mailboxId === 'string' && isUuid(mailboxId)
      ? await deps.mailboxStore.getMailboxById(mailboxId)
      : null
  const granted =
    actingAgent.role === 'admin' ? null : await deps.agentStore.listAgentMailboxIds(actingAgent.id)
  const canUse = (id: string) => actingAgent.role === 'admin' || granted?.includes(id) === true
  if (mailbox === null || mailbox.status !== 'active' || !canUse(mailbox.id)) {
    return invalid('mailboxId must name a connected mailbox you have access to.')
  }
  const ownAddresses = (await deps.mailboxStore.listMailboxes()).map((m) => m.address.toLowerCase())
  if (ownAddresses.includes(to.toLowerCase())) {
    return invalid('The recipient (to) is one of your own mailboxes.')
  }

  let message = written
  let forwardedFrom: string | undefined
  // A retry sends what the first attempt stored, so it needs nothing more from
  // the original, which may have changed or been deleted since.
  if (raw.forwardOf !== undefined && earlier === null) {
    const original =
      typeof raw.forwardOf === 'string' && isUuid(raw.forwardOf)
        ? await deps.store.getConversation(raw.forwardOf, { includeDeleted: false })
        : null
    if (original === null || (original.mailboxId !== null && !canUse(original.mailboxId))) {
      return invalid(NO_ORIGINAL)
    }
    message = { ...written, ...withForwardedConversation(written, original) }
    forwardedFrom = original.id
  }

  let resolved: Awaited<ReturnType<SenderResolver['resolve']>>
  try {
    resolved = await deps.senderResolver.resolve(mailbox.id)
  } catch (err) {
    if (err instanceof SenderResolutionError) {
      return apiError(502, 'send_failed', 'This inbox is not configured for sending.')
    }
    throw err
  }

  const result = await sendReply(
    {
      conversationId,
      from: resolved.from,
      to: [to],
      subject,
      text: message.text,
      html: message.html,
      idempotencyKey,
      authorAgentId: actingAgent.id,
      thenSetStatus: message.thenSetStatus,
      startConversation: {
        subject,
        customerEmail: to,
        mailboxId: mailbox.id,
        assigneeAgentId: actingAgent.id,
        forwardedFrom,
      },
    },
    {
      store: deps.store,
      sender: resolved.sender,
      keyring: deps.keyring,
      mailDomain: deps.mailDomain,
      ...(deps.openTracking !== undefined ? { openTracking: deps.openTracking } : {}),
      ...(deps.selfEchoGuard !== undefined ? { selfEchoGuard: deps.selfEchoGuard } : {}),
    },
  )

  if (!result.ok && result.reason === 'retry-in-progress') {
    return apiError(
      409,
      'retry_in_progress',
      'A delivery attempt for this Idempotency-Key is already in progress.',
    )
  }
  if (!result.ok && result.reason !== 'send-failed') {
    // Deleted while this request ran. Nothing was stored or sent.
    if (forwardedFrom !== undefined) return invalid(NO_ORIGINAL)
    return apiError(404, 'not_found', 'This conversation was deleted.')
  }

  // A refused send still answers 201: the conversation exists, with the
  // message in it marked as failed. Reporting an error instead would invite
  // starting a second conversation about the same thing.
  const created = await deps.store.getConversation(conversationId, { includeDeleted: false })
  const thread = created?.threads.find((t) => t.id === result.threadId)
  if (created == null || thread === undefined) {
    return apiError(500, 'server_error', 'Internal server error.')
  }
  return json(201, {
    conversationId: created.id,
    number: created.number,
    thread: toThreadViewJson(thread),
  })
}
