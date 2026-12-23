'use server'

/**
 * Server actions for Manage → Modules. Every change confirms the Agent's
 * password first: the engine answers with a step-up token good for that one
 * operation, which is spent here and never reaches the browser. The engine
 * enforces the admin role itself. No action returns a credential.
 */

import { revalidatePath } from 'next/cache'
import { cookies } from 'next/headers'
import {
  ApiError,
  deleteModuleHosting,
  deleteModuleInstall,
  deleteModuleLicense,
  getModuleSetup,
  postModuleInstall,
  putModuleHosting,
  putModuleLicense,
  stepUpWithPassword,
} from './api'
import { SESSION_COOKIE_NAME, verifySessionCookie } from './session'

export interface ModuleActionResult {
  ok: boolean
  message?: string
}

function failure(error: unknown): ModuleActionResult {
  return {
    ok: false,
    message: error instanceof ApiError ? error.message : 'Could not reach the server. Try again.',
  }
}

/** Confirm `password` for `operation`, then run `change` with the resulting token. */
async function confirmed(
  password: string,
  operation: string,
  change: (stepUpToken: string) => Promise<unknown>,
): Promise<ModuleActionResult> {
  // Server Actions can be invoked on any route, so each checks the session itself.
  const cookieStore = await cookies()
  if ((await verifySessionCookie(cookieStore.get(SESSION_COOKIE_NAME)?.value)) === null) {
    return { ok: false, message: 'Your session has expired. Sign in again.' }
  }
  let stepUpToken: string
  try {
    stepUpToken = await stepUpWithPassword(password, operation)
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      return { ok: false, message: 'That password is not right.' }
    }
    return failure(error)
  }
  try {
    await change(stepUpToken)
  } catch (error) {
    return failure(error)
  }
  revalidatePath('/manage/modules', 'layout')
  return { ok: true }
}

export async function connectHosting(
  password: string,
  input: { teamId: string; token: string },
): Promise<ModuleActionResult> {
  return confirmed(password, 'modules.hosting.connect', (stepUpToken) =>
    putModuleHosting({ teamId: input.teamId, token: input.token, stepUpToken }),
  )
}

export async function disconnectHosting(password: string): Promise<ModuleActionResult> {
  return confirmed(password, 'modules.hosting.disconnect', deleteModuleHosting)
}

export async function saveLicense(
  password: string,
  licenseKey: string,
): Promise<ModuleActionResult> {
  return confirmed(password, 'modules.license.set', (stepUpToken) =>
    putModuleLicense({ licenseKey, stepUpToken }),
  )
}

export async function removeLicense(password: string): Promise<ModuleActionResult> {
  return confirmed(password, 'modules.license.remove', deleteModuleLicense)
}

export async function installModule(
  password: string,
  input: {
    slug: string
    version: string
    /** The Vercel team the admin was shown, which is where their settings go. */
    teamId: string
    settings: Record<string, string>
    allowTriage: boolean
  },
): Promise<ModuleActionResult & { installId?: string }> {
  let installId: string | undefined
  const { slug, version, teamId, settings, allowTriage } = input
  const result = await confirmed(
    password,
    `modules.install:${slug}@${version}`,
    async (stepUpToken) => {
      const { hosting } = await getModuleSetup()
      if (hosting?.teamId !== teamId) {
        throw new ApiError(
          409,
          'hosting_changed',
          'The connected Vercel team changed while this page was open. Reload it and check the team before installing.',
        )
      }
      const install = await postModuleInstall(slug, version, { settings, allowTriage, stepUpToken })
      installId = install.id
    },
  )
  return { ...result, installId }
}

export async function removeModule(
  password: string,
  installId: string,
): Promise<ModuleActionResult> {
  return confirmed(password, `modules.remove:${installId}`, (stepUpToken) =>
    deleteModuleInstall(installId, stepUpToken),
  )
}
