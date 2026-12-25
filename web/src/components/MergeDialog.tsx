'use client'

/**
 * Merge another of the customer's conversations into the open one
 * (specs/api/agent-inbox-v1.md §4k). Opened from the conversation's More
 * menu. A merge can't be undone, so this is also the confirmation.
 */

import { useEffect, useRef, useState, useTransition } from 'react'
import { listMergeCandidatesAction, mergeConversationAction } from '../lib/actions'
import type { ConversationSummary } from '../lib/api-types'
import { getDraft } from '../lib/drafts'
import { relativeTime } from '../lib/format'
import { Button } from './ds/core/Button'
import { StatusPill } from './ds/core/StatusPill'

const NOTE_STYLE = { margin: 0, fontSize: 13, lineHeight: 1.5, color: 'var(--ht-ink-muted)' }

export function MergeDialog({
  conversation,
  onClose,
  onMerged,
}: {
  conversation: { id: string; number: number; customerEmail: string }
  onClose: () => void
  onMerged: (source: ConversationSummary, merged: ConversationSummary) => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  /** `null` while loading. */
  const [candidates, setCandidates] = useState<ConversationSummary[] | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()

  useEffect(() => {
    dialogRef.current?.showModal()
    let current = true
    listMergeCandidatesAction(conversation.id)
      .catch(() => null)
      .then((result) => {
        if (!current) return
        if (result === null || !result.ok) {
          setCandidates([])
          setError("Couldn't load this customer's other conversations. Close this and try again.")
        } else {
          setCandidates(result.conversations)
        }
      })
    return () => {
      current = false
    }
  }, [conversation.id])

  const selected = candidates?.find((candidate) => candidate.id === selectedId)
  const hasUnsentReply = selected !== undefined && Boolean(getDraft(selected.id))

  function merge(): void {
    if (selected === undefined || isPending) return
    setError(null)
    startTransition(async () => {
      const result = await mergeConversationAction(conversation.id, selected.id).catch(() => null)
      if (result === null || !result.ok) {
        setError(
          result === null || result.code === 'network'
            ? "Couldn't reach the server. Close this and check whether the merge happened before trying again."
            : result.code === 'not_found'
              ? 'One of these conversations is gone. It may already have been merged or deleted.'
              : (result.message ?? 'Something went wrong. Please try again.'),
        )
        return
      }
      if (result.conversation !== undefined) onMerged(selected, result.conversation)
    })
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="ht-merge-title"
      onClose={onClose}
      // The inbox shortcuts (j, k, r…) must not act on the screen behind this.
      onKeyDown={(event) => event.stopPropagation()}
      style={{
        width: 'min(520px, 90vw)',
        maxHeight: '80vh',
        margin: 'auto',
        padding: '18px 20px',
        color: 'var(--ht-ink)',
        background: 'var(--ht-surface)',
        border: '1px solid var(--ht-border)',
        borderRadius: 'var(--ht-radius-lg, 8px)',
        boxShadow: 'var(--ht-shadow-md)',
        fontFamily: 'var(--ht-sans)',
      }}
    >
      <h2 id="ht-merge-title" style={{ margin: '0 0 8px', fontSize: 16, fontWeight: 700 }}>
        Merge into conversation #{conversation.number}
      </h2>
      {candidates === null ? (
        <p style={NOTE_STYLE}>Loading…</p>
      ) : candidates.length === 0 ? (
        error === null && (
          <p style={NOTE_STYLE}>
            {conversation.customerEmail} has no other conversations. Only conversations with the
            same customer can be merged.
          </p>
        )
      ) : (
        <>
          <p style={NOTE_STYLE}>
            Choose another conversation with {conversation.customerEmail}. Its messages move here,
            and it disappears from the inbox. This can&apos;t be undone.
          </p>
          <div
            role="radiogroup"
            aria-label="Conversation to merge"
            style={{ margin: '12px 0', borderTop: '1px solid var(--ht-divider)' }}
          >
            {candidates.map((candidate) => (
              <label
                key={candidate.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  padding: '9px 2px',
                  borderBottom: '1px solid var(--ht-divider)',
                  cursor: 'pointer',
                }}
              >
                <input
                  type="radio"
                  name="ht-merge-source"
                  checked={candidate.id === selectedId}
                  disabled={isPending}
                  onChange={() => setSelectedId(candidate.id)}
                />
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span
                    style={{
                      display: 'block',
                      fontSize: 13.5,
                      fontWeight: 600,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {candidate.subject || '(no subject)'}
                  </span>
                  <span style={{ fontSize: 11.5, color: 'var(--ht-ink-dim)' }}>
                    #{candidate.number} · {candidate.threadCount}{' '}
                    {candidate.threadCount === 1 ? 'message' : 'messages'} ·{' '}
                    {relativeTime(candidate.updatedAt)}
                  </span>
                </span>
                <StatusPill status={candidate.status} />
              </label>
            ))}
          </div>
          {hasUnsentReply && (
            <p style={{ ...NOTE_STYLE, marginBottom: 12, fontWeight: 600 }}>
              You have an unsent reply in #{selected.number}. It won&apos;t move here, so copy it
              first if you need it.
            </p>
          )}
        </>
      )}
      {error !== null && (
        <p role="alert" style={{ ...NOTE_STYLE, fontWeight: 600, color: 'var(--ht-critical)' }}>
          {error}
        </p>
      )}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
        <Button variant="outline" onClick={() => dialogRef.current?.close()}>
          {candidates !== null && candidates.length > 0 ? 'Cancel' : 'Close'}
        </Button>
        {candidates !== null && candidates.length > 0 && (
          <Button variant="primary" disabled={selected === undefined || isPending} onClick={merge}>
            {isPending ? 'Merging…' : 'Merge'}
          </Button>
        )}
      </div>
    </dialog>
  )
}
