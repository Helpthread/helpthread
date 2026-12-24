import { redirect } from 'next/navigation'
import { InboxScreen } from '../../../components/InboxScreen'
import { ApiError, getMe, searchConversations } from '../../../lib/api'
import type { ConversationListResponse } from '../../../lib/api-types'

/**
 * Search results, on the same list as a folder. The words come from the URL,
 * so one the API refuses (too long, too many words) reads as no results
 * rather than an error screen.
 */
export default async function SearchPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string | string[] }>
}) {
  const { q } = await searchParams
  const query = (Array.isArray(q) ? q[0] : q)?.trim() ?? ''
  if (query === '') redirect('/inbox/unassigned')

  const [me, page] = await Promise.all([getMe(), search(query)])
  return (
    <InboxScreen
      // A new search starts over, so a page still loading for the last one
      // can't land in it.
      key={query}
      folder="search"
      query={query}
      conversations={page.conversations}
      nextCursor={page.nextCursor}
      selfId={me.id}
    />
  )
}

async function search(query: string): Promise<ConversationListResponse> {
  try {
    return await searchConversations(query)
  } catch (err) {
    if (err instanceof ApiError && err.status === 400) {
      return { conversations: [], nextCursor: null }
    }
    throw err
  }
}
