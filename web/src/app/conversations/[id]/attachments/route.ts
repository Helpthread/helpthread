import type { NextRequest } from 'next/server'
import { ApiError, uploadReplyAttachment } from '../../../../lib/api'
import { SESSION_COOKIE_NAME, verifySessionCookie } from '../../../../lib/session'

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
    const file = await uploadReplyAttachment(id, {
      filename: request.nextUrl.searchParams.get('filename') ?? '',
      contentType: request.headers.get('Content-Type') ?? 'application/octet-stream',
      content: await request.arrayBuffer(),
    })
    return Response.json({ id: file.id }, { status: 201 })
  } catch (error) {
    if (error instanceof ApiError) {
      return Response.json({ message: error.message }, { status: error.status })
    }
    return Response.json({ message: "The file couldn't be uploaded." }, { status: 502 })
  }
}
