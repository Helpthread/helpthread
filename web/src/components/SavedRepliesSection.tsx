'use client'

/**
 * Mailbox settings → Saved Replies: list, add, edit and delete a mailbox's
 * reusable replies (`specs/api/agent-inbox-v1.md` §4h). Admin-only, like the
 * page around it and the engine's write endpoints. Plain text only for now.
 */

import { useRouter } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import type { SavedReply } from '../lib/api-types'
import {
  createSavedReplyAction,
  deleteSavedReplyAction,
  patchSavedReplyAction,
} from '../lib/saved-reply-actions'
import { Button } from './ds/core/Button'
import { EmptyState } from './ds/core/EmptyState'
import { TextInput } from './ds/core/TextInput'
import { useToast } from './Toaster'

const MAX_NAME_LENGTH = 200
const MAX_BODY_LENGTH = 5000
const DELETE_DISARM_MS = 3500

const LABEL_STYLE = { display: 'block', fontSize: 12.5, fontWeight: 600, marginBottom: 6 } as const

export function SavedRepliesSection({
  mailboxId,
  savedReplies,
}: {
  mailboxId: string
  savedReplies: SavedReply[]
}) {
  // The reply being edited, `'new'` while adding one, or `null` for the list.
  const [editing, setEditing] = useState<SavedReply | 'new' | null>(null)

  return (
    <section
      style={{
        background: 'var(--ht-surface)',
        border: '1px solid var(--ht-border)',
        borderRadius: 'var(--ht-radius-lg, 8px)',
        padding: 18,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', marginBottom: 14 }}>
        <span style={{ fontSize: 13, fontWeight: 700 }}>
          {editing === null
            ? 'Saved replies'
            : editing === 'new'
              ? 'New saved reply'
              : 'Edit saved reply'}
        </span>
        <span style={{ flex: 1 }} />
        {editing === null && (
          <Button variant="primary" onClick={() => setEditing('new')}>
            New saved reply
          </Button>
        )}
      </div>

      {editing !== null ? (
        <SavedReplyForm
          mailboxId={mailboxId}
          savedReply={editing === 'new' ? null : editing}
          onDone={() => setEditing(null)}
        />
      ) : savedReplies.length === 0 ? (
        <EmptyState
          title="No saved replies"
          body="Write an answer once, then reuse it for this mailbox."
        />
      ) : (
        savedReplies.map((reply) => (
          <SavedReplyRow
            key={reply.id}
            mailboxId={mailboxId}
            savedReply={reply}
            onEdit={() => setEditing(reply)}
          />
        ))
      )}
    </section>
  )
}

function SavedReplyRow({
  mailboxId,
  savedReply,
  onEdit,
}: {
  mailboxId: string
  savedReply: SavedReply
  onEdit: () => void
}) {
  const router = useRouter()
  const showToast = useToast()
  const [armed, setArmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const disarmTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (disarmTimer.current !== null) clearTimeout(disarmTimer.current)
    },
    [],
  )

  async function onDelete(): Promise<void> {
    if (disarmTimer.current !== null) clearTimeout(disarmTimer.current)
    if (!armed) {
      setArmed(true)
      disarmTimer.current = setTimeout(() => setArmed(false), DELETE_DISARM_MS)
      return
    }
    setArmed(false)
    setBusy(true)
    const result = await deleteSavedReplyAction(mailboxId, savedReply.id).catch(() => null)
    setBusy(false)
    // Already gone is the outcome that was asked for.
    if (result?.ok || result?.code === 'not_found') {
      showToast({ title: 'Saved reply deleted' })
      router.refresh()
      return
    }
    showToast({ title: "Couldn't delete the saved reply", detail: 'Please try again.' })
  }

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        padding: '10px 0',
        borderTop: '1px solid var(--ht-divider)',
      }}
    >
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600, overflowWrap: 'anywhere' }}>
          {savedReply.name}
        </div>
        <div
          style={{
            marginTop: 2,
            fontSize: 12.5,
            color: 'var(--ht-ink-muted)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {savedReply.bodyText}
        </div>
      </div>
      <Button variant="outline" disabled={busy} title={`Edit ${savedReply.name}`} onClick={onEdit}>
        Edit
      </Button>
      <Button
        variant="destructive"
        armed={armed}
        disabled={busy}
        title={armed ? 'Click again to permanently delete' : `Delete ${savedReply.name}`}
        onClick={() => void onDelete()}
      >
        {armed ? 'Confirm' : 'Delete'}
      </Button>
    </div>
  )
}

function SavedReplyForm({
  mailboxId,
  savedReply,
  onDone,
}: {
  mailboxId: string
  savedReply: SavedReply | null
  onDone: () => void
}) {
  const router = useRouter()
  const showToast = useToast()
  const [name, setName] = useState(savedReply?.name ?? '')
  const [bodyText, setBodyText] = useState(savedReply?.bodyText ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const textChanged = bodyText !== savedReply?.bodyText
  const canSave =
    !saving &&
    name.trim().length > 0 &&
    name.trim().length <= MAX_NAME_LENGTH &&
    (!textChanged || bodyText.trim().length > 0) &&
    bodyText.length <= MAX_BODY_LENGTH

  async function save(): Promise<void> {
    const nameChanged = name.trim() !== savedReply?.name
    if (!nameChanged && !textChanged) {
      onDone()
      return
    }
    setSaving(true)
    setError(null)
    const result = await (savedReply === null
      ? createSavedReplyAction(mailboxId, { name: name.trim(), bodyText })
      : patchSavedReplyAction(
          mailboxId,
          savedReply.id,
          // Send only what changed, so another admin's edit to the other field
          // survives. Changed text would leave a stored HTML version saying
          // something else, so clear it.
          {
            ...(nameChanged ? { name: name.trim() } : {}),
            ...(textChanged ? { bodyText, bodyHtml: null } : {}),
          },
        )
    ).catch(() => null)
    setSaving(false)
    if (result?.ok) {
      showToast({ title: 'Saved reply saved' })
      router.refresh()
      onDone()
      return
    }
    setError(
      result?.code === 'not_found'
        ? 'This saved reply was deleted by someone else.'
        : (result?.message ?? 'Could not reach the server.'),
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 560 }}>
      <fieldset disabled={saving} style={{ display: 'contents' }}>
        <div>
          <label htmlFor="ht-saved-reply-name" style={LABEL_STYLE}>
            Name
          </label>
          <TextInput
            id="ht-saved-reply-name"
            value={name}
            onChange={(event: { target: { value: string } }) => setName(event.target.value)}
            placeholder="Reset password"
          />
          {name.trim().length > MAX_NAME_LENGTH && (
            <div style={{ marginTop: 4, fontSize: 12, color: 'var(--ht-critical)' }}>
              Names are limited to 200 characters.
            </div>
          )}
        </div>
        <div>
          <label htmlFor="ht-saved-reply-body" style={LABEL_STYLE}>
            Reply
          </label>
          <textarea
            id="ht-saved-reply-body"
            value={bodyText}
            onChange={(event) => setBodyText(event.target.value)}
            rows={8}
            maxLength={MAX_BODY_LENGTH}
            style={{
              width: '100%',
              boxSizing: 'border-box',
              resize: 'vertical',
              font: 'inherit',
              fontSize: 14,
              lineHeight: 1.6,
              color: 'var(--ht-ink)',
              background: 'var(--ht-bg)',
              border: '1px solid var(--ht-divider)',
              borderRadius: 'var(--ht-radius-sm)',
              padding: '8px 10px',
            }}
          />
        </div>
      </fieldset>
      {error !== null && (
        <div role="alert" style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--ht-critical)' }}>
          {error}
        </div>
      )}
      <div style={{ display: 'flex', gap: 8 }}>
        <Button variant="primary" disabled={!canSave} onClick={() => void save()}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
        <Button variant="outline" disabled={saving} onClick={onDone}>
          Cancel
        </Button>
      </div>
    </div>
  )
}
