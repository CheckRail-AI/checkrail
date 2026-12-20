import { z } from "zod";
import { CLIENT_TARGET_IDS } from "@checkrail-ai/manifest-schema/client-targets";

const clientTargetInventoryMcpSchema = z.object({
  id: z.string().nullish(),
  name: z.string(),
  transport: z.string(),
  commandHash: z.string().nullish(),
  proxyRouted: z.boolean(),
  secretConfigured: z.boolean(),
});

const clientTargetInventorySkillPackSchema = z.object({
  skillPackId: z.string().nullish(),
  version: z.number().nullish(),
  contentHash: z.string(),
  installStatus: z.enum(["current", "out_of_date", "missing", "verify_failed"]),
  source: z.enum(["org", "local", "unknown"]),
});

const inventoryConfigSourceSchema = z.object({
  sourceId: z.string().min(1),
  scope: z.literal("user_global"),
  clientDetected: z.boolean(),
  clientVersion: z.string().nullish(),
  supportStatus: z.enum(["supported", "unsupported_version", "not_detected"]),
  policyStatus: z.enum(["allowed", "blocked", "unknown"]),
  oauthGrantActive: z.boolean().nullish(),
  mcpServers: z.array(clientTargetInventoryMcpSchema),
  skillPacks: z.array(clientTargetInventorySkillPackSchema),
});

const clientTargetInventorySchema = z.object({
  sources: z.array(inventoryConfigSourceSchema),
});

const driftFlagSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("local_mcp_not_in_catalog"), mcpName: z.string() }),
  z.object({
    type: z.literal("org_bundle_out_of_date"),
    expectedVersion: z.number(),
    actualVersion: z.number(),
  }),
  z.object({
    type: z.literal("secret_missing"),
    mcpServerId: z.string(),
    keyId: z.string(),
  }),
  z.object({ type: z.literal("proxy_misconfigured"), mcpServerId: z.string() }),
  z.object({
    type: z.literal("skill_pack_out_of_date"),
    skillPackId: z.string(),
    expectedVersion: z.number(),
    actualVersion: z.number(),
  }),
  z.object({ type: z.literal("local_skill_pack_unmanaged"), contentHash: z.string() }),
  z.object({
    type: z.literal("policy_blocked"),
    clientTarget: z.enum(CLIENT_TARGET_IDS),
    mcpServerId: z.string(),
  }),
  z.object({
    type: z.literal("policy_unknown"),
    clientTarget: z.enum(CLIENT_TARGET_IDS),
    mcpServerId: z.string(),
  }),
  z.object({
    type: z.literal("unsupported_client_version"),
    clientTarget: z.enum(CLIENT_TARGET_IDS),
    version: z.string(),
  }),
  z.object({
    type: z.literal("client_not_detected"),
    clientTarget: z.enum(CLIENT_TARGET_IDS),
  }),
]);

export const deviceInventorySnapshotSchema = z.object({
  deviceId: z.string().min(1),
  capturedAt: z.string().datetime(),
  agentVersion: z.string().min(1),
  clientTargets: z.record(z.enum(CLIENT_TARGET_IDS), clientTargetInventorySchema),
  drift: z.array(driftFlagSchema),
});

export type DeviceInventorySnapshotInput = z.infer<typeof deviceInventorySnapshotSchema>;

export function parseDeviceInventorySnapshot(input: unknown) {
  return deviceInventorySnapshotSchema.safeParse(input);
}

export function countDriftFlags(snapshot: DeviceInventorySnapshotInput): number {
  return snapshot.drift.length;
}

export function summarizeDriftByType(snapshot: DeviceInventorySnapshotInput): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const flag of snapshot.drift) {
    counts[flag.type] = (counts[flag.type] ?? 0) + 1;
  }
  return counts;
}
