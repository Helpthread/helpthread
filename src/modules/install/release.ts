/**
 * Getting one marketplace release, for the two callers that need it: the
 * installer (which deploys it) and the module API (which reads its settings
 * list before an admin installs it).
 */

import type { ModuleConfigV1 } from '../artifact/module-config.js'
import {
  type DownloadArtifactFailure,
  downloadVerifiedArtifact,
} from '../catalog/marketplace-client.js'
import {
  type ArtifactManifestIdentity,
  defaultExtractArtifact,
  type InstallCatalogClient,
} from './installer.js'

/** Worth trying again later. Everything else is a verdict on the release itself. */
const TRANSIENT_CODES: ReadonlySet<string> = new Set(['network-error', 'http-error'])

/** Adapt the marketplace client to what the installer needs. */
export function createInstallCatalogClient(
  getLicenseKey: () => Promise<string | null>,
): InstallCatalogClient {
  return {
    async downloadArtifact(params) {
      const result = await downloadVerifiedArtifact(params, { getLicenseKey })
      return result.ok
        ? { ok: true, artifact: result }
        : { ok: false, permanent: !TRANSIENT_CODES.has(result.code), message: result.message }
    },
  }
}

export type ReleaseDetails =
  | { ok: true; manifest: ArtifactManifestIdentity; config: ModuleConfigV1 }
  | { ok: false; code: DownloadArtifactFailure['code'] | 'unreadable-artifact' }

/** Download and verify one release, and read what it says it needs. Installs nothing. */
export async function loadReleaseDetails(
  params: { slug: string; version: string },
  getLicenseKey: () => Promise<string | null>,
): Promise<ReleaseDetails> {
  const result = await downloadVerifiedArtifact(params, { getLicenseKey })
  if (!result.ok) return { ok: false, code: result.code }
  try {
    const { moduleConfig } = await defaultExtractArtifact(result.tarballBytes, {
      moduleSlug: params.slug,
      version: params.version,
    })
    return { ok: true, manifest: result.manifest, config: moduleConfig }
  } catch {
    return { ok: false, code: 'unreadable-artifact' }
  }
}
