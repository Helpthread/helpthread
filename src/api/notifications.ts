/**
 * The notifications bell (specs/api/agent-inbox-v1.md §4i):
 *
 * - `GET /api/v1/notifications` — the acting Agent's feed.
 * - `POST /api/v1/notifications/seen` — mark it seen up to a time.
 *
 * Both are about the acting Agent and nobody else, so there is no id in
 * either path and no role check.
 */

import type { AgentRecord, AgentStore } from '../store/agents.js'
import type { NotificationKind } from '../store/notifications.js'
import { apiError, json, noContent } from './responses.js'

/** One notification on the wire: the latest event in one conversation. */
export interface NotificationJson {
  kind: NotificationKind
  at: string
  unread: boolean
  actorName: string | null
  conversation: { id: string; number: number; subject: string; customerEmail: string }
}

const UNAUTHORIZED = () => apiError(401, 'unauthorized', 'Missing or invalid Agent identity.')

export async function handleListNotifications(
  actingAgent: AgentRecord | null,
  deps: { store: AgentStore },
): Promise<Response> {
  if (actingAgent === null) return UNAUTHORIZED()
  const feed = await deps.store.listNotifications(actingAgent.id)
  const notifications: NotificationJson[] = feed.notifications.map((item) => ({
    kind: item.kind,
    at: item.at.toISOString(),
    unread: item.unread,
    actorName: item.actorName,
    conversation: {
      id: item.conversationId,
      number: item.conversationNumber,
      subject: item.subject,
      customerEmail: item.customerEmail,
    },
  }))
  return json(200, { notifications, unreadCount: feed.unreadCount })
}

export async function handleMarkNotificationsSeen(
  actingAgent: AgentRecord | null,
  request: Request,
  deps: { store: AgentStore },
): Promise<Response> {
  if (actingAgent === null) return UNAUTHORIZED()
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return apiError(400, 'validation_failed', 'Request body must be valid JSON.')
  }
  const raw = typeof body === 'object' && body !== null && 'through' in body ? body.through : null
  const through = typeof raw === 'string' ? new Date(raw) : null
  if (through === null || Number.isNaN(through.getTime())) {
    return apiError(400, 'validation_failed', 'through must be an ISO 8601 date and time.')
  }
  await deps.store.markNotificationsSeen(actingAgent.id, through)
  return noContent()
}
