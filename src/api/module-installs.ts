/**
 * The module install API (docs/modules/installing.md): browse the marketplace,
 * start an install, follow it, and remove it.
 *
 * Every route is admin only, and starting or removing an install needs a
 * step-up token for exactly that release or install. Neither does the work in
 * the request: both answer `202` and leave it to the queue
 * (`src/modules/install/installer.ts`).
 */

import type { Queryable } from '../db/client.js'
import type { CatalogFeedResult } from '../modules/catalog/marketplace-client.js'
import { encryptSettings, type ModuleInstallJob } from '../modules/install/installer.js'
import type { ReleaseDetails } from '../modules/install/release.js'
import type { AgentRecord } from '../store/agents.js'
import {
  ModuleAlreadyInstalledError,
  type ModuleInstallEvent,
  type ModuleInstallRecord,
  type ModuleInstallState,
  type ModuleInstallStore,
} from '../store/module-installs.js'
import { ModuleLicenseDecryptError } from '../store/module-license.js'
import {
  ADMIN_REQUIRED,
  authorizeChange,
  isStillAdmin,
  type ModulesApiDeps,
  STEP_UP_REQUIRED,
  takeHostingTurn,
  UNAUTHORIZED,
} from './modules.js'
import { apiError, json } from './responses.js'
import { isUuid } from './uuid.js'

/** What the install routes need beyond {@link ModulesApiDeps}. */
export interface ModuleInstallsApiDeps {
  store: ModuleInstallStore
  /** Hand `job` to the installer's queue as part of `tx`, so an accepted request always has its job. */
  enqueueJob(job: ModuleInstallJob, tx: Queryable): Promise<void>
  fetchCatalog(): Promise<CatalogFeedResult>
  loadRelease(params: { slug: string; version: string }): Promise<ReleaseDetails>
  /** Must be the installer's own `encryptionKey`, which decrypts what this encrypts. */
  settingsKey: Buffer
  /** This deployment's public host name, recorded on each install. */
  domain: string
}

const MAX_SETTING_LENGTH = 10_000
const VERSION_PATTERN = /^[0-9A-Za-z.+-]{1,64}$/
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/

const NOT_FOUND = () => apiError(404, 'not_found', 'No such install.')
const HOSTING_REQUIRED = () => apiError(409, 'hosting_required', 'Connect your Vercel team first.')
const LICENSE_REQUIRED = () => apiError(409, 'license_required', 'Add your license key first.')

function refuseNonAdmin(actingAgent: AgentRecord | null): Response | null {
  if (actingAgent === null) return UNAUTHORIZED()
  return actingAgent.role === 'admin' ? null : ADMIN_REQUIRED()
}

// --- catalog ---------------------------------------------------------------

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)
/** The catalog's links end up as links in the UI, so nothing but https gets through. */
const link = (value: unknown): string | null =>
  typeof value === 'string' && value.startsWith('https://') ? value : null

/** `GET /api/v1/modules/catalog`: what the marketplace offers. A malformed entry is left out rather than failing the list. */
export async function handleGetModuleCatalog(
  actingAgent: AgentRecord | null,
  deps: ModulesApiDeps,
): Promise<Response> {
  const refusal = refuseNonAdmin(actingAgent)
  if (refusal !== null) return refusal
  const result = await deps.installs.fetchCatalog()
  if (!result.ok) return CATALOG_UNREACHABLE()

  const modules = result.feed.modules.flatMap((entry) => {
    const slug = text(entry?.slug)
    const name = text(entry?.name)
    if (slug === null || name === null || !SLUG_PATTERN.test(slug)) return []
    return [
      {
        slug,
        name,
        summary: text(entry.summary) ?? '',
        category: text(entry.cluster),
        latestVersion: text(entry.latestVersion),
        priceUsd: typeof entry.priceUsd === 'number' ? entry.priceUsd : null,
        billingInterval: text(entry.billingInterval),
        docsUrl: link(entry.docsUrl),
        changelogUrl: link(entry.changelogUrl),
      },
    ]
  })
  return json(200, { modules })
}

const CATALOG_UNREACHABLE = () =>
  apiError(502, 'marketplace_unreachable', 'Could not reach the marketplace. Try again.')

/** Fetch a release, or the response explaining why it can't be used. */
async function loadRelease(
  release: { slug: string; version: string },
  deps: ModulesApiDeps,
): Promise<Extract<ReleaseDetails, { ok: true }> | Response> {
  if (!SLUG_PATTERN.test(release.slug) || !VERSION_PATTERN.test(release.version)) {
    return apiError(404, 'release_not_found', 'The marketplace has no such release.')
  }
  if ((await deps.license.getDisplayInfo()) === null) return LICENSE_REQUIRED()

  let details: ReleaseDetails
  try {
    details = await deps.installs.loadRelease(release)
  } catch (err) {
    // The stored key is unreadable, e.g. its encryption key changed.
    if (err instanceof ModuleLicenseDecryptError) return LICENSE_REQUIRED()
    throw err
  }
  if (details.ok) return details
  switch (details.code) {
    case 'network-error':
      return CATALOG_UNREACHABLE()
    case 'http-error':
      return apiError(
        409,
        'release_refused',
        'The marketplace would not provide this module. Check that your license key covers it.',
      )
    case 'module-not-found':
    case 'version-not-found':
      return apiError(404, 'release_not_found', 'The marketplace has no such release.')
    default:
      return apiError(
        409,
        'release_unusable',
        'This release did not pass its checks, so it cannot be installed.',
      )
  }
}

/** `GET /api/v1/modules/catalog/{slug}/releases/{version}`: what this release needs from the admin before it can be installed. */
export async function handleGetModuleRelease(
  release: { slug: string; version: string },
  actingAgent: AgentRecord | null,
  deps: ModulesApiDeps,
): Promise<Response> {
  const refusal = refuseNonAdmin(actingAgent)
  if (refusal !== null) return refusal
  const details = await loadRelease(release, deps)
  if (details instanceof Response) return details
  return json(200, {
    module: release.slug,
    version: release.version,
    canTriage: details.config.canTriage === true,
    settings: details.config.env
      .filter((setting) => setting.owner === 'operator-managed')
      .map(({ name, required, sensitive, description }) => ({
        name,
        required,
        sensitive,
        description,
      })),
  })
}

// --- wire shape --------------------------------------------------------------

type InstallStatus = 'installing' | 'active' | 'failed' | 'removing' | 'removed'

const FAILED_STATES: ReadonlySet<ModuleInstallState> = new Set([
  'build_failed',
  'verification_failed',
  'cleanup_required',
])

/** The parts of an event's `detail` that are safe and useful to show. Never return `detail` itself: it is free-form. */
function readDetail(event: ModuleInstallEvent | undefined) {
  const detail = (event?.detail ?? {}) as Record<string, unknown>
  return {
    reason: text(detail.reasonCode),
    removing: detail.targetState === 'abandoned',
    projectDeleted: detail.projectDeleted,
  }
}

function toInstallJson(install: ModuleInstallRecord, events: ModuleInstallEvent[]) {
  const last = readDetail(events.at(-1))
  let status: InstallStatus = 'installing'
  if (install.state === 'active') status = 'active'
  else if (install.state === 'abandoned') status = 'removed'
  else if (install.state === 'cleanup_pending') status = last.removing ? 'removing' : 'failed'
  else if (FAILED_STATES.has(install.state)) status = 'failed'
  return {
    id: install.id,
    module: install.moduleSlug,
    version: install.desiredReleaseVersion,
    status,
    step: install.state,
    failureReason: status === 'failed' ? last.reason : null,
    // Removing a module can't delete its Vercel project once that team is disconnected.
    projectLeftBehind: status === 'removed' && last.projectDeleted === false,
    createdAt: install.createdAt.toISOString(),
    updatedAt: install.updatedAt.toISOString(),
  }
}

// --- installs ----------------------------------------------------------------

/** `GET /api/v1/modules/installs`: every install, newest first, including failed and removed ones. */
export async function handleListModuleInstalls(
  actingAgent: AgentRecord | null,
  deps: ModulesApiDeps,
): Promise<Response> {
  const refusal = refuseNonAdmin(actingAgent)
  if (refusal !== null) return refusal
  const { store } = deps.installs
  const installs = await Promise.all(
    (await store.list()).map(async (install) =>
      toInstallJson(install, await store.listEvents(install.id)),
    ),
  )
  return json(200, { installs })
}

/** `GET /api/v1/modules/installs/{id}`: one install, with every step it has been through. */
export async function handleGetModuleInstall(
  id: string,
  actingAgent: AgentRecord | null,
  deps: ModulesApiDeps,
): Promise<Response> {
  const refusal = refuseNonAdmin(actingAgent)
  if (refusal !== null) return refusal
  const install = isUuid(id) ? await deps.installs.store.get(id) : null
  if (install === null) return NOT_FOUND()
  const events = await deps.installs.store.listEvents(id)
  return json(200, {
    install: toInstallJson(install, events),
    events: events.map((event) => ({
      step: event.toState,
      reason: readDetail(event).reason,
      agentId: event.actorAgentId,
      at: event.at.toISOString(),
    })),
  })
}

/** Check the admin's settings against what the release declares. Returns the settings, or what is wrong with them. */
function validateSettings(
  raw: unknown,
  declared: { name: string; required: boolean }[],
): Record<string, string> | string {
  const given = raw ?? {}
  if (typeof given !== 'object' || Array.isArray(given)) return 'settings must be an object.'
  const names = new Set(declared.map((setting) => setting.name))
  const settings: Record<string, string> = {}
  for (const [name, value] of Object.entries(given)) {
    if (!names.has(name)) return 'settings has a name this module does not ask for.'
    if (typeof value !== 'string' || value.length > MAX_SETTING_LENGTH) {
      return `${name} must be text of at most ${MAX_SETTING_LENGTH} characters.`
    }
    const trimmed = value.trim()
    if (trimmed !== '') settings[name] = trimmed
  }
  const missing = declared.find(
    (setting) => setting.required && !Object.hasOwn(settings, setting.name),
  )
  return missing === undefined ? settings : `${missing.name} is required.`
}

/** `POST /api/v1/modules/catalog/{slug}/releases/{version}/install`. Body: `settings`, `allowTriage`, `stepUpToken` and, optionally, `teamId`: the Vercel team the admin was shown. */
export async function handleInstallModule(
  release: { slug: string; version: string },
  actingAgent: AgentRecord | null,
  request: Request,
  deps: ModulesApiDeps,
): Promise<Response> {
  const auth = await authorizeChange(
    actingAgent,
    request,
    `modules.install:${release.slug}@${release.version}`,
    deps,
  )
  if (auth instanceof Response) return auth

  const connection = await deps.connections.getActive()
  if (connection === null) return HOSTING_REQUIRED()
  // The transaction below refuses if the connection changes after this.
  if (auth.body.teamId !== undefined && auth.body.teamId !== connection.teamId) {
    return apiError(
      409,
      'hosting_changed',
      'A different Vercel team is connected now. Reload and check the team before installing.',
    )
  }
  const license = await deps.license.getDisplayInfo()
  if (license === null) return LICENSE_REQUIRED()
  const details = await loadRelease(release, deps)
  if (details instanceof Response) return details

  const settings = validateSettings(
    auth.body.settings,
    details.config.env.filter((setting) => setting.owner === 'operator-managed'),
  )
  if (typeof settings === 'string') return apiError(400, 'validation_failed', settings)
  const allowTriage = auth.body.allowTriage === true
  if (details.config.canTriage && !allowTriage) {
    return apiError(
      400,
      'triage_consent_required',
      'This module changes tags and status. Set allowTriage to true to allow that.',
    )
  }

  if (!(await auth.consumeStepUp())) return STEP_UP_REQUIRED()
  const { store, settingsKey, domain, enqueueJob } = deps.installs
  let install: ModuleInstallRecord | Response
  try {
    install = await deps.db.transaction(async (tx) => {
      // Fetching the release can take a while. The admin may have lost the role
      // meanwhile, or the hosting connection may have been replaced.
      if (!(await isStillAdmin(tx, auth.agent.id))) return ADMIN_REQUIRED()
      await takeHostingTurn(tx)
      const current = await deps.connections.getActive(tx)
      if (current?.id !== connection.id) return HOSTING_REQUIRED()
      const created = await store.create(
        {
          // One confirmation starts one install.
          idempotencyKey: auth.stepUpNonce,
          moduleSlug: release.slug,
          entitlementId: license.fingerprint,
          domain,
          vercelConnectionId: connection.id,
          desiredReleaseVersion: release.version,
          artifactDigest: details.manifest.artifactSha256,
          manifestKeyId: details.manifest.keyId,
        },
        auth.agent.id,
        tx,
      )
      await enqueueJob(
        {
          installId: created.id,
          settingsCiphertext: encryptSettings(settings, settingsKey),
          allowTriage,
        },
        tx,
      )
      return created
    })
  } catch (err) {
    if (err instanceof ModuleAlreadyInstalledError) {
      return apiError(
        409,
        'already_installed',
        'This module is already installed, or is still being installed or removed.',
      )
    }
    throw err
  }
  if (install instanceof Response) return install
  return json(202, {
    install: toInstallJson(install, await deps.installs.store.listEvents(install.id)),
  })
}

/**
 * `DELETE /api/v1/modules/installs/{id}`: cancel an install in progress,
 * uninstall an active module, or clear up after a failed one. Body: `stepUpToken`.
 * Safe to repeat, which is also how to resume a removal that got stuck.
 */
export async function handleRemoveModuleInstall(
  id: string,
  actingAgent: AgentRecord | null,
  request: Request,
  deps: ModulesApiDeps,
): Promise<Response> {
  const auth = await authorizeChange(actingAgent, request, `modules.remove:${id}`, deps)
  if (auth instanceof Response) return auth
  const install = isUuid(id) ? await deps.installs.store.get(id) : null
  if (install === null) return NOT_FOUND()

  if (!(await auth.consumeStepUp())) return STEP_UP_REQUIRED()
  const { enqueueJob, settingsKey } = deps.installs
  const accepted = await deps.db.transaction(async (tx) => {
    if (!(await isStillAdmin(tx, auth.agent.id))) return false
    await enqueueJob(
      {
        installId: install.id,
        settingsCiphertext: encryptSettings({}, settingsKey),
        removedByAgentId: auth.agent.id,
      },
      tx,
    )
    return true
  })
  return accepted ? json(202, {}) : ADMIN_REQUIRED()
}
