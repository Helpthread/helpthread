/**
 * Files on an Agent's reply (specs/api/agent-inbox-v1.md §4l).
 *
 * Each file is uploaded on its own, before the reply is sent, because one
 * request to a serverless function can't carry several. The upload answers
 * with an id that IS the record of the file: where it is stored, its name,
 * type and size, signed so it can't be altered or pointed at another file. The
 * reply then names those ids. Nothing is written to the database until the
 * reply is, so a file that is never sent only leaves its stored bytes behind.
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { sanitizeAttachmentFilename } from '../mail/ingest.js'
import type { Keyring } from '../mail/reply-token.js'
import type { BlobStore } from '../providers/index.js'
import type { ConversationStore, OutboundAttachmentRef } from '../store/conversations.js'
import { apiError, json } from './responses.js'
import { isUuid } from './uuid.js'

/** Largest single file. Vercel refuses request bodies over 4.5 MB. */
export const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024
export const MAX_REPLY_ATTACHMENTS = 10
/** Largest reply. Encoding adds a third, and most providers stop at 25 MB. */
export const MAX_REPLY_ATTACHMENT_BYTES = 18 * 1024 * 1024
const MAX_FILENAME_LENGTH = 255

/**
 * Not `multipart/*` or `message/*`: mail doesn't allow either to be base64
 * encoded (RFC 2045 §6.4), and clients then don't show the file.
 */
const CONTENT_TYPE =
  /^(?!multipart\/|message\/)[a-z0-9][a-z0-9.+-]{0,99}\/[a-z0-9][a-z0-9.+-]{0,99}$/i

/** The label keeps these signatures from ever passing for another kind of token. */
function sign(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(`reply-attachment.v1.${payload}`).digest('base64url')
}

function mintAttachmentId(
  conversationId: string,
  file: OutboundAttachmentRef,
  { current }: Keyring,
): string {
  const payload = Buffer.from(JSON.stringify({ conversationId, ...file })).toString('base64url')
  return `${payload}.${sign(current.secret, payload)}`
}

function readAttachmentId(
  id: string,
  conversationId: string,
  keyring: Keyring,
): OutboundAttachmentRef | null {
  const [payload = '', signature = '', ...rest] = id.split('.')
  const provided = Buffer.from(signature)
  const valid = [keyring.current, ...(keyring.retired ?? [])].some(({ secret }) => {
    const expected = Buffer.from(sign(secret, payload))
    return expected.length === provided.length && timingSafeEqual(expected, provided)
  })
  if (!valid || rest.length > 0) return null
  // Signed by us, so it has the shape mintAttachmentId gave it.
  const { conversationId: owner, ...file } = JSON.parse(
    Buffer.from(payload, 'base64url').toString('utf8'),
  ) as OutboundAttachmentRef & { conversationId: string }
  return owner === conversationId ? file : null
}

/** The files a reply names, or what is wrong with them. */
export function resolveAttachments(
  ids: string[],
  conversationId: string,
  keyring: Keyring,
): OutboundAttachmentRef[] | string {
  if (ids.length > MAX_REPLY_ATTACHMENTS) {
    return `A reply can have at most ${MAX_REPLY_ATTACHMENTS} attachments.`
  }
  const files: OutboundAttachmentRef[] = []
  for (const id of ids) {
    const file = readAttachmentId(id, conversationId, keyring)
    if (file === null) return 'attachments must be ids of files uploaded to this conversation.'
    files.push(file)
  }
  if (files.reduce((total, file) => total + file.size, 0) > MAX_REPLY_ATTACHMENT_BYTES) {
    return 'The attachments of one reply can be at most 18 MB together.'
  }
  return files
}

/** The request's body, or `null` once it is over the limit, without reading the rest. */
async function readFile(request: Request): Promise<Uint8Array | null> {
  const reader = request.body?.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (reader !== undefined) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_ATTACHMENT_BYTES) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  return new Uint8Array(Buffer.concat(chunks))
}

/** `POST /api/v1/conversations/{id}/attachments?filename=…`, with the file as the request body. */
export async function handleUploadAttachment(
  id: string,
  request: Request,
  deps: { store: ConversationStore; blobStore: BlobStore; keyring: Keyring },
): Promise<Response> {
  const conversation = isUuid(id)
    ? await deps.store.getConversation(id, { includeDeleted: false })
    : null
  if (conversation === null) return apiError(404, 'not_found', 'No conversation with that id.')

  const filename = new URL(request.url).searchParams.get('filename')?.trim() ?? ''
  if (filename === '' || filename.length > MAX_FILENAME_LENGTH) {
    return apiError(400, 'validation_failed', 'filename is required, at most 255 characters.')
  }
  const tooLarge = () => apiError(400, 'validation_failed', 'A file can be at most 4 MB.')
  if (Number(request.headers.get('Content-Length')) > MAX_ATTACHMENT_BYTES) return tooLarge()
  const bytes = await readFile(request)
  if (bytes === null) return tooLarge()
  if (bytes.byteLength === 0) return apiError(400, 'validation_failed', 'The file is empty.')

  const declaredType = request.headers.get('Content-Type')?.split(';')[0]?.trim() ?? ''
  const contentType = CONTENT_TYPE.test(declaredType) ? declaredType : 'application/octet-stream'
  const blobKey = `outbound/${conversation.id}/${randomUUID()}/${sanitizeAttachmentFilename(filename)}`
  try {
    await deps.blobStore.put(blobKey, bytes, { contentType, contentLength: bytes.byteLength })
  } catch (err) {
    console.error('[reply-attachments] could not store an uploaded file', err)
    return apiError(502, 'send_failed', 'Could not store the file.')
  }

  const file = { filename, contentType, size: bytes.byteLength, blobKey }
  return json(201, {
    id: mintAttachmentId(conversation.id, file, deps.keyring),
    filename,
    contentType,
    size: file.size,
  })
}
