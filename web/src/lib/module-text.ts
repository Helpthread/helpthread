/** Plain words for the states and failure codes the module API reports (docs/modules/installing.md). */

import type { ModuleInstallStatus } from './api-types'

/** `pill` is the `StatusPill` status each one borrows its color from. */
export const INSTALL_STATUS: Record<ModuleInstallStatus, { label: string; pill: string }> = {
  installing: { label: 'Installing', pill: 'pending' },
  active: { label: 'Active', pill: 'active' },
  failed: { label: 'Failed', pill: 'spam' },
  removing: { label: 'Removing', pill: 'pending' },
  removed: { label: 'Removed', pill: 'closed' },
}

const STEPS: Record<string, string> = {
  planned: 'Install requested',
  credentials_issued: 'Credentials created',
  project_created: 'Vercel project created',
  artifact_uploaded: 'Module and settings uploaded',
  deployment_created: 'Deployment started',
  build_pending: 'Waiting for Vercel to deploy',
  bootstrap_pending: 'Deployed, checking that it answers',
  endpoint_verified: 'Module answered correctly',
  active: 'Active',
  cleanup_pending: 'Turning off access',
  build_failed: 'Install failed',
  verification_failed: 'Install failed',
  cleanup_required: 'Install failed',
  abandoned: 'Removed',
}

const FAILURES: Record<string, string> = {
  vercel_connection_unavailable: 'The Vercel connection it started with is gone.',
  project_name_conflict:
    'Vercel already has a project with the name this install needs. If it was created when this install started, delete it in Vercel. If it wasn’t, or you aren’t sure, leave it.',
  project_creation_failed: 'Vercel would not create the project.',
  artifact_download_failed: 'The marketplace would not provide the module.',
  artifact_identity_mismatch: 'The marketplace sent something other than the approved release.',
  artifact_extraction_failed: 'The release could not be unpacked.',
  unsupported_engine_managed_var: 'The module needs a newer version of Helpthread.',
  missing_required_operator_var: 'A required setting was missing.',
  triage_not_allowed: 'The module needs permission to change tags and status.',
  artifact_config_upload_failed: 'Vercel would not accept the module or its settings.',
  deployment_creation_failed: 'Vercel would not start the deployment.',
  build_failed_remote: 'Vercel reported that the deployment failed.',
  build_timeout: 'Vercel took too long to deploy it.',
  endpoint_challenge_failed: 'The module did not answer Helpthread correctly.',
  webhook_url_collision: 'Another webhook already uses its address.',
}

export function stepText(step: string): string {
  return STEPS[step] ?? step
}

export function failureText(reason: string | null): string {
  return (reason !== null && FAILURES[reason]) || 'Something went wrong inside Helpthread.'
}
