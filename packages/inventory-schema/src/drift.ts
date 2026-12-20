import { createHash } from "node:crypto";
import type { McpServerFragment } from "@checkrail-ai/adapters-shared";
import { buildProxyUrl } from "@checkrail-ai/adapters-shared";
import type { ClientTarget } from "@checkrail-ai/manifest-schema";
import { CLIENT_TARGET_IDS } from "@checkrail-ai/manifest-schema/client-targets";
import { flattenClientTargetInventory } from "./sources.js";
import type {
  ClientTargetInventory,
  ClientTargetInventoryMcp,
  ClientTargetInventorySkillPack,
  DeviceInventorySnapshot,
  DriftFlag,
  InstalledSkillPackState,
  ManifestState,
  SkillPacksState,
  SyncedBundle,
} from "./types.js";

const KEYCHAIN_REF = /^\$\{KEYCHAIN:([^}]+)\}$/;

export function hashCommand(command?: string, args?: string[]): string | undefined {
  if (!command) return undefined;
  const payload = [command, ...(args ?? [])].join("\0");
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export function extractKeychainRefs(env?: Record<string, string>): string[] {
  if (!env) return [];
  return Object.values(env)
    .map((value) => KEYCHAIN_REF.exec(value)?.[1])
    .filter((key): key is string => Boolean(key));
}

function normalizePathname(pathname: string): string {
  return pathname.replace(/\/+$/, "") || "/";
}

export function isProxyRouted(
  fragment: McpServerFragment,
  ctx: {
    orgSlug: string;
    proxyMode: "cloud_gateway" | "local_proxy";
    localProxyPort?: number;
    gatewayBaseUrl?: string;
    mcpLoopbackPort?: number;
    deviceId?: string;
    clientTarget?: ClientTarget;
  },
): boolean {
  if (!fragment.url) return false;
  // Apply may write loopback RS URLs (ADR-0011) even when proxyMode is cloud_gateway.
  if (isLoopbackProxyUrl(fragment.url, fragment.id, ctx)) return true;
  // No gateway origin to compare against means we cannot vouch for the URL.
  if (ctx.proxyMode === "cloud_gateway" && !ctx.gatewayBaseUrl) return false;
  const expected = buildProxyUrl(fragment.id, { ...ctx, mcpLoopbackPort: undefined });
  try {
    const actual = new URL(fragment.url);
    const exp = new URL(expected);
    return (
      actual.origin === exp.origin &&
      normalizePathname(actual.pathname) === normalizePathname(exp.pathname) &&
      actual.username === "" &&
      actual.password === "" &&
      actual.search === exp.search &&
      actual.hash === exp.hash
    );
  } catch {
    return false;
  }
}

function isLoopbackProxyUrl(
  url: string,
  mcpServerId: string,
  ctx: { mcpLoopbackPort?: number; deviceId?: string; clientTarget?: ClientTarget },
): boolean {
  if (ctx.mcpLoopbackPort === undefined) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:") return false;
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
      return false;
    }
    if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
      return false;
    }
    const port = parsed.port ? Number(parsed.port) : 80;
    if (port !== ctx.mcpLoopbackPort) return false;
    const parts = parsed.pathname.split("/").filter(Boolean);
    // /mcp/{deviceId}/{clientTarget}/{mcpServerId}
    if (parts[0] !== "mcp" || parts.length !== 4) return false;
    if (ctx.deviceId !== undefined && decodeURIComponent(parts[1]!) !== ctx.deviceId) {
      return false;
    }
    if (ctx.clientTarget !== undefined && decodeURIComponent(parts[2]!) !== ctx.clientTarget) {
      return false;
    }
    return decodeURIComponent(parts[3]!) === mcpServerId;
  } catch {
    return false;
  }
}

export function mcpInventoryEntry(
  fragment: McpServerFragment,
  ctx: {
    orgSlug: string;
    proxyMode: "cloud_gateway" | "local_proxy";
    localProxyPort?: number;
    gatewayBaseUrl?: string;
    mcpLoopbackPort?: number;
    deviceId?: string;
    clientTarget?: ClientTarget;
  },
  keychainKeys: Set<string>,
  catalogEnv?: Record<string, string>,
): ClientTargetInventoryMcp {
  const refs = extractKeychainRefs(catalogEnv);
  const secretConfigured =
    refs.length === 0 || refs.every((keyId) => keychainKeys.has(keyId));
  return {
    id: fragment.id,
    name: fragment.id,
    transport: fragment.transport,
    commandHash: hashCommand(fragment.command, fragment.args),
    proxyRouted: isProxyRouted(fragment, ctx),
    secretConfigured,
  };
}

export function catalogMcpIds(bundles: SyncedBundle[]): Set<string> {
  const ids = new Set<string>();
  for (const bundle of bundles) {
    for (const server of bundle.manifest.spec?.mcpServers ?? []) {
      ids.add(server.id);
    }
  }
  return ids;
}

export function catalogSkillPackRefs(
  bundles: SyncedBundle[],
): Map<string, number> {
  const refs = new Map<string, number>();
  for (const bundle of bundles) {
    for (const ref of bundle.manifest.spec?.skillPackRefs ?? []) {
      const current = refs.get(ref.skillPackId);
      if (current === undefined || ref.version > current) {
        refs.set(ref.skillPackId, ref.version);
      }
    }
  }
  return refs;
}

export function skillPackInventoryEntries(
  installed: InstalledSkillPackState[],
  catalogRefs: Map<string, number>,
): ClientTargetInventorySkillPack[] {
  const orgHashes = new Set(installed.filter((p) => p.skillPackId).map((p) => p.contentHash));
  return installed.map((pack) => {
    const expected = pack.skillPackId ? catalogRefs.get(pack.skillPackId) : undefined;
    let installStatus: ClientTargetInventorySkillPack["installStatus"] = "current";
    if (pack.skillPackId && expected !== undefined) {
      installStatus =
        pack.version === undefined || pack.version < expected ? "out_of_date" : "current";
    } else if (!pack.skillPackId) {
      installStatus = "verify_failed";
    }
    const source: ClientTargetInventorySkillPack["source"] = pack.skillPackId
      ? "org"
      : orgHashes.has(pack.contentHash)
        ? "org"
        : "local";
    return {
      skillPackId: pack.skillPackId,
      version: pack.version,
      contentHash: pack.contentHash,
      installStatus,
      source,
    };
  });
}

export function assignedClientTargets(bundles: SyncedBundle[]): Set<ClientTarget> {
  const targets = new Set<ClientTarget>();
  for (const bundle of bundles) {
    const spec = bundle.manifest.spec as { clientTargets?: ClientTarget[] } | undefined;
    for (const clientTarget of spec?.clientTargets ?? []) {
      if (CLIENT_TARGET_IDS.includes(clientTarget)) targets.add(clientTarget);
    }
  }
  return targets;
}

export interface DriftContext {
  orgSlug: string;
  proxyMode: "cloud_gateway" | "local_proxy";
  localProxyPort?: number;
  gatewayBaseUrl?: string;
  manifestState: ManifestState;
  skillPacksState: SkillPacksState;
  keychainKeys: Set<string>;
  clientTargets: Partial<Record<ClientTarget, ClientTargetInventory>>;
  /** Latest bundles from sync (may be newer than manifestState). */
  syncBundles: SyncedBundle[];
}

export function detectDrift(ctx: DriftContext): DriftFlag[] {
  const flags: DriftFlag[] = [];
  const catalogIds = catalogMcpIds(ctx.syncBundles);
  const catalogRefs = catalogSkillPackRefs(ctx.syncBundles);

  for (const assigned of assignedClientTargets(ctx.syncBundles)) {
    const inventory = ctx.clientTargets[assigned];
    if (!inventory) {
      flags.push({ type: "client_not_detected", clientTarget: assigned });
      continue;
    }
    const detected = inventory.sources.some(
      (source) => source.clientDetected && source.supportStatus !== "not_detected",
    );
    if (!detected) {
      flags.push({ type: "client_not_detected", clientTarget: assigned });
    }
  }

  for (const [clientTarget, inventory] of Object.entries(ctx.clientTargets) as [
    ClientTarget,
    ClientTargetInventory,
  ][]) {
    if (!inventory) continue;
    for (const source of inventory.sources) {
      if (
        source.supportStatus === "unsupported_version" &&
        source.clientVersion
      ) {
        flags.push({
          type: "unsupported_client_version",
          clientTarget,
          version: source.clientVersion,
        });
      }
      if (source.policyStatus === "blocked") {
        for (const mcp of source.mcpServers) {
          flags.push({
            type: "policy_blocked",
            clientTarget,
            mcpServerId: mcp.id ?? mcp.name,
          });
        }
      }
      if (source.policyStatus === "unknown" && source.oauthGrantActive === false) {
        for (const mcp of source.mcpServers) {
          flags.push({
            type: "policy_unknown",
            clientTarget,
            mcpServerId: mcp.id ?? mcp.name,
          });
        }
      }
      for (const mcp of source.mcpServers) {
        const id = mcp.id ?? mcp.name;
        if (!catalogIds.has(id)) {
          flags.push({ type: "local_mcp_not_in_catalog", mcpName: mcp.name });
        }
      }
    }
  }

  const stateBySlug = new Map(ctx.manifestState.bundles.map((b) => [b.slug, b.version]));
  for (const bundle of ctx.syncBundles) {
    const actual = stateBySlug.get(bundle.slug);
    if (actual !== undefined && actual < bundle.version) {
      flags.push({
        type: "org_bundle_out_of_date",
        expectedVersion: bundle.version,
        actualVersion: actual,
      });
    }
  }

  for (const bundle of ctx.syncBundles) {
    for (const server of bundle.manifest.spec?.mcpServers ?? []) {
      for (const keyId of extractKeychainRefs(server.env)) {
        if (!ctx.keychainKeys.has(keyId)) {
          flags.push({ type: "secret_missing", mcpServerId: server.id, keyId });
        }
      }
      if (server.auth?.type === "static_headers") {
        for (const keyId of extractKeychainRefs(server.auth.headers)) {
          if (!ctx.keychainKeys.has(keyId)) {
            flags.push({ type: "secret_missing", mcpServerId: server.id, keyId });
          }
        }
      }
      for (const inventory of Object.values(ctx.clientTargets)) {
        // proxy: false servers are meant to run direct — not proxied is correct, not drift.
        if (!inventory || server.proxy === false) continue;
        const { mcpServers } = flattenClientTargetInventory(inventory);
        const installed = mcpServers.find((m) => (m.id ?? m.name) === server.id);
        if (installed && !installed.proxyRouted) {
          flags.push({ type: "proxy_misconfigured", mcpServerId: server.id });
        }
      }
    }
  }

  for (const [skillPackId, expectedVersion] of catalogRefs) {
    const installed = ctx.skillPacksState.packs.find((p) => p.skillPackId === skillPackId);
    if (installed && (installed.version ?? 0) < expectedVersion) {
      flags.push({
        type: "skill_pack_out_of_date",
        skillPackId,
        expectedVersion,
        actualVersion: installed.version ?? 0,
      });
    }
  }

  const seenUnmanagedHashes = new Set<string>();
  for (const inventory of Object.values(ctx.clientTargets)) {
    if (!inventory) continue;
    for (const source of inventory.sources) {
      for (const pack of source.skillPacks) {
        if (pack.source === "local" && pack.contentHash && !seenUnmanagedHashes.has(pack.contentHash)) {
          seenUnmanagedHashes.add(pack.contentHash);
          flags.push({ type: "local_skill_pack_unmanaged", contentHash: pack.contentHash });
        }
      }
    }
  }

  return flags;
}

export function buildDeviceInventorySnapshot(input: {
  deviceId: string;
  agentVersion: string;
  capturedAt?: string;
  ctx: DriftContext;
}): DeviceInventorySnapshot {
  const drift = detectDrift(input.ctx);
  return {
    deviceId: input.deviceId,
    capturedAt: input.capturedAt ?? new Date().toISOString(),
    agentVersion: input.agentVersion,
    clientTargets: input.ctx.clientTargets,
    drift,
  };
}
