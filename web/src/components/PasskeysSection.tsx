'use client'

/**
 * The passkeys on an Agent's profile (specs/auth/passkeys.md §5, §9): list,
 * rename, revoke, and, on your own profile, add. Adding first asks for the
 * password (or an existing passkey) again, because a new passkey outlives the
 * session that created it.
 *
 * Rows are the design system's `CredentialRow`. Its `PasskeyList` supplies
 * the empty state only: with rows in it, it doesn't pass rename and revoke
 * through.
 */

import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
} from '@simplewebauthn/browser'
import { type CSSProperties, type FormEvent, useEffect, useRef, useState } from 'react'
import type { Passkey } from '../lib/api-types'
import {
  addPasskeyAction,
  type PasskeyActionResult,
  passkeyRegistrationOptionsAction,
  renamePasskeyAction,
  revokePasskeyAction,
  stepUpPasskeyOptionsAction,
  stepUpWithPasskeyAction,
  stepUpWithPasswordAction,
} from '../lib/passkey-actions'
import { Button } from './ds/core/Button'
import { CredentialRow, PasskeyList } from './ds/core/CredentialRow'
import { useToast } from './Toaster'

const UNREACHABLE = { ok: false, message: 'Could not reach the server. Please try again.' } as const

const inputStyle = {
  width: '100%',
  boxSizing: 'border-box',
  fontFamily: 'var(--ht-sans)',
  fontSize: 12.5,
  color: 'var(--ht-ink)',
  background: 'var(--ht-bg)',
  border: '1px solid var(--ht-divider)',
  borderRadius: 'var(--ht-radius-sm)',
  padding: '7px 10px',
  outline: 'none',
} as const

/** Why the browser's own prompt ended without a passkey. Closing it is the usual reason, and browsers don't say more. */
function promptMessage(error: unknown): string {
  if (error instanceof Error && error.name === 'InvalidStateError') {
    return 'This device already has a passkey for your account.'
  }
  return 'No passkey was used. Try again when you are ready.'
}

const SECTION_STYLE: CSSProperties = {
  borderTop: '1px solid var(--ht-divider)',
  paddingTop: 16,
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
}

export function PasskeysSection({
  agentId,
  isSelf,
  passkeys,
}: {
  agentId: string
  isSelf: boolean
  /** `'failed'` when the list couldn't be loaded. */
  passkeys: Passkey[] | 'failed'
}) {
  const showToast = useToast()
  // Rows show local dates, which the server can't know.
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])
  const [adding, setAdding] = useState(false)
  // CredentialRow keeps its own copy of the name, so a refused rename needs a fresh row.
  const [refusals, setRefusals] = useState(0)

  async function rename(passkey: Passkey, name: string): Promise<void> {
    const trimmed = name.trim()
    if (trimmed === passkey.name) return
    if (trimmed.length === 0) {
      setRefusals((count) => count + 1)
      return
    }
    const result = await renamePasskeyAction(agentId, passkey.id, trimmed).catch(() => UNREACHABLE)
    if (result.ok) {
      showToast({ title: 'Passkey renamed' })
    } else {
      setRefusals((count) => count + 1)
      showToast({ title: "Couldn't rename the passkey", detail: result.message })
    }
  }

  async function revoke(passkey: Passkey): Promise<void> {
    const result = await revokePasskeyAction(agentId, passkey.id).catch(() => UNREACHABLE)
    if (result.ok) {
      showToast({ title: 'Passkey revoked', detail: 'It can no longer be used to sign in here.' })
    } else {
      showToast({ title: "Couldn't revoke the passkey", detail: result.message })
    }
  }

  if (passkeys === 'failed') {
    return (
      <section aria-label="Passkeys" style={SECTION_STYLE}>
        <div style={{ fontSize: 13, fontWeight: 700 }}>Passkeys</div>
        <div style={{ fontSize: 13, color: 'var(--ht-ink-muted)' }}>
          Couldn't load the passkeys. Reload the page to try again.
        </div>
      </section>
    )
  }
  if (!isSelf && passkeys.length === 0) return null

  return (
    <section aria-label="Passkeys" style={SECTION_STYLE}>
      <div style={{ fontSize: 13, fontWeight: 700 }}>Passkeys</div>
      {passkeys.length > 0 && (
        <div
          style={{
            border: '1px solid var(--ht-divider)',
            borderRadius: 'var(--ht-radius-md)',
            background: 'var(--ht-surface)',
            overflow: 'hidden',
          }}
        >
          {mounted &&
            passkeys.map((passkey, index) => (
              <CredentialRow
                key={`${passkey.id}:${passkey.name}:${refusals}`}
                cred={{
                  name: passkey.name,
                  added: new Date(passkey.createdAt),
                  lastUsed: passkey.lastUsedAt === null ? null : new Date(passkey.lastUsedAt),
                }}
                first={index === 0}
                onRename={(_, name) => void rename(passkey, name)}
                onRevoke={() => void revoke(passkey)}
              />
            ))}
        </div>
      )}
      {isSelf &&
        (adding ? (
          <AddPasskey
            agentId={agentId}
            hasPasskey={passkeys.length > 0}
            onDone={() => setAdding(false)}
          />
        ) : passkeys.length === 0 ? (
          <PasskeyList empty onAdd={() => setAdding(true)} />
        ) : (
          <div>
            <Button variant="outline" onClick={() => setAdding(true)}>
              Add a passkey
            </Button>
          </div>
        ))}
    </section>
  )
}

/**
 * Two steps, each ending in its own click: browsers only open the passkey
 * prompt in response to one.
 */
function AddPasskey({
  agentId,
  hasPasskey,
  onDone,
}: {
  agentId: string
  hasPasskey: boolean
  onDone: () => void
}) {
  const showToast = useToast()
  const formRef = useRef<HTMLFormElement>(null)
  const [supported] = useState(browserSupportsWebAuthn)
  const [stepUpToken, setStepUpToken] = useState<string | null>(null)
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function attempt(work: () => Promise<string | null>): Promise<void> {
    if (busy) return
    setBusy(true)
    setError(null)
    setError(await work().catch(() => UNREACHABLE.message))
    setBusy(false)
  }

  function confirmed(result: PasskeyActionResult<{ stepUpToken: string }>): string | null {
    if (!result.ok) return result.message
    setPassword('')
    setStepUpToken(result.value.stepUpToken)
    return null
  }

  function confirmWithPassword(event: FormEvent): void {
    event.preventDefault()
    void attempt(async () => confirmed(await stepUpWithPasswordAction(password)))
  }

  function confirmWithPasskey(): void {
    void attempt(async () => {
      const challenge = await stepUpPasskeyOptionsAction()
      if (!challenge.ok) return challenge.message
      const { options, challengeToken } = challenge.value
      let response: Awaited<ReturnType<typeof startAuthentication>>
      try {
        response = await startAuthentication({ optionsJSON: options })
      } catch (promptError) {
        return promptMessage(promptError)
      }
      return confirmed(await stepUpWithPasskeyAction({ response, challengeToken }))
    })
  }

  function create(event: FormEvent): void {
    event.preventDefault()
    if (stepUpToken === null) return
    void attempt(async () => {
      // Fetching the options spends the confirmation, so any failure from
      // here on starts over from the first step.
      const challenge = await passkeyRegistrationOptionsAction(stepUpToken)
      setStepUpToken(null)
      if (!challenge.ok) return challenge.message
      const { options, challengeToken } = challenge.value
      let response: Awaited<ReturnType<typeof startRegistration>>
      try {
        response = await startRegistration({ optionsJSON: options })
      } catch (promptError) {
        return promptMessage(promptError)
      }
      const result = await addPasskeyAction(agentId, {
        response,
        challengeToken,
        stepUpToken,
        name,
      })
      if (!result.ok) return result.message
      showToast({ title: 'Passkey added', detail: 'You can use it the next time you sign in.' })
      onDone()
      return null
    })
  }

  if (!supported) {
    return (
      <p style={{ margin: 0, fontSize: 12.5, color: 'var(--ht-ink-muted)' }}>
        This browser doesn't support passkeys.
      </p>
    )
  }

  return (
    <form
      ref={formRef}
      onSubmit={stepUpToken === null ? confirmWithPassword : create}
      style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
    >
      {stepUpToken === null ? (
        <>
          <label htmlFor="ht-passkey-password" style={{ fontSize: 12.5 }}>
            Enter your password to confirm it's you.
          </label>
          <input
            id="ht-passkey-password"
            type="password"
            autoComplete="current-password"
            // biome-ignore lint/a11y/noAutofocus: the field appears because the Agent clicked "Add a passkey"
            autoFocus
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            style={inputStyle}
          />
        </>
      ) : (
        <>
          <label htmlFor="ht-passkey-name" style={{ fontSize: 12.5 }}>
            Name this passkey, so you can recognize it later.
          </label>
          <input
            id="ht-passkey-name"
            placeholder="Work laptop"
            maxLength={200}
            // biome-ignore lint/a11y/noAutofocus: the field appears because the Agent confirmed the step before
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            style={inputStyle}
          />
        </>
      )}
      {error !== null && (
        <div role="alert" style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--ht-critical)' }}>
          {error}
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {stepUpToken === null ? (
          <>
            <Button
              variant="primary"
              disabled={busy || password.length === 0}
              onClick={() => formRef.current?.requestSubmit()}
            >
              Continue
            </Button>
            {hasPasskey && (
              <Button variant="outline" disabled={busy} onClick={confirmWithPasskey}>
                Use an existing passkey
              </Button>
            )}
          </>
        ) : (
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => formRef.current?.requestSubmit()}
          >
            Create passkey
          </Button>
        )}
        <Button variant="outline" disabled={busy} onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
