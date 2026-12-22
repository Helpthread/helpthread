import { NewMessageScreen } from '../../../components/NewMessageScreen'
import { listMailboxes } from '../../../lib/api'

export const metadata = { title: 'New message · Helpthread' }

/** Write to a customer first. The sending addresses are the connected mailboxes this Agent can use. */
export default async function NewMessagePage() {
  const mailboxes = (await listMailboxes()).filter((mailbox) => mailbox.status === 'active')
  const support = process.env.HELPTHREAD_SUPPORT_ADDRESS?.toLowerCase()
  const preferred =
    mailboxes.find((mailbox) => mailbox.address.toLowerCase() === support) ?? mailboxes[0]
  return <NewMessageScreen mailboxes={mailboxes} defaultMailboxId={preferred?.id ?? null} />
}
