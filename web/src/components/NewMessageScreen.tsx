'use client'

/**
 * Write to a customer first (specs/api/agent-inbox-v1.md §4j). Reached from
 * the envelope button under the folder rail.
 *
 * The body works like the reply composer: rich text sent as HTML alongside
 * plain text, and ⌘/Ctrl+↵ to send. What was typed is kept in this browser
 * until it is sent, as plain text. The idempotency key is kept with it, so
 * sending again after losing the connection, even after a reload, can't start
 * a second conversation.
 *
 * The engine answers a repeated key with the message it stored the first time.
 * So once a send may have been stored, the message is locked: editing it would
 * show words the customer never gets. The Agent can send the same message again,
 * or edit it as a new one with its own key.
 *
 * Forwarding is the same screen: the engine adds the forwarded conversation
 * below the message, and each forwarded conversation has its own saved text.
 */

import { useRouter } from 'next/navigation'
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
  useTransition,
} from 'react'
import { startConversationAction } from '../lib/actions'
import type { MailboxSummary } from '../lib/api-types'
import { hasRichFormatting, normalizedInnerText } from '../lib/contenteditable'
import {
  BulletListIcon,
  CONTENT_EDITABLE_STYLE,
  FORMAT_BUTTON_STYLE,
  LinkIcon,
  onFormatButtonHover,
  onFormatButtonUnhover,
} from './ConversationScreen'
import { Button } from './ds/core/Button'
import { EmptyState } from './ds/core/EmptyState'
import { TextInput } from './ds/core/TextInput'
import { useToast } from './Toaster'

const STORAGE_KEY = 'helpthread.new-message'
const MAX_SUBJECT_LENGTH = 255
const MAX_TEXT_LENGTH = 5000

/** The conversation being forwarded. */
export interface ForwardSource {
  id: string
  number: number
  subject: string
}

/** Answers that mean a first attempt stored nothing. After any other, it may have. */
const NOTHING_STORED = ['validation_failed', 'send_failed', 'unauthorized']

type OutgoingMessage = Parameters<typeof startConversationAction>[0]

interface SavedMessage {
  to: string
  subject: string
  text: string
  key: string
  /** What was sent with `key`, until the answer is known. */
  attempt?: OutgoingMessage
}

function readSaved(storageKey: string): SavedMessage | null {
  try {
    const saved = JSON.parse(window.localStorage.getItem(storageKey) ?? 'null') as SavedMessage
    const usable = [saved?.to, saved?.subject, saved?.text, saved?.key].every(
      (field) => typeof field === 'string',
    )
    return usable ? saved : null
  } catch {
    return null
  }
}

/** Keeps the message, or forgets it when `saved` is null. Storage can be full or blocked; writing and sending work without it. */
function writeSaved(storageKey: string, saved: SavedMessage | null): void {
  try {
    if (saved === null) window.localStorage.removeItem(storageKey)
    else window.localStorage.setItem(storageKey, JSON.stringify(saved))
  } catch {
    // Not kept. It is still on screen. An older copy has to go: after a reload
    // its key could be sent again with other words.
    try {
      window.localStorage.removeItem(storageKey)
    } catch {
      // Storage is blocked, so nothing was ever kept.
    }
  }
}

function textOf(el: HTMLElement | null): string {
  return el === null ? '' : normalizedInnerText(el)
}

/** The white work surface every screen beside the folder rail sits on. */
const SURFACE_STYLE: CSSProperties = {
  flex: 1,
  minWidth: 0,
  background: 'var(--ht-surface)',
  boxShadow: 'var(--ht-seam-shadow, -1px 0 0 var(--ht-divider))',
}

const FIELDSET_STYLE: CSSProperties = { border: 0, margin: 0, padding: 0, minWidth: 0 }

const FIELD_STYLE: CSSProperties = { fontSize: 13.5, padding: '8px 10px' }

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
      <label
        htmlFor={id}
        style={{ width: 56, flexShrink: 0, fontSize: 12.5, color: 'var(--ht-ink-dim)' }}
      >
        {label}
      </label>
      <div style={{ flex: 1, minWidth: 0 }}>{children}</div>
    </div>
  )
}

function FormatButton({
  title,
  onClick,
  children,
}: {
  title: string
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      style={FORMAT_BUTTON_STYLE}
      onMouseEnter={onFormatButtonHover}
      onMouseLeave={onFormatButtonUnhover}
    >
      {children}
    </button>
  )
}

export function NewMessageScreen({
  agentId,
  mailboxes,
  defaultMailboxId,
  forward = null,
}: {
  /** The signed-in Agent. Unsent text is kept per Agent, as a browser can be shared. */
  agentId: string
  /** Connected mailboxes the Agent can send from. */
  mailboxes: MailboxSummary[]
  defaultMailboxId: string | null
  forward?: ForwardSource | null
}) {
  const storageKey = [STORAGE_KEY, agentId, ...(forward === null ? [] : [forward.id])].join('.')
  const initialSubject =
    forward === null ? '' : `Fwd: ${forward.subject}`.slice(0, MAX_SUBJECT_LENGTH)
  const router = useRouter()
  const showToast = useToast()
  const [isPending, startTransition] = useTransition()
  const [mailboxId, setMailboxId] = useState(defaultMailboxId)
  const [to, setTo] = useState('')
  const [subject, setSubject] = useState(initialSubject)
  const [textLength, setTextLength] = useState(0)
  const [error, setError] = useState<string | null>(null)
  // A message that was sent, but whose answer never came.
  const [attempt, setAttempt] = useState<OutgoingMessage | null>(null)
  const locked = isPending || attempt !== null
  const bodyRef = useRef<HTMLDivElement>(null)
  const keyRef = useRef('')

  useEffect(() => {
    const saved = readSaved(storageKey)
    // Only a message that was already sent keeps its key. The same draft can be
    // open in two tabs, and the second to send would get the first one's answer.
    keyRef.current = saved?.attempt ? saved.key : crypto.randomUUID()
    if (saved !== null) {
      setTo(saved.to)
      setSubject(saved.subject)
      if (bodyRef.current !== null) bodyRef.current.textContent = saved.text
      setTextLength(saved.text.length)
      if (saved.attempt) {
        setAttempt(saved.attempt)
        setMailboxId(saved.attempt.mailboxId)
      }
    }
    document.getElementById('ht-new-to')?.focus()
  }, [storageKey])

  function save(change: { to?: string; subject?: string } = {}): void {
    const next: SavedMessage = {
      to,
      subject,
      text: textOf(bodyRef.current),
      key: keyRef.current,
      ...change,
    }
    const empty = next.to === '' && next.subject === initialSubject && next.text === ''
    writeSaved(storageKey, empty ? null : next)
    setError(null)
  }

  function editAsNew(): void {
    keyRef.current = crypto.randomUUID()
    setAttempt(null)
    // The first message's mailbox may be disconnected or off limits by now.
    if (!mailboxes.some((mailbox) => mailbox.id === mailboxId)) setMailboxId(defaultMailboxId)
    save()
  }

  function onBodyInput(): void {
    setTextLength(textOf(bodyRef.current).length)
    save()
  }

  // execCommand for the same reason as the reply composer (ConversationScreen).
  function format(command: string, value?: string): void {
    bodyRef.current?.focus()
    document.execCommand(command, false, value)
    onBodyInput()
  }

  function addLink(): void {
    const url = window.prompt('Link URL')?.trim()
    if (url) format('createLink', url)
  }

  const canSend =
    !isPending &&
    (attempt !== null ||
      (mailboxId !== null &&
        to.trim() !== '' &&
        subject.trim() !== '' &&
        textLength > 0 &&
        textLength <= MAX_TEXT_LENGTH))

  function send(): void {
    const el = bodyRef.current
    if (!canSend || mailboxId === null || el === null) return
    setError(null)
    const message = attempt ?? {
      mailboxId,
      to: to.trim(),
      subject: subject.trim(),
      text: textOf(el),
      html: hasRichFormatting(el) ? el.innerHTML : undefined,
      forwardOf: forward?.id,
    }
    const draft: SavedMessage = { to, subject, text: textOf(el), key: keyRef.current }
    // Before sending, so that leaving the page mid-send keeps it locked too.
    writeSaved(storageKey, { ...draft, attempt: message })
    startTransition(async () => {
      const result = await startConversationAction(message, keyRef.current, agentId).catch(
        () => null,
      )
      if (result === null || !result.ok) {
        const nothingStored =
          attempt === null && result?.code !== undefined && NOTHING_STORED.includes(result.code)
        if (nothingStored) writeSaved(storageKey, draft)
        else setAttempt(message)
        setError(
          result === null || result.code === 'network'
            ? "Couldn't reach the server."
            : result.code === 'retry_in_progress'
              ? 'This message is already being sent. Give it a moment, then try again.'
              : (result.message ?? 'Something went wrong. Please try again.'),
        )
        return
      }
      // Another tab may have saved its own message since.
      if (readSaved(storageKey)?.key === keyRef.current) writeSaved(storageKey, null)
      showToast(
        result.delivery === 'sent'
          ? { title: forward === null ? 'Message sent' : 'Conversation forwarded' }
          : result.delivery === 'failed'
            ? {
                title: "The message couldn't be delivered",
                detail: "It's saved in this conversation, marked as failed.",
              }
            : {
                title: "Couldn't confirm the message was delivered",
                detail: "It's saved in this conversation. It may have been delivered.",
              },
      )
      router.push(`/conversations/${result.conversationId}`)
    })
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      send()
    }
  }

  if (mailboxes.length === 0) {
    return (
      <main style={{ ...SURFACE_STYLE, padding: 40 }}>
        <EmptyState title="There's no connected mailbox you can send from. Ask an admin for access to one." />
      </main>
    )
  }

  return (
    <main onKeyDown={onKeyDown} style={{ ...SURFACE_STYLE, padding: '24px 28px' }}>
      <div style={{ maxWidth: 720 }}>
        <h1 style={{ margin: '0 0 18px', fontSize: 18, fontWeight: 700, color: 'var(--ht-ink)' }}>
          {forward === null ? 'New message' : `Forward conversation #${forward.number}`}
        </h1>
        <fieldset disabled={locked} style={FIELDSET_STYLE}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <Field id="ht-new-from" label="From">
              {mailboxes.length === 1 ? (
                <output id="ht-new-from" style={{ fontSize: 13.5, color: 'var(--ht-ink)' }}>
                  {mailboxes[0]?.address}
                </output>
              ) : (
                <select
                  id="ht-new-from"
                  value={mailboxId ?? ''}
                  onChange={(event) => setMailboxId(event.target.value)}
                  style={{
                    ...FIELD_STYLE,
                    fontFamily: 'var(--ht-sans)',
                    color: 'var(--ht-ink)',
                    background: 'var(--ht-bg)',
                    border: '1px solid var(--ht-divider)',
                    borderRadius: 'var(--ht-radius-sm)',
                  }}
                >
                  {mailboxes.map((mailbox) => (
                    <option key={mailbox.id} value={mailbox.id}>
                      {mailbox.address}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field id="ht-new-to" label="To">
              <TextInput
                id="ht-new-to"
                value={to}
                placeholder={forward === null ? 'customer@example.com' : 'colleague@example.com'}
                onChange={(event: { target: { value: string } }) => {
                  setTo(event.target.value)
                  save({ to: event.target.value })
                }}
                style={FIELD_STYLE}
              />
            </Field>
            <Field id="ht-new-subject" label="Subject">
              <TextInput
                id="ht-new-subject"
                value={subject}
                onChange={(event: { target: { value: string } }) => {
                  const value = event.target.value.slice(0, MAX_SUBJECT_LENGTH)
                  setSubject(value)
                  save({ subject: value })
                }}
                style={FIELD_STYLE}
              />
            </Field>
          </div>

          <div
            style={{
              marginTop: 16,
              padding: '10px 14px 14px',
              border: '1px solid var(--ht-divider)',
              borderRadius: 'var(--ht-radius-sm)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: 6 }}>
              <FormatButton title="Bold" onClick={() => format('bold')}>
                <b>B</b>
              </FormatButton>
              <FormatButton title="Italic" onClick={() => format('italic')}>
                <i>I</i>
              </FormatButton>
              <FormatButton title="Bulleted list" onClick={() => format('insertUnorderedList')}>
                <BulletListIcon />
              </FormatButton>
              <FormatButton title="Link" onClick={addLink}>
                <LinkIcon />
              </FormatButton>
            </div>
            {/* biome-ignore lint/a11y/useSemanticElements: rich text needs a
              contenteditable element, which a <textarea> cannot be. */}
            <div
              ref={bodyRef}
              contentEditable={!locked}
              onInput={onBodyInput}
              role="textbox"
              tabIndex={0}
              aria-multiline="true"
              aria-label="Message"
              aria-readonly={locked}
              suppressContentEditableWarning
              style={{ ...CONTENT_EDITABLE_STYLE, minHeight: 200, opacity: locked ? 0.6 : 1 }}
            />
          </div>
        </fieldset>

        {forward !== null && (
          <p style={{ margin: '10px 0 0', fontSize: 12.5, color: 'var(--ht-ink-muted)' }}>
            The customer&apos;s messages and the replies sent to them are added below yours.
            Internal notes, drafts, attachments and incoming mail from anyone else aren&apos;t
            included. Answers come back as a new conversation, which the customer can&apos;t see.
          </p>
        )}

        {error !== null && (
          <div
            role="alert"
            style={{ marginTop: 8, fontSize: 12.5, fontWeight: 600, color: 'var(--ht-critical)' }}
          >
            {error}
          </div>
        )}

        {attempt !== null && !isPending && (
          <p
            role="status"
            style={{ margin: '8px 0 0', fontSize: 12.5, color: 'var(--ht-ink-muted)' }}
          >
            We don&apos;t know if this message went out. Send it again to find out: that won&apos;t
            start a second conversation. If you edit it as a new message instead, both may be
            delivered.
          </p>
        )}

        <div style={{ marginTop: 12, display: 'flex', alignItems: 'center', gap: 10 }}>
          <span
            style={{
              fontSize: 11,
              color: textLength > MAX_TEXT_LENGTH ? 'var(--ht-critical)' : 'var(--ht-ink-dim)',
            }}
          >
            {textLength.toLocaleString()} / 5,000
          </span>
          <span style={{ flex: 1 }} />
          <span style={{ fontSize: 11, color: 'var(--ht-ink-dim)' }}>⌘/Ctrl + ↵ to send</span>
          {attempt !== null && !isPending && (
            <Button variant="outline" onClick={editAsNew}>
              Edit as a new message
            </Button>
          )}
          <Button variant="primary" disabled={!canSend} onClick={send}>
            {isPending
              ? 'Sending…'
              : attempt !== null
                ? 'Send again'
                : forward === null
                  ? 'Send message'
                  : 'Forward'}
          </Button>
        </div>
      </div>
    </main>
  )
}
