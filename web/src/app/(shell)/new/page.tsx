import { notFound } from 'next/navigation'
import { type ForwardSource, NewMessageScreen } from '../../../components/NewMessageScreen'
import { ApiError, getConversation, getMe, listMailboxes } from '../../../lib/api'

export const metadata = { title: 'New message · Helpthread' }

async function forwardSource(id: string): Promise<ForwardSource> {
  try {
    const { number, subject, threads } = await getConversation(id)
    // The same messages the engine includes (src/mail/forward.ts).
    const included = threads.filter(
      (thread) =>
        thread.direction === 'inbound' ||
        (thread.direction === 'outbound' && thread.deliveryStatus === 'sent'),
    )
    return {
      id,
      number,
      subject,
      messageCount: included.length,
      hasAttachments: included.some((thread) => thread.attachments.length > 0),
    }
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound()
    throw error
  }
}

/**
 * Write to a customer first, or forward a conversation (`?forward=<id>`). The
 * sending addresses are the connected mailboxes this Agent can use.
 */
export default async function NewMessagePage({
  searchParams,
}: {
  searchParams: Promise<{ forward?: string | string[] }>
}) {
  const { forward } = await searchParams
  const [me, allMailboxes, source] = await Promise.all([
    getMe(),
    listMailboxes(),
    typeof forward === 'string' ? forwardSource(forward) : null,
  ])
  const mailboxes = allMailboxes.filter((mailbox) => mailbox.status === 'active')
  const support = process.env.HELPTHREAD_SUPPORT_ADDRESS?.toLowerCase()
  const preferred =
    mailboxes.find((mailbox) => mailbox.address.toLowerCase() === support) ?? mailboxes[0]
  return (
    <NewMessageScreen
      key={source?.id ?? 'new'}
      agentId={me.id}
      mailboxes={mailboxes}
      defaultMailboxId={preferred?.id ?? null}
      forward={source}
    />
  )
}
