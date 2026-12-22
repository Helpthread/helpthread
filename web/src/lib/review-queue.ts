/**
 * The Needs review folder's rows: one per conversation, not per draft, since
 * opening the conversation shows every draft on it. Each row previews the
 * newest draft and shows how long that draft has waited.
 */

import { type ConversationSummary, listDraftsAwaitingReview } from './api'

export async function loadReviewQueue(
  cursor?: string,
): Promise<{ conversations: ConversationSummary[]; nextCursor: string | null }> {
  const { drafts, nextCursor } = await listDraftsAwaitingReview(cursor)
  const rows = new Map<string, ConversationSummary>()
  for (const draft of drafts) {
    if (rows.has(draft.conversation.id)) continue
    rows.set(draft.conversation.id, {
      ...draft.conversation,
      preview: draft.bodyText ?? '',
      updatedAt: draft.createdAt,
    })
  }
  return { conversations: [...rows.values()], nextCursor }
}
