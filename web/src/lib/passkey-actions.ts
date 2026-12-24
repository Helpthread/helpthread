'use server'

/**
 * Passkey management on an Agent's profile (specs/auth/passkeys.md §5, §9).
 * Like `agent-actions.ts`, every call goes through `lib/api.ts`'s
 * acting-Agent path, which verifies the session cookie first.
 *
 * The step-up token passes through the browser between steps. It is no use
 * without this Agent's session, expires in five minutes, and works once.
 */

import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/browser'
import { revalidatePath } from 'next/cache'
import {
  ApiError,
  type PasskeyChallenge,
  postPasskeyRegistration,
  postPasskeyRegistrationOptions,
  postStepUpPasskey,
  postStepUpPasskeyOptions,
  postStepUpPassword,
  renamePasskey,
  revokePasskey,
} from './api'

export type PasskeyActionResult<T = null> = { ok: true; value: T } | { ok: false; message: string }

async function run<T>(
  call: () => Promise<T>,
  /** Copy for the engine's refusal (401), which never says why. */
  refused: string,
): Promise<PasskeyActionResult<T>> {
  try {
    return { ok: true, value: await call() }
  } catch (error) {
    if (!(error instanceof ApiError)) {
      return { ok: false, message: 'Could not reach the server. Please try again.' }
    }
    if (error.message === 'session_expired') {
      return { ok: false, message: 'Your session has expired. Please sign in again.' }
    }
    if (error.status === 401) return { ok: false, message: refused }
    if (error.status === 429) {
      return { ok: false, message: 'Too many attempts. Wait a few minutes and try again.' }
    }
    if (error.status === 409) return { ok: false, message: error.message }
    if (error.status === 404) return { ok: false, message: 'This passkey no longer exists.' }
    return { ok: false, message: 'Something went wrong. Please try again.' }
  }
}

export async function stepUpWithPasswordAction(
  password: string,
): Promise<PasskeyActionResult<{ stepUpToken: string }>> {
  return run(() => postStepUpPassword(password), "That password didn't match.")
}

export async function stepUpPasskeyOptionsAction(): Promise<
  PasskeyActionResult<PasskeyChallenge<PublicKeyCredentialRequestOptionsJSON>>
> {
  return run(postStepUpPasskeyOptions, 'Your session has expired. Please sign in again.')
}

export async function stepUpWithPasskeyAction(input: {
  response: AuthenticationResponseJSON
  challengeToken: string
}): Promise<PasskeyActionResult<{ stepUpToken: string }>> {
  return run(() => postStepUpPasskey(input), "That passkey didn't work. Use your password instead.")
}

export async function passkeyRegistrationOptionsAction(
  stepUpToken: string,
): Promise<PasskeyActionResult<PasskeyChallenge<PublicKeyCredentialCreationOptionsJSON>>> {
  return run(
    () => postPasskeyRegistrationOptions(stepUpToken),
    "Confirm it's you again, then create the passkey.",
  )
}

export async function addPasskeyAction(
  agentId: string,
  input: {
    response: RegistrationResponseJSON
    challengeToken: string
    stepUpToken: string
    name: string
  },
): Promise<PasskeyActionResult> {
  const result = await run(
    () => postPasskeyRegistration(input),
    "The passkey couldn't be verified. Please try again.",
  )
  if (!result.ok) return result
  revalidatePath(`/manage/agents/${agentId}`)
  return { ok: true, value: null }
}

export async function renamePasskeyAction(
  agentId: string,
  passkeyId: string,
  name: string,
): Promise<PasskeyActionResult> {
  const result = await run(
    () => renamePasskey(agentId, passkeyId, name),
    'Your session has expired. Please sign in again.',
  )
  // Even on failure: a passkey revoked elsewhere should leave the list.
  revalidatePath(`/manage/agents/${agentId}`)
  return result.ok ? { ok: true, value: null } : result
}

export async function revokePasskeyAction(
  agentId: string,
  passkeyId: string,
): Promise<PasskeyActionResult> {
  const result = await run(
    () => revokePasskey(agentId, passkeyId),
    'Your session has expired. Please sign in again.',
  )
  revalidatePath(`/manage/agents/${agentId}`)
  return result.ok ? { ok: true, value: null } : result
}
