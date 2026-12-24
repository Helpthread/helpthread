'use client'

/** Pieces the Manage → Modules screens share. */

import Link from 'next/link'
import type { CSSProperties, ReactNode } from 'react'
import { useState, useTransition } from 'react'
import type { ModuleActionResult } from '../lib/module-actions'
import { Button } from './ds/core/Button'

export const CARD: CSSProperties = {
  border: '1px solid var(--ht-border)',
  background: 'var(--ht-surface)',
  borderRadius: 'var(--ht-radius-lg, 8px)',
  padding: '14px 16px',
}

/** The page frame every admin screen uses: back link, heading, one narrow column. */
export function ModulesPage({
  back,
  title,
  width = 560,
  children,
}: {
  back: { href: string; label: string }
  title: string
  width?: number
  children: ReactNode
}) {
  return (
    <main style={{ flex: 1, minWidth: 0, padding: 24 }}>
      <div style={{ maxWidth: width, display: 'flex', flexDirection: 'column', gap: 16 }}>
        <Link
          href={back.href}
          style={{ fontSize: 13, color: 'var(--ht-ink-muted)', textDecoration: 'none' }}
        >
          ← {back.label}
        </Link>
        <h1 style={{ margin: 0, fontSize: 17, fontWeight: 700 }}>{title}</h1>
        {children}
      </div>
    </main>
  )
}

export function Text({ children, tone }: { children: ReactNode; tone?: 'critical' }) {
  return (
    <p
      role={tone === 'critical' ? 'alert' : undefined}
      style={{
        margin: 0,
        fontSize: 13,
        lineHeight: 1.5,
        color: tone === 'critical' ? 'var(--ht-critical)' : 'var(--ht-ink-muted)',
      }}
    >
      {children}
    </p>
  )
}

/** A labelled input. `secret` hides what is typed and keeps browsers from offering to save it. */
export function Field({
  id,
  label,
  hint,
  value,
  onChange,
  secret = false,
  autoComplete,
}: {
  id: string
  label: string
  hint?: string
  value: string
  onChange: (value: string) => void
  secret?: boolean
  autoComplete?: string
}) {
  return (
    <div>
      <label
        htmlFor={id}
        style={{
          display: 'block',
          fontSize: 12,
          fontWeight: 600,
          color: 'var(--ht-ink-dim)',
          marginBottom: 6,
        }}
      >
        {label}
      </label>
      <input
        id={id}
        type={secret ? 'password' : 'text'}
        autoComplete={autoComplete ?? (secret ? 'new-password' : 'off')}
        aria-describedby={hint === undefined ? undefined : `${id}-hint`}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        style={{
          width: '100%',
          boxSizing: 'border-box',
          fontFamily: 'var(--ht-sans)',
          fontSize: 12.5,
          color: 'var(--ht-ink)',
          background: 'var(--ht-bg)',
          border: '1px solid var(--ht-divider)',
          borderRadius: 'var(--ht-radius-sm)',
          padding: '6px 10px',
        }}
      />
      {hint !== undefined && (
        <div
          id={`${id}-hint`}
          style={{ marginTop: 5, fontSize: 12, lineHeight: 1.45, color: 'var(--ht-ink-dim)' }}
        >
          {hint}
        </div>
      )}
    </div>
  )
}

/** The last part of every change here: the Agent's own password, the button, and what went wrong. */
export function ConfirmWithPassword({
  id,
  action,
  pendingLabel,
  destructive = false,
  ready = true,
  onConfirm,
  onDone,
  onCancel,
}: {
  id: string
  action: string
  pendingLabel: string
  destructive?: boolean
  /** Whether the rest of the form is filled in. */
  ready?: boolean
  onConfirm: (password: string) => Promise<ModuleActionResult>
  onDone: () => void
  onCancel?: () => void
}) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  const disabled = !ready || password === '' || isPending

  function submit(): void {
    if (disabled) return
    setError(null)
    startTransition(async () => {
      let result: ModuleActionResult
      try {
        result = await onConfirm(password)
      } catch {
        result = { ok: false }
      }
      if (!result.ok) {
        setError(result.message ?? 'Could not reach the server. Try again.')
        return
      }
      setPassword('')
      onDone()
    })
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <Field
        id={id}
        label="Your Helpthread password"
        secret
        autoComplete="current-password"
        value={password}
        onChange={setPassword}
      />
      {error !== null && <Text tone="critical">{error}</Text>}
      <div style={{ display: 'flex', gap: 8 }}>
        <Button
          variant={destructive ? 'destructive' : 'primary'}
          armed={destructive}
          disabled={disabled}
          onClick={submit}
        >
          {isPending ? pendingLabel : action}
        </Button>
        {onCancel !== undefined && (
          <Button variant="ghost" disabled={isPending} onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </div>
  )
}
