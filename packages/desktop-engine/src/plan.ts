import { isAbsolute, join, relative, resolve } from "node:path";
import { claudeCodeAdapter } from "@checkrail-ai/adapters-claude-code";
import { codexAdapter } from "@checkrail-ai/adapters-codex";
import { copilotCliAdapter } from "@checkrail-ai/adapters-copilot-cli";
import { cursorAdapter } from "@checkrail-ai/adapters-cursor";
import { antigravityAdapter } from "@checkrail-ai/adapters-antigravity";
import { geminiCliAdapter } from "@checkrail-ai/adapters-gemini-cli";
import { opencodeAdapter } from "@checkrail-ai/adapters-opencode";
import { vscodeAdapter } from "@checkrail-ai/adapters-vscode";
import {
  resolveHome,
  type ExtractedSkillPack,
  type McpServerFragment,
  type ProxyMode,
  type RenderContext,
  type TargetOs,
  type WritePlan,
} from "@checkrail-ai/adapters-shared";
import type { BundleManifest, ClientTarget } from "@checkrail-ai/manifest-schema";
import { manifestToFragments } from "./fragments.js";

const ADAPTERS = {
  cursor: cursorAdapter,
  "claude-code": claudeCodeAdapter,
  "gemini-cli": geminiCliAdapter,
  antigravity: antigravityAdapter,
  vscode: vscodeAdapter,
  "copilot-cli": copilotCliAdapter,
  codex: codexAdapter,
  opencode: opencodeAdapter,
} as const;

const SAFE_SKILL_PACK_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_STEM_RE =
  /^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9\u00b9\u00b2\u00b3])$/i;

function isWindowsReservedName(segment: string): boolean {
  const trimmed = segment.replace(/[. ]+$/, "");
  const stem = (trimmed.split(".")[0] ?? "").replace(/ +$/, "");
  return WINDOWS_RESERVED_STEM_RE.test(stem);
}

export function assertSafeSkillPackFiles(slug: string, files: Record<string, string>): void {
  if (
    !SAFE_SKILL_PACK_SLUG_RE.test(slug) ||
    slug.includes("..") ||
    slug.endsWith(".") ||
    isWindowsReservedName(slug)
  ) {
    throw new Error(`unsafe skill pack slug: ${JSON.stringify(slug)}`);
  }
  const virtualRoot = resolve("/virtual-skills-root");
  const packRoot = resolve(virtualRoot, slug);
  const slugRel = relative(virtualRoot, packRoot);
  if (!slugRel || slugRel === ".." || slugRel.startsWith("../") || slugRel.startsWith("..\\") || isAbsolute(slugRel)) {
    throw new Error(`unsafe skill pack slug: ${JSON.stringify(slug)}`);
  }
  for (const rel of Object.keys(files)) {
    if (!rel || rel.includes("\0") || /[\x00-\x1f\x7f]/.test(rel)) {
      throw new Error(`unsafe skill pack file path: ${JSON.stringify(rel)}`);
    }
    const normalized = rel.replace(/\\/g, "/");
    if (normalized.startsWith("/") || normalized.endsWith("/") || /^[A-Za-z]:/.test(normalized)) {
      throw new Error(`unsafe skill pack file path: ${JSON.stringify(rel)}`);
    }
    const segments = normalized.split("/");
    for (const seg of segments) {
      if (
        !seg ||
        seg === "." ||
        seg === ".." ||
        seg.includes(":") ||
        seg.endsWith(".") ||
        seg.endsWith(" ") ||
        isWindowsReservedName(seg)
      ) {
        throw new Error(`unsafe skill pack file path: ${JSON.stringify(rel)}`);
      }
    }
    const target = resolve(packRoot, ...segments);
    const targetRel = relative(packRoot, target);
    if (!targetRel || targetRel === ".." || targetRel.startsWith("../") || targetRel.startsWith("..\\") || isAbsolute(targetRel)) {
      throw new Error(`path escapes skill pack root (${rel})`);
    }
  }
}

function enrichFragment(
  fragment: McpServerFragment,
  clientTarget: ClientTarget,
  input: Pick<PlanInput, "proxyMode" | "localProxyToken">,
): McpServerFragment {
  // These client ids / local proxy bearer tokens never apply to direct (proxy: false) upstreams.
  if (fragment.proxy === false) return fragment;
  if (input.proxyMode === "local_proxy" && input.localProxyToken) {
    return {
      ...fragment,
      headers: {
        ...fragment.headers,
        Authorization: `Bearer ${input.localProxyToken}`,
      },
    };
  }
  switch (clientTarget) {
    case "cursor":
      return {
        ...fragment,
        nativeExtras: {
          ...fragment.nativeExtras,
          auth: { CLIENT_ID: "cursor", scopes: ["mcp"] },
        },
      };
    case "vscode":
      return {
        ...fragment,
        nativeExtras: {
          ...fragment.nativeExtras,
          oauth: { clientId: "vscode" },
        },
      };
    case "copilot-cli":
      return {
        ...fragment,
        nativeExtras: {
          ...fragment.nativeExtras,
          oauth: { clientId: "copilot-cli" },
        },
      };
    default:
      return fragment;
  }
}

export interface SkillPackInput {
  slug: string;
  skillPackId: string;
  version: number;
  contentHash: string;
  files: Record<string, string>;
  clientTargets?: ClientTarget[];
}

export interface PlanInput {
  orgSlug: string;
  os: TargetOs;
  home: string;
  proxyMode: ProxyMode;
  gatewayBaseUrl?: string;
  localProxyPort?: number;
  localProxyToken?: string;
  mergedManifest: BundleManifest;
  skillPacks?: SkillPackInput[];
  existingConfigs?: Partial<Record<ClientTarget, unknown>>;
}

export function buildWritePlans(input: PlanInput): { plans: WritePlan[]; warnings: string[] } {
  const ctxBase: Omit<RenderContext, "existingConfig"> = {
    proxyMode: input.proxyMode,
    orgSlug: input.orgSlug,
    gatewayBaseUrl: input.gatewayBaseUrl,
    localProxyPort: input.localProxyPort,
    targetOs: input.os,
  };
  const plans: WritePlan[] = [];
  const warnings: string[] = [];

  for (const clientTarget of Object.keys(ADAPTERS) as (keyof typeof ADAPTERS)[]) {
    const fragments = manifestToFragments(input.mergedManifest, clientTarget).map((fragment) =>
      enrichFragment(fragment, clientTarget, input),
    );
    const adapter = ADAPTERS[clientTarget];
    const hasExisting = input.existingConfigs?.[clientTarget] !== undefined;
    const clientTargetInScope = input.mergedManifest.spec.clientTargets.includes(clientTarget);

    if (fragments.length > 0 || clientTargetInScope || hasExisting) {
      plans.push(
        adapter.renderMcpServers(fragments, {
          ...ctxBase,
          clientTarget,
          existingConfig: input.existingConfigs?.[clientTarget],
        }),
      );
    }

    for (const ref of input.mergedManifest.spec.skillPackRefs ?? []) {
      const targets = ref.clientTargets ?? input.mergedManifest.spec.clientTargets;
      if (!targets.includes(clientTarget)) continue;
      const packInput = input.skillPacks?.find(
        (pack) => pack.skillPackId === ref.skillPackId || pack.slug === ref.skillPackId,
      );
      if (!packInput) {
        warnings.push(`skillPack "${ref.skillPackId}" v${ref.version} not downloaded`);
        continue;
      }
      assertSafeSkillPackFiles(packInput.slug, packInput.files);
      const pack: ExtractedSkillPack = {
        slug: packInput.slug,
        skillPackId: packInput.skillPackId,
        version: packInput.version,
        files: packInput.files,
      };
      const packPlan = adapter.materializeSkillPack(pack, {
        ...ctxBase,
        clientTarget,
        existingConfig: undefined,
      });
      plans.push(packPlan);
    }
  }

  return { plans, warnings };
}

function rewriteHomeInPath(path: string, fromHome: string, toHome: string): string {
  const normalizedHome = fromHome.replace(/\\/g, "/");
  const normalizedPath = path.replace(/\\/g, "/");
  if (normalizedPath === normalizedHome || normalizedPath.startsWith(`${normalizedHome}/`)) {
    return join(toHome, normalizedPath.slice(normalizedHome.length));
  }
  return path;
}

export function rewritePlansForHome(plans: WritePlan[], os: TargetOs, home: string): WritePlan[] {
  const defaultHome = resolveHome(os);
  if (defaultHome === home) return plans;
  return plans.map((plan) => ({
    files: plan.files.map((file) => ({
      ...file,
      path: rewriteHomeInPath(file.path, defaultHome, home),
    })),
  }));
}

export function flattenWritePlans(plans: WritePlan[]): WritePlan {
  const seen = new Set<string>();
  const files = [];
  for (const plan of plans) {
    for (const file of plan.files) {
      const key = file.path.replace(/\\/g, "/");
      if (seen.has(key)) continue;
      seen.add(key);
      files.push(file);
    }
  }
  return { files };
}
