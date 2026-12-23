/**
 * The module setup API (docs/modules/hosting-and-license.md): the two
 * credentials the module installer needs before it can install anything, the
 * operator's Vercel connection and their marketplace license key.
 *
 * Every route is admin only. Every change also needs a step-up token minted
 * for that one operation (`src/auth/webauthn-token.ts`), because a Vercel token
 * can do anything a team admin can. Neither credential is ever returned: a
 * response carries fingerprints only.
 */

import { createHash } from 'node:crypto'
import { verifyStepUpToken } from '../auth/webauthn-token.js'
import type { Db, Queryable } from '../db/client.js'
import type { Keyring } from '../mail/reply-token.js'
import type { VercelConnectionCheck } from '../modules/deploy/vercel-adapter.js'
import type { AgentRecord } from '../store/agents.js'
import { recordModuleAdminEvent } from '../store/module-admin-events.js'
import type { ModuleInstallState } from '../store/module-installs.js'
import {
  type LicenseDisplayInfo,
  MIN_LICENSE_KEY_LENGTH,
  type ModuleLicenseStore,
} from '../store/module-license.js'
import type { VercelConnectionRecord, VercelConnectionStore } from '../store/vercel-connection.js'
import type { WebAuthnStore } from '../store/webauthn.js'
import type { ModuleInstallsApiDeps } from './module-installs.js'
import { apiError, json, noContent } from './responses.js'

/** Dependencies every handler in this module needs. */
export interface ModulesApiDeps {
  db: Db
  connections: VercelConnectionStore
  license: ModuleLicenseStore
  installs: ModuleInstallsApiDeps
  stepUp: { store: Pick<WebAuthnStore, 'consumeStepUpToken'>; keyring: Keyring }
  /** Asks Vercel whether `token` can really reach `teamId`, before either is stored. */
  checkVercelConnection(input: { teamId: string; token: string }): Promise<VercelConnectionCheck>
}

/** The operation names a step-up token must be minted for, one per change. */
export const MODULE_OPERATIONS = {
  connectHosting: 'modules.hosting.connect',
  disconnectHosting: 'modules.hosting.disconnect',
  setLicense: 'modules.license.set',
  removeLicense: 'modules.license.remove',
} as const

export const UNAUTHORIZED = () =>
  apiError(401, 'unauthorized', 'Missing or invalid Agent identity.')
export const ADMIN_REQUIRED = () => apiError(403, 'forbidden', 'Admin role required.')
export const STEP_UP_REQUIRED = () =>
  apiError(401, 'step_up_required', 'Confirm it is you, then try again.')

/** Vercel's team ids, e.g. `team_a1B2c3`. Team slugs are refused: a slug can be reassigned to another team. */
const TEAM_ID_PATTERN = /^team_[A-Za-z0-9]{1,100}$/
const MAX_CREDENTIAL_LENGTH = 500

/** A one-way display value. Domain-separated, so it matches no other hash of the same token. */
function fingerprintOfToken(token: string): string {
  return createHash('sha256').update(`helpthread-vercel-token:${token}`).digest('hex').slice(0, 16)
}

/** Printable, non-blank, no whitespace inside. `null` on any violation. */
function validateCredential(raw: unknown, minLength: number): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length < minLength || trimmed.length > MAX_CREDENTIAL_LENGTH) return null
  return /^[\x21-\x7e]+$/.test(trimmed) ? trimmed : null
}

type Authorized = {
  agent: AgentRecord
  body: Record<string, unknown>
  /** Unique to this one confirmation. */
  stepUpNonce: string
  /** Spend the step-up token. Call right before the write: `false` means it was already used. */
  consumeStepUp(): Promise<boolean>
}

/** The checks every change shares: an admin, a JSON body, and a step-up token for `operation`. */
export async function authorizeChange(
  actingAgent: AgentRecord | null,
  request: Request,
  operation: string,
  deps: ModulesApiDeps,
): Promise<Authorized | Response> {
  if (actingAgent === null) return UNAUTHORIZED()
  if (actingAgent.role !== 'admin') return ADMIN_REQUIRED()

  let parsed: unknown
  try {
    parsed = await request.json()
  } catch {
    return apiError(400, 'validation_failed', 'Request body must be valid JSON.')
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return apiError(400, 'validation_failed', 'Request body must be a JSON object.')
  }
  const body = parsed as Record<string, unknown>

  const stepUp =
    typeof body.stepUpToken === 'string'
      ? verifyStepUpToken(body.stepUpToken, deps.stepUp.keyring)
      : null
  if (stepUp === null || stepUp.agentId !== actingAgent.id || stepUp.operation !== operation) {
    return STEP_UP_REQUIRED()
  }
  return {
    agent: actingAgent,
    body,
    stepUpNonce: stepUp.nonce,
    consumeStepUp: () => deps.stepUp.store.consumeStepUpToken(stepUp.nonce),
  }
}

/** Whether `agentId` is an active admin right now, holding that true until `tx` ends. */
export async function isStillAdmin(tx: Queryable, agentId: string): Promise<boolean> {
  const rows = await tx.query(
    "SELECT 1 FROM agents WHERE id = $1 AND role = 'admin' AND status = 'active' FOR SHARE",
    [agentId],
  )
  return rows.length > 0
}

/**
 * Changes of hosting and new installs take turns: whoever holds this until its
 * `tx` ends sees everything the one before it did. Locking the connection's row
 * wouldn't do, because replacing the connection makes a new row.
 */
export async function takeHostingTurn(tx: Queryable): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext('helpthread:module-hosting'))")
}

// --- wire shape ----------------------------------------------------------

function toHostingJson(connection: VercelConnectionRecord) {
  return {
    provider: 'vercel',
    teamId: connection.teamId,
    tokenFingerprint: connection.tokenFingerprint,
    connectedAt: connection.connectedAt.toISOString(),
  }
}

function toLicenseJson(license: LicenseDisplayInfo) {
  return {
    fingerprint: license.fingerprint,
    lastFour: license.lastFour,
    updatedAt: new Date(license.updatedAt).toISOString(),
  }
}

// --- GET /api/v1/modules/setup --------------------------------------------

/** `GET /api/v1/modules/setup`. Answers even when the deployment has no module support configured (`deps` absent), so the UI can say so. */
export async function handleGetModuleSetup(
  actingAgent: AgentRecord | null,
  deps: ModulesApiDeps | undefined,
): Promise<Response> {
  if (actingAgent === null) return UNAUTHORIZED()
  if (actingAgent.role !== 'admin') return ADMIN_REQUIRED()
  if (deps === undefined) return json(200, { available: false, hosting: null, license: null })

  const [hosting, license] = await Promise.all([
    deps.connections.getActive(),
    deps.license.getDisplayInfo(),
  ])
  return json(200, {
    available: true,
    hosting: hosting === null ? null : toHostingJson(hosting),
    license: license === null ? null : toLicenseJson(license),
  })
}

/**
 * States the hosting connection may change in: running, finished, or being
 * cleaned up. Clean-up looks up the current connection itself, and one stuck on
 * an expired token can only finish once that token is replaced.
 */
const SETTLED_STATES: ReadonlySet<ModuleInstallState> = new Set([
  'active',
  'build_failed',
  'verification_failed',
  'cleanup_pending',
  'cleanup_required',
  'abandoned',
])

/** An install in progress uses the connection it started with, so taking that away would break it. */
async function refuseWhileInstalling(
  deps: ModulesApiDeps,
  tx?: Queryable,
): Promise<Response | null> {
  const installs = await deps.installs.store.list(tx)
  return installs.every((install) => SETTLED_STATES.has(install.state))
    ? null
    : apiError(
        409,
        'install_in_progress',
        'A module is being installed. Wait for it to finish, or cancel it, first.',
      )
}

/** The current connection, which no install can start on before `tx` ends, or the refusal if one already has. */
async function lockConnection(
  tx: Queryable,
  deps: ModulesApiDeps,
): Promise<VercelConnectionRecord | null | Response> {
  await takeHostingTurn(tx)
  return (await refuseWhileInstalling(deps, tx)) ?? deps.connections.getActive(tx)
}

// --- /api/v1/modules/hosting ----------------------------------------------

/** `PUT /api/v1/modules/hosting`: connect a Vercel team, replacing any current connection. Body: `teamId`, `token`, `stepUpToken`. */
export async function handlePutModuleHosting(
  actingAgent: AgentRecord | null,
  request: Request,
  deps: ModulesApiDeps,
): Promise<Response> {
  const auth = await authorizeChange(actingAgent, request, MODULE_OPERATIONS.connectHosting, deps)
  if (auth instanceof Response) return auth

  const token = validateCredential(auth.body.token, 1)
  const teamId = typeof auth.body.teamId === 'string' ? auth.body.teamId.trim() : ''
  if (token === null || !TEAM_ID_PATTERN.test(teamId)) {
    return apiError(
      400,
      'validation_failed',
      'token is required, and teamId must be a Vercel team ID starting with "team_".',
    )
  }

  const busy = await refuseWhileInstalling(deps)
  if (busy !== null) return busy
  const check = await deps.checkVercelConnection({ teamId, token })
  if (check === 'rejected') {
    return apiError(400, 'hosting_rejected', 'Vercel did not accept this token for this team.')
  }
  if (check === 'unreachable') {
    return apiError(502, 'hosting_unreachable', 'Could not check the token with Vercel. Try again.')
  }

  if (!(await auth.consumeStepUp())) return STEP_UP_REQUIRED()
  const tokenFingerprint = fingerprintOfToken(token)
  const connection = await deps.db.transaction(async (tx) => {
    // Asking Vercel can take a while. The admin may have lost the role meanwhile.
    if (!(await isStillAdmin(tx, auth.agent.id))) return ADMIN_REQUIRED()
    const current = await lockConnection(tx, deps)
    if (current instanceof Response) return current
    if (current !== null) await deps.connections.revoke(current.id, tx)
    const created = await deps.connections.connect(
      { teamId, token, tokenFingerprint, connectedByAgentId: auth.agent.id },
      tx,
    )
    await recordModuleAdminEvent(tx, {
      agentId: auth.agent.id,
      action: 'hosting_connected',
      detail: { teamId, tokenFingerprint },
    })
    return created
  })
  if (connection instanceof Response) return connection
  return json(200, { hosting: toHostingJson(connection) })
}

/** `DELETE /api/v1/modules/hosting`: forget the Vercel connection. Modules already running keep running. Body: `stepUpToken`. */
export async function handleDeleteModuleHosting(
  actingAgent: AgentRecord | null,
  request: Request,
  deps: ModulesApiDeps,
): Promise<Response> {
  const auth = await authorizeChange(
    actingAgent,
    request,
    MODULE_OPERATIONS.disconnectHosting,
    deps,
  )
  if (auth instanceof Response) return auth
  const busy = await refuseWhileInstalling(deps)
  if (busy !== null) return busy
  if (!(await auth.consumeStepUp())) return STEP_UP_REQUIRED()

  const refusal = await deps.db.transaction(async (tx) => {
    if (!(await isStillAdmin(tx, auth.agent.id))) return ADMIN_REQUIRED()
    const current = await lockConnection(tx, deps)
    if (current instanceof Response) return current
    // `false`: another admin disconnected it first, and that is already recorded.
    if (current === null || !(await deps.connections.revoke(current.id, tx))) return null
    await recordModuleAdminEvent(tx, {
      agentId: auth.agent.id,
      action: 'hosting_disconnected',
      detail: { teamId: current.teamId, tokenFingerprint: current.tokenFingerprint },
    })
    return null
  })
  return refusal ?? noContent()
}

// --- /api/v1/modules/license ----------------------------------------------

/** `PUT /api/v1/modules/license`: store the license key, replacing any current one. Body: `licenseKey`, `stepUpToken`. */
export async function handlePutModuleLicense(
  actingAgent: AgentRecord | null,
  request: Request,
  deps: ModulesApiDeps,
): Promise<Response> {
  const auth = await authorizeChange(actingAgent, request, MODULE_OPERATIONS.setLicense, deps)
  if (auth instanceof Response) return auth

  const licenseKey = validateCredential(auth.body.licenseKey, MIN_LICENSE_KEY_LENGTH)
  if (licenseKey === null) {
    return apiError(400, 'validation_failed', 'licenseKey is missing or not a license key.')
  }

  if (!(await auth.consumeStepUp())) return STEP_UP_REQUIRED()
  const license = await deps.db.transaction(async (tx) => {
    if (!(await isStillAdmin(tx, auth.agent.id))) return null
    const stored = await deps.license.store(licenseKey, tx)
    await recordModuleAdminEvent(tx, {
      agentId: auth.agent.id,
      action: 'license_set',
      detail: { fingerprint: stored.fingerprint },
    })
    return stored
  })
  if (license === null) return ADMIN_REQUIRED()
  return json(200, { license: toLicenseJson(license) })
}

/** `DELETE /api/v1/modules/license`: forget the license key. Modules already running keep running. Body: `stepUpToken`. */
export async function handleDeleteModuleLicense(
  actingAgent: AgentRecord | null,
  request: Request,
  deps: ModulesApiDeps,
): Promise<Response> {
  const auth = await authorizeChange(actingAgent, request, MODULE_OPERATIONS.removeLicense, deps)
  if (auth instanceof Response) return auth
  if (!(await auth.consumeStepUp())) return STEP_UP_REQUIRED()

  const refusal = await deps.db.transaction(async (tx) => {
    if (!(await isStillAdmin(tx, auth.agent.id))) return ADMIN_REQUIRED()
    const removed = await deps.license.delete(tx)
    if (!removed) return null
    await recordModuleAdminEvent(tx, { agentId: auth.agent.id, action: 'license_removed' })
    return null
  })
  return refusal ?? noContent()
}
