'use server'

/**
 * Login/setup/invite-accept/logout server actions (HT-51, extended HT-54) —
 * the only places the session cookie is ever written. Password verification
 * is no longer this module's job at all: the engine is the sole verification
 * authority now (spec §4/§9 — scrypt hash-at-rest, constant-time compare, no
 * account enumeration), reached through `postVerify`/`postSetup`/
 * `acceptInvite` (`lib/api.ts`). This module's whole job is: call the right
 * engine endpoint, and on success mint a cookie carrying the returned
 * Agent's id as `sub` (`lib/session.ts`).
 *
 * The HT-51 ~500ms failure delay is DELETED, not carried over: it existed to
 * blunt a scripted guesser hitting a web-side plaintext-env compare. That
 * compare is gone — the engine now does the verification, with its own
 * timing posture (spec §9: comparable timing across unknown-email/
 * wrong-password/invited/disabled, scrypt work against a dummy hash on a
 * missing Agent). A web-side sleep on top of that adds nothing but latency.
 */

import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser'
import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import {
  ApiError,
  acceptInvite,
  type PasskeyChallenge,
  postPasskeyLoginOptions,
  postSetup,
  postVerify,
  postVerifyWebAuthn,
} from './api'
import { sanitizeNextPath } from './next-path'
import { mintSessionCookie, SESSION_COOKIE_NAME, sessionCookieOptions } from './session'

export interface LoginActionResult {
  ok: boolean
  message?: string
}

/**
 * Verifies `email`/`password` against the named provider (`providerKey`,
 * from the `AuthProviderDescriptor` the login screen rendered this form
 * for — v1 has exactly one, `'password'`) and, on success, signs in and
 * redirects to `nextPathRaw` (sanitized — see `lib/next-path.ts`; falls back
 * to the inbox default when absent or unsafe). Every failure mode the
 * engine reports as `401` (unknown email, wrong password, an
 * `invited`/`disabled` Agent) becomes the SAME generic copy here — the
 * engine already refuses to distinguish these (spec §9's no-oracle rule);
 * repeating that distinction client-side would just be a second place to
 * leak it.
 */
export async function loginAction(
  providerKey: string,
  email: string,
  password: string,
  nextPathRaw: string,
): Promise<LoginActionResult> {
  let agentId: string
  try {
    const { agent } = await postVerify({ providerKey, email, password })
    agentId = agent.id
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      return { ok: false, message: "That email and password didn't match." }
    }
    return { ok: false, message: 'Could not reach the server. Please try again.' }
  }

  const cookieStore = await cookies()
  cookieStore.set(SESSION_COOKIE_NAME, await mintSessionCookie(agentId), sessionCookieOptions())

  // Throws internally (Next's redirect signal) — this call never returns.
  redirect(sanitizeNextPath(nextPathRaw))
}

/** A fresh login challenge for the browser's passkey prompt, or `null` when one couldn't be minted. */
export async function passkeyLoginOptionsAction(): Promise<PasskeyChallenge<PublicKeyCredentialRequestOptionsJSON> | null> {
  try {
    return await postPasskeyLoginOptions()
  } catch {
    return null
  }
}

/**
 * `loginAction` for a passkey (specs/auth/passkeys.md §4.4): same session,
 * same redirect. `expired` is the one failure worth telling apart, because
 * a fresh challenge fixes it.
 */
export async function loginWithPasskeyAction(
  input: { response: AuthenticationResponseJSON; challengeToken: string },
  nextPathRaw: string,
): Promise<LoginActionResult & { expired?: boolean }> {
  let agentId: string
  try {
    const { agent } = await postVerifyWebAuthn(input)
    agentId = agent.id
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      return {
        ok: false,
        expired: error.code === 'challenge_expired',
        message: "That passkey didn't work. Sign in with your password instead.",
      }
    }
    return { ok: false, message: 'Could not reach the server. Please try again.' }
  }

  const cookieStore = await cookies()
  cookieStore.set(SESSION_COOKIE_NAME, await mintSessionCookie(agentId), sessionCookieOptions())
  redirect(sanitizeNextPath(nextPathRaw))
}

/** Clears the session cookie and sends the Agent back to `/login`. */
export async function logoutAction(): Promise<void> {
  const cookieStore = await cookies()
  cookieStore.delete(SESSION_COOKIE_NAME)
  redirect('/login')
}

export interface SetupActionResult {
  ok: boolean
  message?: string
}

/**
 * First-run bootstrap (`/setup`, spec §6): creates the first admin, signs
 * them in, and redirects to the inbox. `setupSecret` (issue #227) is the
 * deploy-time `HELPTHREAD_SETUP_SECRET`, required alongside the engine's
 * existing zero-Agents guard. The engine's own `409 conflict` ("setup has
 * already been completed") is safe to show verbatim — it tells whoever
 * lands here late to go to `/login` instead; its `409 setup_locked` and
 * `401` (wrong/missing secret) each get their own copy so an operator can
 * tell "not configured yet" apart from "wrong value" and from "beaten to
 * it."
 */
export async function setupAction(
  name: string,
  email: string,
  password: string,
  setupSecret: string,
): Promise<SetupActionResult> {
  let agentId: string
  try {
    const { agent } = await postSetup({ name, email, password, setupSecret })
    agentId = agent.id
  } catch (error) {
    if (error instanceof ApiError) {
      // Only these engine codes carry copy meaningful to show; any other
      // ApiError (a bearer-token 401's internal prefix, a 500) surfaces as
      // generic copy — raw internal messages never reach this screen.
      if (error.code === 'setup_locked') {
        return {
          ok: false,
          message: 'Setup is locked until HELPTHREAD_SETUP_SECRET is set in this deployment.',
        }
      }
      if (error.status === 409) {
        return { ok: false, message: 'Setup has already been completed. Sign in instead.' }
      }
      if (error.status === 401) {
        return {
          ok: false,
          message: "That setup key doesn't match. Check the value and try again.",
        }
      }
      return { ok: false, message: 'Could not create the account. Please try again.' }
    }
    return { ok: false, message: 'Could not reach the server. Please try again.' }
  }

  const cookieStore = await cookies()
  cookieStore.set(SESSION_COOKIE_NAME, await mintSessionCookie(agentId), sessionCookieOptions())
  redirect('/inbox/unassigned')
}

export interface AcceptInviteActionResult {
  ok: boolean
  message?: string
  /** True when the TOKEN itself was rejected (expired/consumed/forged) — a terminal state the screen replaces the form for; a transient failure (network, 500) keeps the form so the Agent can simply retry. */
  invalidInvite?: boolean
}

/** `/invite/{token}` (spec §6): validates the token, sets the password, activates, signs in. */
export async function acceptInviteAction(
  token: string,
  password: string,
): Promise<AcceptInviteActionResult> {
  let agentId: string
  try {
    const { agent } = await acceptInvite(token, password)
    agentId = agent.id
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      return {
        ok: false,
        invalidInvite: true,
        message: "That invite link isn't valid or has expired.",
      }
    }
    return { ok: false, message: 'Could not reach the server. Please try again.' }
  }

  const cookieStore = await cookies()
  cookieStore.set(SESSION_COOKIE_NAME, await mintSessionCookie(agentId), sessionCookieOptions())
  redirect('/inbox/unassigned')
}
