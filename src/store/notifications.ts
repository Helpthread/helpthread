/**
 * What the notifications bell shows one Agent (specs/api/agent-inbox-v1.md
 * §4i).
 *
 * Nothing is recorded per notification. The feed is read from the messages,
 * notes and assignments that already exist, and "unread" means newer than the
 * one timestamp kept per Agent (`agents.notifications_seen_at`).
 */

import type { Db } from '../db/client.js'

/** How far back the feed looks. Bounds the query as well as the list. */
const NOTIFICATION_WINDOW = '30 days'

/** How many conversations the feed returns at most. */
const NOTIFICATION_LIMIT = 20

export type NotificationKind = 'customer_message' | 'note' | 'assigned'

/** The latest thing that happened in one conversation, as one Agent sees it. */
export interface StoredNotification {
  kind: NotificationKind
  at: Date
  unread: boolean
  conversationId: string
  conversationNumber: number
  subject: string
  customerEmail: string
  /** Who wrote the note or made the assignment. `null` for a customer message, or when no name is on record. */
  actorName: string | null
}

export interface NotificationFeed {
  notifications: StoredNotification[]
  /** Every unread conversation in the window, including any past the list's limit. */
  unreadCount: number
}

interface NotificationRow {
  kind: NotificationKind
  at: Date | string
  unread: boolean
  id: string
  number: number
  subject: string
  customer_email: string
  actor_name: string | null
  unread_count: number | string
}

/**
 * One row per open conversation, newest first:
 *
 * - a customer message, when the conversation is the Agent's or nobody's;
 * - someone else's note, or someone else assigning it, when it is the Agent's.
 *
 * Left out: a customer message anyone has since replied to, anything the Agent
 * has since written after, and any mailbox a non-admin has not been given. A
 * reply that failed to send answers nothing, and an approved draft counts from
 * its approval, not from when it was written.
 *
 * Times are cut to the millisecond because that is all the API can carry: a
 * client marks the feed seen with a time it was given, and the finer stored
 * value would still compare as newer.
 */
export async function listNotifications(db: Db, agentId: string): Promise<NotificationFeed> {
  const rows = await db.query<NotificationRow>(
    `WITH me AS (
       SELECT id, role, notifications_seen_at FROM agents WHERE id = $1
     ),
     events AS (
       SELECT t.conversation_id,
              CASE t.direction WHEN 'inbound' THEN 'customer_message' ELSE 'note' END AS kind,
              t.created_at AS at,
              COALESCE(author.name, assistant.name) AS actor_name
       FROM threads t
       JOIN conversations c ON c.id = t.conversation_id
       LEFT JOIN agents author ON author.id = t.author_agent_id
       LEFT JOIN assistants assistant ON assistant.id = t.author_assistant_id
       WHERE t.direction IN ('inbound', 'note')
         AND t.created_at > now() - $2::interval
         AND t.author_agent_id IS DISTINCT FROM $1
         AND (c.assignee_agent_id = $1 OR (c.assignee_agent_id IS NULL AND t.direction = 'inbound'))
       UNION ALL
       SELECT c.id, 'assigned', c.assigned_at, assigner.name
       FROM conversations c
       LEFT JOIN agents assigner ON assigner.id = c.assigned_by_agent_id
       WHERE c.assignee_agent_id = $1
         AND c.assigned_at > now() - $2::interval
         AND c.assigned_by_agent_id IS DISTINCT FROM $1
     ),
     latest AS (
       SELECT DISTINCT ON (e.conversation_id) e.*
       FROM events e
       WHERE NOT EXISTS (
         SELECT 1 FROM threads later
         WHERE later.conversation_id = e.conversation_id
           AND COALESCE(later.draft_resolved_at, later.created_at) > e.at
           AND later.delivery_status IS DISTINCT FROM 'failed'
           AND (
             later.author_agent_id = $1
             OR (
               e.kind = 'customer_message'
               AND later.direction = 'outbound'
               AND (later.draft_status IS NULL OR later.draft_status = 'approved')
             )
           )
       )
       ORDER BY e.conversation_id, e.at DESC
     ),
     feed AS (
       SELECT l.kind, l.at, l.actor_name, c.id, c.number, c.subject, c.customer_email,
              date_trunc('milliseconds', l.at) > me.notifications_seen_at AS unread
       FROM latest l
       JOIN conversations c ON c.id = l.conversation_id
       CROSS JOIN me
       WHERE c.status IN ('active', 'pending')
         AND (
           me.role = 'admin'
           OR c.mailbox_id IS NULL
           OR EXISTS (
             SELECT 1 FROM agent_mailbox_access access
             WHERE access.agent_id = me.id AND access.mailbox_id = c.mailbox_id
           )
         )
     )
     SELECT *, count(*) FILTER (WHERE unread) OVER () AS unread_count
     FROM feed
     ORDER BY at DESC, id DESC
     LIMIT $3`,
    [agentId, NOTIFICATION_WINDOW, NOTIFICATION_LIMIT],
  )
  return {
    notifications: rows.map((row) => ({
      kind: row.kind,
      at: new Date(row.at),
      unread: row.unread,
      conversationId: row.id,
      conversationNumber: row.number,
      subject: row.subject,
      customerEmail: row.customer_email,
      actorName: row.actor_name,
    })),
    unreadCount: Number(rows[0]?.unread_count ?? 0),
  }
}

/** Mark everything up to `through` as seen. Never moves backwards, and never past now, so nothing that has yet to happen can be marked. */
export async function markNotificationsSeen(db: Db, agentId: string, through: Date): Promise<void> {
  await db.query(
    `UPDATE agents
     SET notifications_seen_at = GREATEST(notifications_seen_at, LEAST($2::timestamptz, now()))
     WHERE id = $1`,
    [agentId, through.toISOString()],
  )
}
