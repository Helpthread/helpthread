import type { NextRequest } from 'next/server'
import { ApiError, uploadReplyAttachment } from '../../../../lib/api'
import { SESSION_COOKIE_NAME, verifySessionCookie } from '../../../../lib/session'

const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024

/** The request's body, or `null` once it is over the engine's limit, without reading the rest. */
async function readFile(request: Request): Promise<ArrayBuffer | null> {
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
  return new Blob(chunks as Uint8Array<ArrayBuffer>[]).arrayBuffer()
}

/**
 * Upload one file for a reply (specs/api/agent-inbox-v1.md §4l). A route
 * instead of a server action because actions run one at a time and refuse
 * bodies over 1 MB. The session cookie is `SameSite=Lax`, so another site
 * can't make a signed-in browser upload anything.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const session = await verifySessionCookie(request.cookies.get(SESSION_COOKIE_NAME)?.value)
  if (session === null) {
    return Response.json(
      { message: 'Your session has expired. Please sign in again.' },
      { status: 401 },
    )
  }
  try {
    const { id } = await params
    const content = await readFile(request)
    if (content === null) {
      return Response.json({ message: 'A file can be at most 4 MB.' }, { status: 400 })
    }
    const file = await uploadReplyAttachment(id, {
      filename: request.nextUrl.searchParams.get('filename') ?? '',
      contentType: request.headers.get('Content-Type') ?? 'application/octet-stream',
      content,
    })
    return Response.json({ id: file.id }, { status: 201 })
  } catch (error) {
    if (error instanceof ApiError) {
      return Response.json({ message: error.message }, { status: error.status })
    }
    return Response.json({ message: "The file couldn't be uploaded." }, { status: 502 })
  }
}
