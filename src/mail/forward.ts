/**
 * The conversation an Agent forwards, written out below their own message
 * (specs/api/agent-inbox-v1.md §4j).
 *
 * Everything is quoted as plain text, also in the HTML part. The recipient is
 * outside the conversation, so what they get has to be exactly what the
 * customer could see: internal notes, drafts, messages that were never
 * delivered and mail from anyone else are left out.
 */

import type { StoredThread } from '../store/conversations.js'

const normalized = (address: string) => address.trim().normalize('NFC').toLowerCase()

/**
 * The messages a forward includes, oldest first. Someone else can answer into
 * a conversation (they were sent the customer's copy), and the customer never
 * sees that mail either (specs/api/customer-conversations-v1.md §4c).
 */
function forwardableThreads(conversation: ForwardedConversation): StoredThread[] {
  const customer = normalized(conversation.customerEmail)
  return conversation.threads.filter(
    (thread) =>
      (thread.direction === 'inbound' && normalized(thread.fromAddress) === customer) ||
      (thread.direction === 'outbound' && thread.deliveryStatus === 'sent'),
  )
}

interface ForwardedConversation {
  subject: string
  customerEmail: string
  threads: StoredThread[]
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  nbsp: ' ',
}

/**
 * Readable text for a message that only came as HTML. Escaped again before it
 * goes into any HTML.
 *
 * The HTML is whatever a stranger mailed in, so every step here takes time
 * proportional to its length: no pattern can rescan the rest of the message
 * from each of its matches.
 */
function textFromHtml(html: string): string {
  // Each piece after the first starts at an element whose content isn't text.
  const [start = '', ...pieces] = html.split(/<(?=(?:style|script|title)\b)/i)
  const visible = pieces.map((piece) => {
    const end = piece.search(/<\/(?:style|script|title)\b/i)
    return end === -1 ? '' : piece.slice(end)
  })
  return [start, ...visible]
    .join('')
    .replace(/\s+/g, ' ')
    .replace(/<(?:br|\/p|\/div|\/tr|\/li|\/h[1-6])\b[^<>]*>/gi, '\n')
    .replace(/<[^<>]*>/g, '')
    .replace(/&#(\d{1,6});/g, (_, code: string) => String.fromCodePoint(Number(code) || 32))
    .replace(/&([a-z]{1,8});/gi, (whole, name: string) => ENTITIES[name.toLowerCase()] ?? whole)
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** Add the forwarded conversation below `message`. The HTML part stays absent when the Agent wrote none. */
export function withForwardedConversation(
  message: { text: string; html?: string },
  conversation: ForwardedConversation,
): { text: string; html?: string } {
  const quoted = [
    '---------- Forwarded conversation ----------',
    `Subject: ${conversation.subject}`,
    ...forwardableThreads(conversation).map((thread) => {
      const body = thread.bodyText?.trim() || textFromHtml(thread.bodyHtml ?? '').trim()
      return `\nFrom: ${thread.fromAddress}\nDate: ${thread.createdAt.toUTCString()}\n\n${body}`
    }),
  ].join('\n')
  return {
    text: `${message.text}\n\n${quoted}`,
    ...(message.html !== undefined
      ? {
          html: `${message.html}<br><br><div style="white-space: pre-wrap">${escapeHtml(quoted)}</div>`,
        }
      : {}),
  }
}
