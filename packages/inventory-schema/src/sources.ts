import { createHash } from "node:crypto";
import type { ClientTarget } from "@checkrail-ai/manifest-schema";
import type {
  ClientTargetInventory,
  ClientTargetInventoryMcp,
  ClientTargetInventorySkillPack,
  ClientSupportStatus,
  ConfigSourceScope,
  InventoryConfigSource,
  PolicyStatus,
} from "./types.js";

/** Opaque config-source identifier — never embed filesystem paths. */
export function opaqueSourceId(clientTarget: ClientTarget, scope: ConfigSourceScope): string {
  return createHash("sha256").update(`${clientTarget}:${scope}`).digest("hex").slice(0, 16);
}

export function buildConfigSource(input: {
  clientTarget: ClientTarget;
  scope?: ConfigSourceScope;
  clientDetected: boolean;
  clientVersion?: string | null;
  supportStatus: ClientSupportStatus;
  policyStatus?: PolicyStatus;
  oauthGrantActive?: boolean | null;
  mcpServers: ClientTargetInventoryMcp[];
  skillPacks: ClientTargetInventorySkillPack[];
}): InventoryConfigSource {
  const scope = input.scope ?? "user_global";
  return {
    sourceId: opaqueSourceId(input.clientTarget, scope),
    scope,
    clientDetected: input.clientDetected,
    clientVersion: input.clientVersion ?? null,
    supportStatus: input.supportStatus,
    policyStatus: input.policyStatus ?? "unknown",
    oauthGrantActive: input.oauthGrantActive ?? null,
    mcpServers: input.mcpServers,
    skillPacks: input.skillPacks,
  };
}

export function flattenClientTargetInventory(
  inventory: ClientTargetInventory,
): { mcpServers: ClientTargetInventoryMcp[]; skillPacks: ClientTargetInventorySkillPack[] } {
  const mcpServers: ClientTargetInventoryMcp[] = [];
  const skillPacks: ClientTargetInventorySkillPack[] = [];
  for (const source of inventory.sources) {
    mcpServers.push(...source.mcpServers);
    skillPacks.push(...source.skillPacks);
  }
  return { mcpServers, skillPacks };
}
