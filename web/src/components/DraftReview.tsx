'use client'

/**
 * An Assistant's draft awaiting review, inside its message band: approve and
 * send, edit first, or discard. Approving emails the customer, so the copy
 * says so and nothing here fires without a direct click (or ⌘/Ctrl+↵ while
 * editing, matching the composer).
 *
 * `editing` is owned by the screen so its single-key shortcuts can stand down
 * while there are edits to lose.
 */

import { type KeyboardEvent, useEffect, useRef, useState } from 'react'
import { approveDraftAction, discardDraftAction } from '../lib/actions'
import type { ConversationStatus, ThreadView } from '../lib/api-types'
import { hasRichFormatting, normalizedInnerText } from '../lib/contenteditable'
import { buildDraftEdit, plainTextDiffers } from '../lib/draft-edit'
import { Button } from './ds/core/Button'
import { StatusPill } from './ds/core/StatusPill'
import { hidesContent, SanitizedHtml, sanitizeHtml, visibleText } from './SanitizedHtml'
import { useToast } from './Toaster'

const MAX_BODY_LENGTH = 5000
const DISCARD_DISARM_MS = 3500

export function DraftReview({
  conversationId,
  draft,
  customerName,
  status,
  editing,
  editingAnother,
  onEditingChange,
  onResolved,
}: {
  conversationId: string
  draft: ThreadView
  customerName: string
  status: ConversationStatus
  editing: boolean
  /** Another draft in this conversation has edits in progress, which switching would lose. */
  editingAnother: boolean
  onEditingChange: (editing: boolean) => void
  /** The draft left review, or may have: re-read the conversation. */
  onResolved: () => void
}) {
  const showToast = useToast()
  const editorRef = useRef<HTMLDivElement | null>(null)
  const original = useRef({ text: '', html: '', incomplete: false })
  const [length, setLength] = useState(0)
  const [busy, setBusy] = useState<'approve' | 'discard' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [discardArmed, setDiscardArmed] = useState(false)
  const disarmTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (disarmTimer.current !== null) clearTimeout(disarmTimer.current)
    },
    [],
  )

  // Fill the (uncontrolled) editor once per edit session, never per keystroke.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a server refresh of the same draft must not overwrite edits in progress
  useEffect(() => {
    const el = editorRef.current
    if (!editing || el === null) return
    if (draft.bodyHtml !== null) el.innerHTML = sanitizeHtml(draft.bodyHtml)
    else el.textContent = draft.bodyText ?? ''
    original.current = {
      text: normalizedInnerText(el),
      html: el.innerHTML,
      incomplete:
        draft.bodyHtml !== null &&
        (hidesContent(draft.bodyHtml) ||
          plainTextDiffers(visibleText(draft.bodyHtml), draft.bodyText)),
    }
    setLength(original.current.text.length)
    el.focus()
  }, [editing])

  const isSpam = status === 'spam'
  const canApprove =
    busy === null && !isSpam && (!editing || (length > 0 && length <= MAX_BODY_LENGTH))

  async function approve(): Promise<void> {
    if (!canApprove) return
    const el = editing ? editorRef.current : null
    const edit =
      el === null
        ? undefined
        : buildDraftEdit(draft, original.current, {
            text: normalizedInnerText(el),
            html: el.innerHTML,
            hasFormatting: hasRichFormatting(el),
          })
    setBusy('approve')
    setError(null)
    const result = await approveDraftAction(conversationId, draft.id, edit).catch(() => null)
    setBusy(null)
    if (result?.ok) {
      showToast({ title: 'Draft approved and sent' })
      onEditingChange(false)
      onResolved()
    } else if (result?.code === 'send_failed') {
      // Either delivery failed after the approval, or the inbox can't send and
      // the draft is still in review. The refresh shows which, and edits are
      // kept if it is still in review.
      showToast({
        title: "The draft couldn't be sent",
        detail: 'The conversation shows where it stands now.',
      })
      onResolved()
    } else if (result?.code === 'retry_in_progress') {
      showToast({ title: 'This reply is already being sent' })
      onEditingChange(false)
      onResolved()
    } else if (result?.code === 'not_found') {
      showToast({ title: 'This draft was already handled' })
      onEditingChange(false)
      onResolved()
    } else if (result?.code === 'conflict') {
      setError('This conversation is marked as spam, so the draft was not sent.')
      onResolved()
    } else if (result === null || result.code === 'network' || result.code === 'server_error') {
      // The request may have reached the engine. Trying again is safe: a draft
      // can only be approved once.
      setError("Couldn't confirm the draft was sent. Try again: a draft can only be approved once.")
      onResolved()
    } else {
      setError(result.message ?? 'Something went wrong. The draft is unchanged.')
    }
  }

  async function discard(): Promise<void> {
    if (busy !== null) return
    if (disarmTimer.current !== null) clearTimeout(disarmTimer.current)
    if (!discardArmed) {
      setDiscardArmed(true)
      disarmTimer.current = setTimeout(() => setDiscardArmed(false), DISCARD_DISARM_MS)
      return
    }
    setDiscardArmed(false)
    setBusy('discard')
    setError(null)
    const result = await discardDraftAction(conversationId, draft.id).catch(() => null)
    setBusy(null)
    if (result?.ok || result?.code === 'not_found') {
      showToast({ title: result.ok ? 'Draft discarded' : 'This draft was already handled' })
      onResolved()
      return
    }
    setError(result?.message ?? "Couldn't discard the draft. Please try again.")
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (!(event.metaKey || event.ctrlKey) || event.key !== 'Enter') return
    // Stop here, for the buttons as well as the editor, so an open composer
    // doesn't also send ITS reply.
    event.stopPropagation()
    if (event.target !== editorRef.current) return
    event.preventDefault()
    void approve()
  }

  return (
    // biome-ignore lint/a11y/useSemanticElements: a <fieldset> brings form styling, and this is not a form
    <div
      role="group"
      aria-label="Assistant draft"
      style={{ whiteSpace: 'normal' }}
      onKeyDown={onKeyDown}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <StatusPill
          status="pending"
          label="Needs review"
          style={{ fontSize: 10.5, padding: '2px 8px' }}
        />
        <span style={{ fontSize: 12.5, color: 'var(--ht-ink-muted)' }}>
          Not sent. Approving emails this to {customerName}
          {status === 'closed' ? ' and reopens the conversation.' : '.'}
        </span>
      </div>

      {editing ? (
        // biome-ignore lint/a11y/useSemanticElements: an HTML draft needs a contenteditable element, which a <textarea> cannot host
        <div
          ref={editorRef}
          contentEditable={busy === null}
          suppressContentEditableWarning
          role="textbox"
          tabIndex={0}
          aria-multiline="true"
          aria-label="Edit draft"
          onInput={(event) => {
            setLength(normalizedInnerText(event.currentTarget).length)
            setError(null)
          }}
          style={{
            minHeight: 84,
            padding: 12,
            border: '1px solid var(--ht-border)',
            borderRadius: 'var(--ht-radius-md)',
            background: 'var(--ht-surface)',
            color: 'var(--ht-ink)',
            whiteSpace: draft.bodyHtml !== null ? 'normal' : 'pre-wrap',
            overflowWrap: 'break-word',
          }}
        />
      ) : draft.bodyHtml !== null ? (
        <>
          <SanitizedHtml html={draft.bodyHtml} />
          <div style={{ marginTop: 6, fontSize: 11, color: 'var(--ht-ink-dim)' }}>
            HTML email · sanitized · external images blocked
          </div>
          {hidesContent(draft.bodyHtml) && (
            <div style={{ marginTop: 6, fontSize: 12.5, color: 'var(--ht-ink-muted)' }}>
              Some images or styling in this draft aren't shown here. The customer will receive
              them. To send only what you see, choose Edit and approve from there.
            </div>
          )}
          {plainTextDiffers(visibleText(draft.bodyHtml), draft.bodyText) && (
            <details style={{ marginTop: 6, fontSize: 12.5, color: 'var(--ht-ink-muted)' }}>
              <summary style={{ cursor: 'pointer' }}>
                This draft's plain-text copy reads differently. Some mail apps show it instead.
              </summary>
              <div style={{ marginTop: 6, whiteSpace: 'pre-wrap', color: 'var(--ht-ink)' }}>
                {draft.bodyText}
              </div>
              <div style={{ marginTop: 6 }}>
                To replace it with what you see above, choose Edit and approve from there.
              </div>
            </details>
          )}
        </>
      ) : (
        <div style={{ whiteSpace: 'pre-wrap' }}>{draft.bodyText ?? ''}</div>
      )}

      {editing && length > MAX_BODY_LENGTH && (
        <div style={{ marginTop: 6, fontSize: 12.5, color: 'var(--ht-critical)' }}>
          Replies are limited to 5,000 characters. This one is {length.toLocaleString()}.
        </div>
      )}
      {isSpam && (
        <div style={{ marginTop: 6, fontSize: 12.5, color: 'var(--ht-ink-muted)' }}>
          This conversation is marked as spam. Change its status to approve the draft.
        </div>
      )}
      {error !== null && (
        <div
          role="alert"
          style={{ marginTop: 6, fontSize: 12.5, fontWeight: 600, color: 'var(--ht-critical)' }}
        >
          {error}
        </div>
      )}

      <div
        style={{ marginTop: 12, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
      >
        <Button variant="primary" disabled={!canApprove} onClick={() => void approve()}>
          {busy === 'approve' ? 'Sending…' : 'Approve and send'}
        </Button>
        {editing ? (
          <Button
            variant="outline"
            disabled={busy !== null}
            onClick={() => {
              setError(null)
              onEditingChange(false)
            }}
          >
            Cancel edits
          </Button>
        ) : (
          <>
            <Button
              variant="outline"
              disabled={busy !== null || editingAnother}
              title={editingAnother ? 'Finish editing the other draft first' : undefined}
              onClick={() => onEditingChange(true)}
            >
              Edit
            </Button>
            <Button
              variant="destructive"
              armed={discardArmed}
              disabled={busy !== null}
              title={discardArmed ? 'Click again to discard this draft' : undefined}
              onClick={() => void discard()}
            >
              {busy === 'discard' ? 'Discarding…' : discardArmed ? 'Confirm discard' : 'Discard'}
            </Button>
          </>
        )}
      </div>
    </div>
  )
}
