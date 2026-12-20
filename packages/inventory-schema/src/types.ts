import type { ClientTarget } from "@checkrail-ai/manifest-schema";

export type InstallStatus = "current" | "out_of_date" | "missing" | "verify_failed";
export type SkillPackSource = "org" | "local" | "unknown";
export type ConfigSourceScope = "user_global";
export type PolicyStatus = "allowed" | "blocked" | "unknown";
export type ClientSupportStatus = "supported" | "unsupported_version" | "not_detected";

export interface ClientTargetInventoryMcp {
  id?: string | null;
  name: string;
  transport: string;
  commandHash?: string | null;
  proxyRouted: boolean;
  secretConfigured: boolean;
}

export interface ClientTargetInventorySkillPack {
  skillPackId?: string | null;
  version?: number | null;
  contentHash: string;
  installStatus: InstallStatus;
  source: SkillPackSource;
}

export interface InventoryConfigSource {
  sourceId: string;
  scope: ConfigSourceScope;
  clientDetected: boolean;
  clientVersion?: string | null;
  supportStatus: ClientSupportStatus;
  policyStatus: PolicyStatus;
  oauthGrantActive?: boolean | null;
  mcpServers: ClientTargetInventoryMcp[];
  skillPacks: ClientTargetInventorySkillPack[];
}

export interface ClientTargetInventory {
  sources: InventoryConfigSource[];
}

export type DriftFlag =
  | { type: "local_mcp_not_in_catalog"; mcpName: string }
  | { type: "org_bundle_out_of_date"; expectedVersion: number; actualVersion: number }
  | { type: "secret_missing"; mcpServerId: string; keyId: string }
  | { type: "proxy_misconfigured"; mcpServerId: string }
  | { type: "skill_pack_out_of_date"; skillPackId: string; expectedVersion: number; actualVersion: number }
  | { type: "local_skill_pack_unmanaged"; contentHash: string }
  | { type: "policy_blocked"; clientTarget: ClientTarget; mcpServerId: string }
  | { type: "policy_unknown"; clientTarget: ClientTarget; mcpServerId: string }
  | { type: "unsupported_client_version"; clientTarget: ClientTarget; version: string }
  | { type: "client_not_detected"; clientTarget: ClientTarget };

export interface DeviceInventorySnapshot {
  deviceId: string;
  capturedAt: string;
  agentVersion: string;
  clientTargets: Partial<Record<ClientTarget, ClientTargetInventory>>;
  drift: DriftFlag[];
}

export interface SyncedBundle {
  bundleId: string;
  slug: string;
  bundleVersionId: string;
  version: number;
  manifest: {
    spec?: {
      clientTargets?: ClientTarget[];
      mcpServers?: {
        id: string;
        env?: Record<string, string>;
        auth?: { type: string; headers?: Record<string, string> };
        proxy?: boolean;
      }[];
      skillPackRefs?: { skillPackId: string; version: number }[];
    };
  };
}

export interface InstalledSkillPackState {
  slug: string;
  skillPackId?: string;
  version?: number;
  contentHash: string;
}

export interface SkillPacksState {
  packs: InstalledSkillPackState[];
}

export interface ManifestState {
  fetchedAt: string;
  proxyMode: "cloud_gateway" | "local_proxy";
  pollIntervalMinutes: number;
  bundles: SyncedBundle[];
}
