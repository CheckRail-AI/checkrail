import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { getStaticTOMLValue, parseTOML } from "toml-eslint-parser";
import { claudeCodeAdapter } from "@checkrail-ai/adapters-claude-code";
import { codexAdapter } from "@checkrail-ai/adapters-codex";
import { copilotCliAdapter } from "@checkrail-ai/adapters-copilot-cli";
import { cursorAdapter } from "@checkrail-ai/adapters-cursor";
import { antigravityAdapter } from "@checkrail-ai/adapters-antigravity";
import { geminiCliAdapter } from "@checkrail-ai/adapters-gemini-cli";
import { opencodeAdapter } from "@checkrail-ai/adapters-opencode";
import { vscodeAdapter } from "@checkrail-ai/adapters-vscode";
import {
  nativePaths,
  parseJsonc,
  resolveHome,
  type NativePathsContent,
  type ClientTargetAdapter,
  type TargetOs,
} from "@checkrail-ai/adapters-shared";
import type { ClientTarget } from "@checkrail-ai/manifest-schema";
import { CLIENT_TARGET_IDS } from "@checkrail-ai/manifest-schema/client-targets";
import {
  buildConfigSource,
  flattenClientTargetInventory,
} from "./sources.js";
import {
  catalogMcpIds,
  catalogSkillPackRefs,
  detectDrift,
  mcpInventoryEntry,
  skillPackInventoryEntries,
  type DriftContext,
} from "./drift.js";
import type {
  DeviceInventorySnapshot,
  InstalledSkillPackState,
  ManifestState,
  ClientTargetInventory,
  SkillPacksState,
  SyncedBundle,
} from "./types.js";

async function readJson(path: string): Promise<unknown | undefined> {
  try {
    const raw = await readFile(path, "utf8");
    return parseJsonc(raw);
  } catch {
    return undefined;
  }
}

async function readTomlConfig(path: string): Promise<unknown | undefined> {
  try {
    const raw = await readFile(path, "utf8");
    return getStaticTOMLValue(parseTOML(raw));
  } catch {
    return undefined;
  }
}

const MAX_SKILL_PACK_DEPTH = 16;
const MAX_SKILL_PACK_FILES = 500;
const MAX_SKILL_PACK_TOTAL_BYTES = 20 * 1024 * 1024;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fsConstants.O_NONBLOCK ?? 0;

async function listSkillSlugs(skillsRoot: string): Promise<string[]> {
  try {
    const rootInfo = await lstat(skillsRoot);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return [];
    const names = await readdir(skillsRoot);
    const slugs: string[] = [];
    for (const name of names) {
      try {
        const dirInfo = await lstat(join(skillsRoot, name));
        if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) continue;
        const skillMd = join(skillsRoot, name, "SKILL.md");
        const info = await lstat(skillMd);
        if (!info.isSymbolicLink() && info.isFile()) slugs.push(name);
      } catch {
        /* skip */
      }
    }
    return slugs;
  } catch {
    return [];
  }
}

async function hashSkillPackDir(skillsRoot: string, slug: string): Promise<string> {
  const root = join(skillsRoot, slug);
  const files: string[] = [];
  let estimatedBytes = 0;

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_SKILL_PACK_DEPTH || files.length >= MAX_SKILL_PACK_FILES) return;
    let entries: string[];
    try {
      entries = (await readdir(dir)).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (files.length >= MAX_SKILL_PACK_FILES) break;
      const full = join(dir, name);
      let info;
      try {
        info = await lstat(full);
      } catch {
        continue;
      }
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        await walk(full, depth + 1);
      } else if (info.isFile()) {
        if (estimatedBytes + info.size > MAX_SKILL_PACK_TOTAL_BYTES) continue;
        estimatedBytes += info.size;
        files.push(full);
      }
    }
  }

  try {
    const rootInfo = await lstat(root);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      return createHash("sha256").update(slug).digest("hex").slice(0, 16);
    }
    await walk(root, 0);
  } catch {
    return createHash("sha256").update(slug).digest("hex").slice(0, 16);
  }

  files.sort();
  const hash = createHash("sha256");
  let bytesRead = 0;
  for (const file of files) {
    let fh;
    try {
      fh = await open(file, fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      const st = await fh.stat();
      if (!st.isFile()) continue;
      const remaining = MAX_SKILL_PACK_TOTAL_BYTES - bytesRead;
      if (st.size > remaining) continue;
      const content = await fh.readFile();
      if (bytesRead + content.byteLength > MAX_SKILL_PACK_TOTAL_BYTES) continue;
      bytesRead += content.byteLength;
      hash.update(file.slice(root.length + 1));
      hash.update(content);
    } catch {
      /* skip unreadable, vanished, or symlink-swapped entries */
    } finally {
      await fh?.close();
    }
  }
  return hash.digest("hex").slice(0, 16);
}

async function loadNativeContent(
  clientTarget: ClientTarget,
  os: TargetOs,
  home: string,
): Promise<NativePathsContent> {
  const defaultHome = resolveHome(os).replace(/\\/g, "/");
  const atHome = (path: string) => {
    const normalized = path.replace(/\\/g, "/");
    return normalized === defaultHome || normalized.startsWith(`${defaultHome}/`)
      ? join(home, normalized.slice(defaultHome.length))
      : path;
  };
  const resolved = nativePaths(clientTarget, os);
  const paths = {
    ...resolved,
    home,
    mcpConfigFile: atHome(resolved.mcpConfigFile),
    skillsRoot: atHome(resolved.skillsRoot),
  };
  const mcpConfig =
    clientTarget === "codex"
      ? await readTomlConfig(paths.mcpConfigFile)
      : await readJson(paths.mcpConfigFile);
  const installedSkillSlugs = await listSkillSlugs(paths.skillsRoot);
  const content: NativePathsContent = {
    ...paths,
    mcpConfig,
    installedSkillSlugs,
  };

  return content;
}

function adapterFor(clientTarget: ClientTarget): ClientTargetAdapter {
  switch (clientTarget) {
    case "cursor":
      return cursorAdapter;
    case "claude-code":
      return claudeCodeAdapter;
    case "gemini-cli":
      return geminiCliAdapter;
    case "antigravity":
      return antigravityAdapter;
    case "vscode":
      return vscodeAdapter;
    case "copilot-cli":
      return copilotCliAdapter;
    case "codex":
      return codexAdapter;
    case "opencode":
      return opencodeAdapter;
    default:
      throw new Error(`Client Target adapter not implemented: ${clientTarget}`);
  }
}

async function scanClientTarget(
  clientTarget: ClientTarget,
  os: TargetOs,
  home: string,
  ctx: {
    orgSlug: string;
    proxyMode: "cloud_gateway" | "local_proxy";
    localProxyPort?: number;
    gatewayBaseUrl?: string;
    mcpLoopbackPort?: number;
    deviceId?: string;
    keychainKeys: Set<string>;
    syncBundles: SyncedBundle[];
    skillPacksState: SkillPacksState;
  },
): Promise<ClientTargetInventory | undefined> {
  const content = await loadNativeContent(clientTarget, os, home);
  if (!content.mcpConfig && (content.installedSkillSlugs?.length ?? 0) === 0) {
    return undefined;
  }

  const adapter = adapterFor(clientTarget);
  const fragments = adapter.parseMcpServers(content);
  const catalogIds = catalogMcpIds(ctx.syncBundles);
  const catalogEnvById = new Map<string, Record<string, string>>();
  for (const bundle of ctx.syncBundles) {
    for (const server of bundle.manifest.spec?.mcpServers ?? []) {
      if (server.env) catalogEnvById.set(server.id, server.env);
    }
  }

  const mcpServers = fragments.map((fragment) =>
    mcpInventoryEntry(
      fragment,
      { ...ctx, clientTarget },
      ctx.keychainKeys,
      catalogEnvById.get(fragment.id),
    ),
  );

  const installedPacks: InstalledSkillPackState[] = [];
  for (const slug of content.installedSkillSlugs ?? []) {
    const statePack = ctx.skillPacksState.packs.find((p) => p.slug === slug);
    const contentHash =
      statePack?.contentHash ??
      (await hashSkillPackDir(content.skillsRoot, slug));
    installedPacks.push({
      slug,
      skillPackId: statePack?.skillPackId,
      version: statePack?.version,
      contentHash,
    });
  }

  const catalogRefs = catalogSkillPackRefs(ctx.syncBundles);
  const skillPacks = skillPackInventoryEntries(installedPacks, catalogRefs);

  if (mcpServers.length === 0 && skillPacks.length === 0) return undefined;
  void catalogIds;
  return {
    sources: [
      buildConfigSource({
        clientTarget,
        clientDetected: true,
        supportStatus: "supported",
        policyStatus: "unknown",
        mcpServers,
        skillPacks,
      }),
    ],
  };
}

export interface ScanOptions {
  deviceId: string;
  agentVersion: string;
  orgSlug: string;
  os: TargetOs;
  home: string;
  manifestState: ManifestState;
  /** Latest catalog bundles; defaults to persisted manifestState bundles. */
  syncBundles?: SyncedBundle[];
  skillPacksState: SkillPacksState;
  keychainKeys: Iterable<string>;
  localProxyPort?: number;
  /** Loopback MCP RS port when applied in loopback mode (ADR-0011). */
  mcpLoopbackPort?: number;
  /** Must match apply's gateway base (e.g. https://gateway…/{orgSlug}). */
  gatewayBaseUrl?: string;
  capturedAt?: string;
}

/** Scan native configs on disk and produce a validated inventory snapshot. */
export async function scanDeviceInventory(options: ScanOptions): Promise<DeviceInventorySnapshot> {
  const syncBundles = options.syncBundles ?? options.manifestState.bundles;
  const keychainKeys = new Set(options.keychainKeys);
  const ctxBase = {
    orgSlug: options.orgSlug,
    proxyMode: options.manifestState.proxyMode,
    localProxyPort: options.localProxyPort,
    mcpLoopbackPort: options.mcpLoopbackPort,
    deviceId: options.deviceId,
    gatewayBaseUrl: options.gatewayBaseUrl,
    keychainKeys,
    syncBundles,
    skillPacksState: options.skillPacksState,
  };

  const clientTargets: Partial<Record<ClientTarget, ClientTargetInventory>> = {};
  for (const clientTarget of CLIENT_TARGET_IDS) {
    const inventory = await scanClientTarget(clientTarget, options.os, options.home, ctxBase);
    clientTargets[clientTarget] =
      inventory ??
      ({
        sources: [
          buildConfigSource({
            clientTarget,
            clientDetected: false,
            supportStatus: "not_detected",
            mcpServers: [],
            skillPacks: [],
          }),
        ],
      } satisfies ClientTargetInventory);
  }

  const driftCtx: DriftContext = {
    orgSlug: options.orgSlug,
    proxyMode: options.manifestState.proxyMode,
    localProxyPort: options.localProxyPort,
    gatewayBaseUrl: options.gatewayBaseUrl,
    manifestState: options.manifestState,
    skillPacksState: options.skillPacksState,
    keychainKeys,
    clientTargets,
    syncBundles,
  };

  const drift = detectDrift(driftCtx);
  return {
    deviceId: options.deviceId,
    capturedAt: options.capturedAt ?? new Date().toISOString(),
    agentVersion: options.agentVersion,
    clientTargets,
    drift,
  };
}

export async function listKeychainKeyIds(orgSlug: string): Promise<string[]> {
  // ponytail: desktop agent knows keys from manifest env refs only; tests pass explicit keys.
  void orgSlug;
  return [];
}
