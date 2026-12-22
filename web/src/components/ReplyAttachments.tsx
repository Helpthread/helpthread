'use client'

/**
 * Files on the reply being written (specs/api/agent-inbox-v1.md §4l). Each one
 * uploads as soon as it's chosen; the reply then names the uploaded ids. They
 * stay with the open conversation only: unlike the text, they aren't kept
 * across a reload.
 */

import { type ChangeEvent, type CSSProperties, useRef, useState } from 'react'
import { humanFileSize } from '../lib/format'

const MAX_FILES = 10
const MAX_FILE_BYTES = 4 * 1024 * 1024
const MAX_TOTAL_BYTES = 18 * 1024 * 1024

export interface ReplyFile {
  key: string
  name: string
  size: number
  /** Set once uploaded. */
  id?: string
  /** Set when it couldn't be; such a file has to be removed before sending. */
  error?: string
}

async function upload(
  conversationId: string,
  file: File,
): Promise<Pick<ReplyFile, 'id' | 'error'>> {
  const failed = { error: "couldn't be uploaded" }
  try {
    const response = await fetch(
      `/conversations/${conversationId}/attachments?filename=${encodeURIComponent(file.name)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: file,
      },
    )
    // A signed-out browser is sent to the login page, which isn't JSON.
    const body = (await response.json()) as { id?: string; message?: string }
    return response.ok && body.id !== undefined
      ? { id: body.id }
      : { error: body.message ?? failed.error }
  } catch {
    return failed
  }
}

export function useReplyFiles(conversationId: string) {
  const [files, setFiles] = useState<ReplyFile[]>([])

  function add(chosen: File[]): void {
    let count = files.length
    let total = files.reduce((sum, file) => sum + (file.error === undefined ? file.size : 0), 0)
    const added = chosen.map((file): ReplyFile & { source: File } => {
      const entry = { key: crypto.randomUUID(), name: file.name, size: file.size, source: file }
      count += 1
      if (count > MAX_FILES) return { ...entry, error: `is over the limit of ${MAX_FILES} files` }
      if (file.size > MAX_FILE_BYTES) return { ...entry, error: 'is over 4 MB' }
      if (file.size === 0) return { ...entry, error: 'is empty' }
      if (total + file.size > MAX_TOTAL_BYTES) {
        return { ...entry, error: 'would put this reply over 18 MB' }
      }
      total += file.size
      return entry
    })
    setFiles((current) => [...current, ...added.map(({ source: _, ...entry }) => entry)])
    for (const { key, source, error } of added) {
      if (error !== undefined) continue
      void upload(conversationId, source).then((result) =>
        // Removed or sent in the meantime: there is nothing left to update.
        setFiles((current) =>
          current.map((file) => (file.key === key ? { ...file, ...result } : file)),
        ),
      )
    }
  }

  return {
    files,
    add,
    remove: (key: string) => setFiles((current) => current.filter((file) => file.key !== key)),
    clear: () => setFiles([]),
    uploading: files.some((file) => file.id === undefined && file.error === undefined),
    failed: files.some((file) => file.error !== undefined),
  }
}

/** The toolbar button. `className`-free like its neighbours, which pass their own style. */
export function AttachButton({
  onChoose,
  disabled,
  style,
  children,
}: {
  onChoose: (files: File[]) => void
  disabled: boolean
  style: CSSProperties
  children: React.ReactNode
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  function onChange(event: ChangeEvent<HTMLInputElement>): void {
    onChoose(Array.from(event.target.files ?? []))
    // So that choosing the same file again still counts as a change.
    event.target.value = ''
  }
  return (
    <>
      <button
        type="button"
        title="Attach files"
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
        style={{ ...style, opacity: disabled ? 0.4 : 1 }}
      >
        {children}
      </button>
      <input ref={inputRef} type="file" multiple hidden onChange={onChange} />
    </>
  )
}

export function ReplyFileList({
  files,
  onRemove,
  disabled,
}: {
  files: ReplyFile[]
  onRemove: (key: string) => void
  disabled: boolean
}) {
  if (files.length === 0) return null
  return (
    <ul
      aria-label="Attached files"
      style={{
        listStyle: 'none',
        margin: '8px 0 0',
        padding: 0,
        display: 'flex',
        flexWrap: 'wrap',
        gap: 6,
      }}
    >
      {files.map((file) => (
        <li
          key={file.key}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            maxWidth: '100%',
            fontSize: 12.5,
            background: 'var(--ht-surface-2)',
            borderRadius: 999,
            padding: '4px 6px 4px 10px',
          }}
        >
          <span
            style={{
              fontWeight: 600,
              color: 'var(--ht-ink)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {file.name}
          </span>
          <span
            role={file.error !== undefined ? 'alert' : undefined}
            style={{
              flexShrink: 0,
              color: file.error !== undefined ? 'var(--ht-critical)' : 'var(--ht-ink-dim)',
            }}
          >
            {file.error ?? (file.id === undefined ? 'Uploading…' : humanFileSize(file.size))}
          </span>
          <button
            type="button"
            aria-label={`Remove ${file.name}`}
            disabled={disabled}
            onClick={() => onRemove(file.key)}
            style={{
              border: 'none',
              background: 'none',
              padding: '0 4px',
              fontSize: 14,
              lineHeight: 1,
              color: 'var(--ht-ink-muted)',
              cursor: 'pointer',
            }}
          >
            ×
          </button>
        </li>
      ))}
    </ul>
  )
}
