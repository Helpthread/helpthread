import { NextResponse } from 'next/server'
import { ApiError, listNotifications } from '../../lib/api'

/**
 * The signed-in Agent's notifications, for the bell to poll. A route rather
 * than a server action because actions run one at a time per tab, and a poll
 * must never hold up something the Agent just clicked.
 */
export async function GET(): Promise<NextResponse> {
  try {
    return NextResponse.json(await listNotifications(), {
      headers: { 'Cache-Control': 'no-store' },
    })
  } catch (error) {
    return new NextResponse(null, { status: error instanceof ApiError ? error.status : 502 })
  }
}
