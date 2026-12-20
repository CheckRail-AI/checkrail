import {
  mergeBundleManifests,
  readStoredManifest,
  resolveConnectorRefs,
  type BundleManifest,
  type ConnectorDefinition,
} from '@checkrail-ai/manifest-schema'
import type { SyncAssignment } from '../generated/client.js'

export interface ResolvedBundle {
  bundleId: string
  slug: string
  bundleVersionId: string
  version: number
  manifest: BundleManifest
  priority: number
}

export interface SyncBundleVersionRow {
  id: string
  bundleId: string
  version: number
  manifest: unknown
  bundle: { slug: string }
}

/**
 * Map assignments + published versions to ordered bundle payloads, with every
 * `connectorRef` resolved against the org's enabled connectors (ADR-0022): a
 * Device never sees a reference, and a disabled connector drops out.
 */
export function resolveAssignedBundles(
  assignments: SyncAssignment[],
  versions: SyncBundleVersionRow[],
  connectors: { enabled: ReadonlyMap<string, ConnectorDefinition>; disabled: ReadonlySet<string> },
): ResolvedBundle[] {
  const byId = new Map(versions.map((v) => [v.id, v]))
  const bundles: ResolvedBundle[] = []

  for (const assignment of assignments) {
    const version = byId.get(assignment.bundleVersionId)
    if (!version) continue
    bundles.push({
      bundleId: version.bundleId,
      slug: version.bundle.slug,
      bundleVersionId: version.id,
      version: version.version,
      manifest: resolveConnectorRefs(
        readStoredManifest(version.manifest, `bundleVersion ${version.id}`),
        connectors.enabled,
        connectors.disabled,
      ).manifest,
      priority: assignment.priority,
    })
  }

  return bundles
}

export function mergeAssignedBundles(bundles: ResolvedBundle[]) {
  return mergeBundleManifests(
    bundles.map((b) => ({
      manifest: b.manifest,
      priority: b.priority,
      bundleVersionId: b.bundleVersionId,
    })),
  )
}
