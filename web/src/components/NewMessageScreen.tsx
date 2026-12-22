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
  /** How many of its messages the recipient will get. */
  messageCount: number
  hasAttachments: boolean
}

interface SavedMessage {
  to: string
  subject: string
  text: string
  key: string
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
  mailboxes,
  defaultMailboxId,
  forward = null,
}: {
  /** Connected mailboxes the Agent can send from. */
  mailboxes: MailboxSummary[]
  defaultMailboxId: string | null
  forward?: ForwardSource | null
}) {
  const storageKey = forward === null ? STORAGE_KEY : `${STORAGE_KEY}.${forward.id}`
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
  const bodyRef = useRef<HTMLDivElement>(null)
  const keyRef = useRef('')

  useEffect(() => {
    const saved = readSaved(storageKey)
    keyRef.current = saved?.key ?? crypto.randomUUID()
    if (saved !== null) {
      setTo(saved.to)
      setSubject(saved.subject)
      if (bodyRef.current !== null) bodyRef.current.textContent = saved.text
      setTextLength(saved.text.length)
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
    if (next.to === '' && next.subject === initialSubject && next.text === '') {
      window.localStorage.removeItem(storageKey)
    } else {
      window.localStorage.setItem(storageKey, JSON.stringify(next))
    }
    setError(null)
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
    mailboxId !== null &&
    to.trim() !== '' &&
    subject.trim() !== '' &&
    textLength > 0 &&
    textLength <= MAX_TEXT_LENGTH

  function send(): void {
    const el = bodyRef.current
    if (!canSend || mailboxId === null || el === null) return
    setError(null)
    startTransition(async () => {
      const result = await startConversationAction(
        {
          mailboxId,
          to: to.trim(),
          subject: subject.trim(),
          text: textOf(el),
          html: hasRichFormatting(el) ? el.innerHTML : undefined,
          forwardOf: forward?.id,
        },
        keyRef.current,
      ).catch(() => null)
      if (result === null || !result.ok) {
        setError(
          result === null || result.code === 'network'
            ? "Couldn't reach the server. Your message is kept here, so you can try again."
            : result.code === 'retry_in_progress'
              ? 'This message is already being sent. Give it a moment, then try again.'
              : (result.message ?? 'Something went wrong. Please try again.'),
        )
        return
      }
      window.localStorage.removeItem(storageKey)
      showToast(
        result.delivered
          ? { title: forward === null ? 'Message sent' : 'Conversation forwarded' }
          : {
              title: "The message couldn't be delivered",
              detail: "It's saved in this conversation, marked as failed.",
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
            contentEditable
            onInput={onBodyInput}
            role="textbox"
            tabIndex={0}
            aria-multiline="true"
            aria-label="Message"
            suppressContentEditableWarning
            style={{ ...CONTENT_EDITABLE_STYLE, minHeight: 200 }}
          />
        </div>

        {forward !== null && (
          <p style={{ margin: '10px 0 0', fontSize: 12.5, color: 'var(--ht-ink-muted)' }}>
            {forward.messageCount === 1
              ? 'The message from this conversation is'
              : `The ${forward.messageCount} messages from this conversation are`}{' '}
            added below yours. Internal notes and drafts aren&apos;t included
            {forward.hasAttachments ? ', and neither are attachments' : ''}. Answers come back as a
            new conversation, which the customer can&apos;t see.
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
          <Button variant="primary" disabled={!canSend} onClick={send}>
            {isPending ? 'Sending…' : forward === null ? 'Send message' : 'Forward'}
          </Button>
        </div>
      </div>
    </main>
  )
}
