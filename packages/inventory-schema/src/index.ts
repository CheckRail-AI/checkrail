export type {
  ClientSupportStatus,
  ConfigSourceScope,
  DeviceInventorySnapshot,
  DriftFlag,
  InstalledSkillPackState,
  InstallStatus,
  InventoryConfigSource,
  ManifestState,
  ClientTargetInventory,
  ClientTargetInventoryMcp,
  ClientTargetInventorySkillPack,
  PolicyStatus,
  SkillPackSource,
  SkillPacksState,
  SyncedBundle,
} from "./types.js";

export {
  countDriftFlags,
  deviceInventorySnapshotSchema,
  parseDeviceInventorySnapshot,
  summarizeDriftByType,
  type DeviceInventorySnapshotInput,
} from "./schema.js";

export {
  assignedClientTargets,
  buildDeviceInventorySnapshot,
  catalogMcpIds,
  catalogSkillPackRefs,
  detectDrift,
  extractKeychainRefs,
  hashCommand,
  isProxyRouted,
  mcpInventoryEntry,
  skillPackInventoryEntries,
  type DriftContext,
} from "./drift.js";

export { listKeychainKeyIds, scanDeviceInventory, type ScanOptions } from "./scan.js";
export {
  buildConfigSource,
  flattenClientTargetInventory,
  opaqueSourceId,
} from "./sources.js";
export { csvCell, csvRow } from "./csv.js";

import type { DeviceInventorySnapshot } from "./types.js";
import { csvRow } from "./csv.js";

export function inventorySnapshotToCsv(snapshot: DeviceInventorySnapshot): string {
  const lines = [
    "section,clientTarget,name,transport,proxyRouted,secretConfigured,installStatus,source,contentHash,driftType,detail",
  ];

  for (const [clientTarget, inventory] of Object.entries(snapshot.clientTargets)) {
    if (!inventory) continue;
    for (const source of inventory.sources) {
      for (const mcp of source.mcpServers) {
        lines.push(
          csvRow([
            "mcp",
            clientTarget,
            mcp.name,
            mcp.transport,
            String(mcp.proxyRouted),
            String(mcp.secretConfigured),
            "",
            "",
            "",
            source.policyStatus,
            source.sourceId,
          ]),
        );
      }
      for (const pack of source.skillPacks) {
        lines.push(
          csvRow([
            "skill",
            clientTarget,
            pack.skillPackId ?? "",
            "",
            "",
            "",
            pack.installStatus,
            pack.source,
            pack.contentHash,
            source.supportStatus,
            source.sourceId,
          ]),
        );
      }
    }
  }

  for (const flag of snapshot.drift) {
    const detail =
      flag.type === "local_mcp_not_in_catalog"
        ? flag.mcpName
        : flag.type === "org_bundle_out_of_date"
          ? `${flag.actualVersion}->${flag.expectedVersion}`
          : flag.type === "secret_missing"
            ? `${flag.mcpServerId}:${flag.keyId}`
            : flag.type === "proxy_misconfigured"
              ? flag.mcpServerId
              : flag.type === "skill_pack_out_of_date"
                ? `${flag.skillPackId}:${flag.actualVersion}->${flag.expectedVersion}`
                : flag.type === "policy_blocked" || flag.type === "policy_unknown"
                  ? `${flag.clientTarget}:${flag.mcpServerId}`
                  : flag.type === "unsupported_client_version"
                    ? `${flag.clientTarget}:${flag.version}`
                    : flag.type === "client_not_detected"
                      ? flag.clientTarget
                      : flag.contentHash;
    lines.push(csvRow(["drift", "", "", "", "", "", "", "", "", flag.type, detail]));
  }

  return `${lines.join("\n")}\n`;
}
