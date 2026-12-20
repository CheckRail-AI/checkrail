import type { BundleManifest, ClientTarget, McpServer, SkillPackRef } from "./index.js";

export interface BundleAssignmentInput {
  manifest: BundleManifest;
  priority: number;
  bundleVersionId?: string;
}

export interface MergeResult {
  manifest: BundleManifest;
  warnings: string[];
}

/** Merge published bundle manifests by assignment priority (higher wins on conflict). */
export function mergeBundleManifests(assignments: BundleAssignmentInput[]): MergeResult {
  const warnings: string[] = [];
  const empty: BundleManifest = {
    apiVersion: "checkrail/v1",
    kind: "Bundle",
    metadata: { name: "merged" },
    spec: { clientTargets: [], mcpServers: [], skillPackRefs: [] },
  };

  if (assignments.length === 0) {
    return { manifest: empty, warnings };
  }

  const sorted = [...assignments].sort((a, b) => b.priority - a.priority);
  const mcpById = new Map<string, McpServer>();
  const skillPackById = new Map<string, SkillPackRef>();
  const clientTargets = new Set<ClientTarget>();

  for (const assignment of sorted) {
    const spec = assignment.manifest.spec;
    for (const target of spec.clientTargets ?? []) {
      clientTargets.add(target);
    }
    for (const server of spec.mcpServers ?? []) {
      if (mcpById.has(server.id)) {
        warnings.push(
          `mcpServer id "${server.id}" conflict: kept higher-priority assignment`,
        );
      } else {
        const inherited =
          server.clientTargets !== undefined
            ? server
            : spec.clientTargets !== undefined
              ? { ...server, clientTargets: [...spec.clientTargets] }
              : server;
        mcpById.set(server.id, inherited);
      }
    }
    for (const ref of spec.skillPackRefs ?? []) {
      const existing = skillPackById.get(ref.skillPackId);
      if (existing) {
        if (existing.version !== ref.version) {
          warnings.push(
            `skillPack "${ref.skillPackId}" version conflict: kept v${existing.version}`,
          );
        }
      } else {
        const inherited =
          ref.clientTargets !== undefined
            ? ref
            : spec.clientTargets !== undefined
              ? { ...ref, clientTargets: [...spec.clientTargets] }
              : ref;
        skillPackById.set(ref.skillPackId, inherited);
      }
    }
  }

  const first = sorted[0]!.manifest;
  return {
    manifest: {
      apiVersion: "checkrail/v1",
      kind: "Bundle",
      metadata: {
        name: "merged",
        displayName: first.metadata.displayName,
        description: first.metadata.description,
      },
      spec: {
        clientTargets: [...clientTargets],
        mcpServers: [...mcpById.values()],
        skillPackRefs: [...skillPackById.values()],
      },
    },
    warnings,
  };
}
