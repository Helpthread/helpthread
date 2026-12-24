import { NewMessageScreen } from '../../../components/NewMessageScreen'
import { getMe, listMailboxes } from '../../../lib/api'

export const metadata = { title: 'New message · Helpthread' }

/** Write to a customer first. The sending addresses are the connected mailboxes this Agent can use. */
export default async function NewMessagePage() {
  const [me, allMailboxes] = await Promise.all([getMe(), listMailboxes()])
  const mailboxes = allMailboxes.filter((mailbox) => mailbox.status === 'active')
  const support = process.env.HELPTHREAD_SUPPORT_ADDRESS?.toLowerCase()
  const preferred =
    mailboxes.find((mailbox) => mailbox.address.toLowerCase() === support) ?? mailboxes[0]
  return (
    <NewMessageScreen
      // Never one Agent's message on screen under another's name.
      key={me.id}
      agentId={me.id}
      mailboxes={mailboxes}
      defaultMailboxId={preferred?.id ?? null}
    />
  )
}
