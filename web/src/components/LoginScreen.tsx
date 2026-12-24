'use client'

/**
 * The per-Agent login screen (HT-51, extended HT-54). The frozen Claude
 * Design prototype has no login screen at all — this is a NEW designed
 * surface with no prototype to match pixel-for-pixel; it borrows
 * `AuthFailure`'s fixed-full-screen, calm, no-blame register as the closest
 * sibling, but it has NOT been through the maintainer's design sign-off. **Flagging
 * prominently per CLAUDE.md's UI-fidelity mandate — treat these pixels as a
 * placeholder until reviewed.**
 *
 * Renders whatever `GET /auth/providers` reports (spec §6/§7): one
 * email+password form per `kind: 'credentials'` descriptor, and the passkey
 * button for `kind: 'webauthn'`. A marketplace module would add a `kind` this
 * seam doesn't render yet ("Sign in with …"), not built here (spec §11).
 *
 * Two deliberate departures from "compose only from `ds/**`", both because
 * the frozen design system genuinely lacks the piece needed, not because it
 * was inconvenient to use. Tracked upstream as HT-52 (add a `type` prop to
 * `TextInput`, a `type="submit"` option to `Button`) so these two workarounds
 * have an expiry path instead of becoming a permanent fork:
 *
 * - The password field is a native `<input type="password">`, not
 *   `ds/core/TextInput` — that component hardcodes `type="text"` (see its
 *   `.jsx`) with no prop to ask for anything else. Styled inline with the
 *   same tokens `TextInput` uses, so it reads as the same input, just able to
 *   mask what's typed and offer `autoComplete="current-password"`.
 * - The submit control IS `ds/core/Button`, but `Button` hardcodes
 *   `type="button"` — there's no `type="submit"` escape hatch — so clicking
 *   it calls `formRef.current?.requestSubmit()` to submit the surrounding
 *   `<form>` via JS instead of relying on native submit-button semantics.
 *   Pressing Enter in either field still submits the form natively, no JS
 *   trick needed for that path.
 *
 * The email field is a native input for the same reason: password managers
 * need `autoComplete="username"`, and the browser only offers passkeys in its
 * autofill list on a field that also says `webauthn`.
 *
 * Passkeys (specs/auth/passkeys.md §6.2) are offered two ways when the engine
 * lists the provider: in the email field's autofill, where the browser can do
 * that, and always as a button.
 */

import {
  browserSupportsWebAuthn,
  browserSupportsWebAuthnAutofill,
  startAuthentication,
  WebAuthnAbortService,
} from '@simplewebauthn/browser'
import { unstable_rethrow } from 'next/navigation'
import { useEffect, useRef, useState, useTransition } from 'react'
import type { AuthProviderDescriptor } from '../lib/api-types'
import { loginAction, loginWithPasskeyAction, passkeyLoginOptionsAction } from '../lib/auth-actions'
import { Button } from './ds/core/Button'

/** Swap the autofill challenge for a new one well inside the engine's 5-minute limit. */
const AUTOFILL_CHALLENGE_MS = 3 * 60 * 1000

const inputStyle = {
  width: '100%',
  boxSizing: 'border-box',
  fontFamily: 'var(--ht-sans)',
  fontSize: 12.5,
  color: 'var(--ht-ink)',
  background: 'var(--ht-bg)',
  border: '1px solid var(--ht-divider)',
  borderRadius: 'var(--ht-radius-sm)',
  padding: '8px 10px',
  outline: 'none',
} as const

function CredentialsForm({ provider, next }: { provider: AuthProviderDescriptor; next: string }) {
  const formRef = useRef<HTMLFormElement>(null)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()

  function submit(): void {
    if (isPending) return
    setError(null)
    startTransition(async () => {
      const result = await loginAction(provider.key, email, password, next)
      // A successful login redirects server-side and never returns here —
      // reaching this line means the email/password didn't match.
      if (!result.ok) {
        setError(result.message ?? "That email and password didn't match.")
      }
    })
  }

  return (
    <form
      ref={formRef}
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
      style={{ marginTop: 24, width: '100%', maxWidth: 280, textAlign: 'left' }}
    >
      <label
        htmlFor="ht-login-email"
        style={{
          display: 'block',
          fontSize: 12,
          fontWeight: 600,
          color: 'var(--ht-ink-dim)',
          marginBottom: 6,
        }}
      >
        Email
      </label>
      {/* Native inputs, not ds/core/TextInput — see the module comment above. */}
      <input
        id="ht-login-email"
        name="email"
        // Not type="email": browsers reject some addresses the engine accepts,
        // such as josé@example.com, and that Agent couldn't sign in.
        type="text"
        inputMode="email"
        autoCapitalize="none"
        spellCheck={false}
        autoComplete="username webauthn"
        required
        value={email}
        onChange={(event) => {
          setEmail(event.target.value)
          if (error !== null) setError(null)
        }}
        style={inputStyle}
      />

      <label
        htmlFor="ht-login-password"
        style={{
          display: 'block',
          fontSize: 12,
          fontWeight: 600,
          color: 'var(--ht-ink-dim)',
          margin: '14px 0 6px',
        }}
      >
        Password
      </label>
      <input
        id="ht-login-password"
        name="password"
        type="password"
        autoComplete="current-password"
        required
        disabled={isPending}
        value={password}
        onChange={(event) => {
          setPassword(event.target.value)
          if (error !== null) setError(null)
        }}
        style={inputStyle}
      />

      {error !== null && (
        <div
          role="alert"
          aria-live="assertive"
          style={{
            marginTop: 8,
            fontSize: 12.5,
            fontWeight: 600,
            color: 'var(--ht-critical)',
          }}
        >
          {error}
        </div>
      )}

      <div style={{ marginTop: 16 }}>
        <Button
          variant="primary"
          disabled={isPending || email.length === 0 || password.length === 0}
          onClick={() => formRef.current?.requestSubmit()}
          style={{ width: '100%', justifyContent: 'center' }}
        >
          {isPending ? 'Signing in…' : 'Sign in'}
        </Button>
      </div>
    </form>
  )
}

function PasskeySignIn({ next }: { next: string }) {
  const [supported, setSupported] = useState(false)
  // While the button's own prompt is open the autofill one must be off: the
  // browser allows one at a time.
  const [prompting, setPrompting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  const [autofillRound, setAutofillRound] = useState(0)

  useEffect(() => setSupported(browserSupportsWebAuthn()), [])

  function finish(
    credential: {
      response: Awaited<ReturnType<typeof startAuthentication>>
      challengeToken: string
    },
    onExpired: () => void,
  ): void {
    startTransition(async () => {
      try {
        const result = await loginWithPasskeyAction(credential, next)
        // A successful login redirects server-side and never returns here.
        if (result.expired) onExpired()
        else {
          setError(result.message ?? null)
          setAutofillRound((round) => round + 1)
        }
      } catch (failure) {
        unstable_rethrow(failure)
        setError('Could not reach the server. Please try again.')
      }
    })
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: `autofillRound` re-runs this with a fresh challenge; `finish` only closes over stable values
  useEffect(() => {
    if (prompting) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    async function offer(): Promise<void> {
      if (!(await browserSupportsWebAuthnAutofill())) return
      const challenge = await passkeyLoginOptionsAction()
      if (stopped || challenge === null) return
      timer = setTimeout(() => setAutofillRound((round) => round + 1), AUTOFILL_CHALLENGE_MS)
      const response = await startAuthentication({
        optionsJSON: challenge.options,
        useBrowserAutofill: true,
      })
      clearTimeout(timer)
      if (stopped) return
      finish({ response, challengeToken: challenge.challengeToken }, () => void prompt(true))
    }
    // Rejects when the offer is withdrawn or dismissed. Neither is an error to show.
    offer().catch(() => {})
    return () => {
      stopped = true
      clearTimeout(timer)
      WebAuthnAbortService.cancelCeremony()
    }
  }, [prompting, autofillRound])

  async function prompt(isRetry = false): Promise<void> {
    setPrompting(true)
    setError(null)
    try {
      const challenge = await passkeyLoginOptionsAction()
      if (challenge === null) {
        setError('Could not reach the server. Please try again.')
        return
      }
      const response = await startAuthentication({ optionsJSON: challenge.options })
      finish({ response, challengeToken: challenge.challengeToken }, () => {
        if (isRetry) setError('That took too long. Please try again.')
        else void prompt(true)
      })
    } catch {
      // Closing the browser's prompt lands here, and browsers don't say why.
      setError('No passkey was used. Try again, or use your password.')
    } finally {
      setPrompting(false)
    }
  }

  if (!supported) return null

  return (
    <div style={{ marginTop: 12, width: '100%', maxWidth: 280, textAlign: 'left' }}>
      <Button
        variant="outline"
        disabled={prompting || isPending}
        onClick={() => void prompt()}
        style={{ width: '100%', justifyContent: 'center' }}
      >
        Sign in with a passkey
      </Button>
      {error !== null && (
        <div
          role="alert"
          style={{ marginTop: 8, fontSize: 12.5, fontWeight: 600, color: 'var(--ht-critical)' }}
        >
          {error}
        </div>
      )}
    </div>
  )
}

export function LoginScreen({
  next,
  providers,
}: {
  next: string
  providers: AuthProviderDescriptor[]
}) {
  const credentialsProviders = providers.filter((provider) => provider.kind === 'credentials')

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 90,
        background: 'var(--ht-bg)',
        color: 'var(--ht-ink)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        textAlign: 'center',
        padding: 24,
      }}
    >
      <div
        style={{
          fontFamily: "var(--ht-serif, 'Source Serif 4', serif)",
          fontSize: 18,
          fontWeight: 600,
          letterSpacing: '0.01em',
        }}
      >
        helpthread<span style={{ color: 'var(--ht-accent)' }}>.</span>
      </div>

      <h1
        style={{
          fontFamily: 'var(--ht-display)',
          fontSize: 22,
          fontWeight: 600,
          margin: '18px 0 0',
        }}
      >
        Sign in to your inbox
      </h1>

      <p
        style={{
          margin: '12px 0 0',
          maxWidth: 340,
          fontSize: 14.5,
          lineHeight: 1.65,
          color: 'var(--ht-ink-muted)',
        }}
      >
        Sign in with your Agent email and password.
      </p>

      {credentialsProviders.map((provider) => (
        <CredentialsForm key={provider.key} provider={provider} next={next} />
      ))}
      {providers.some((provider) => provider.kind === 'webauthn') && <PasskeySignIn next={next} />}
    </div>
  )
}
