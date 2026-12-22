/**
 * `module_admin_events` (migration 051): who connected or removed the hosting
 * account and the marketplace license key, and when. Append-only: this file
 * offers no update or delete. Per-install history lives in
 * `module_install_events` (`./module-installs.ts`) instead.
 */

import type { Queryable } from '../db/client.js'

export type ModuleAdminAction =
  | 'hosting_connected'
  | 'hosting_disconnected'
  | 'license_set'
  | 'license_removed'

/**
 * Record one action, in the same transaction as the change it describes.
 * `detail` is kept forever, so it must never hold a token or license key, only
 * identifiers and fingerprints.
 */
export async function recordModuleAdminEvent(
  tx: Queryable,
  event: { agentId: string; action: ModuleAdminAction; detail?: Record<string, string> },
): Promise<void> {
  await tx.query('INSERT INTO module_admin_events (agent_id, action, detail) VALUES ($1, $2, $3)', [
    event.agentId,
    event.action,
    JSON.stringify(event.detail ?? {}),
  ])
}
