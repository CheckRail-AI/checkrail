import type { ProxyMode, TargetOs } from "@checkrail-ai/adapters-shared";
import type { BundleManifest, ClientTarget } from "@checkrail-ai/manifest-schema";
import { executeWritePlan, restoreFromBackup } from "./execute.js";
import { missingKeychainKeys, resolveKeychainPlaceholders } from "./fragments.js";
import { nativePathsAtHome, readJson, readText } from "./native.js";
import {
  buildWritePlans,
  flattenWritePlans,
  rewritePlansForHome,
  type SkillPackInput,
} from "./plan.js";

export interface ApplyInput {
  orgSlug: string;
  os: TargetOs;
  home: string;
  proxyMode: ProxyMode;
  gatewayBaseUrl?: string;
  localProxyPort?: number;
  localProxyToken?: string;
  mergedManifest: BundleManifest;
  skillPacks?: SkillPackInput[];
  existingConfigs?: Record<string, unknown>;
  keychainSecrets?: Record<string, string>;
  backupDir: string;
}

export interface ApplyResult {
  ok: boolean;
  applied: string[];
  warnings: string[];
  missingKeychainKeys: string[];
  error?: string;
}

export type DesktopApplyInput = Omit<ApplyInput, "existingConfigs">;

export async function applyDesktop(input: DesktopApplyInput): Promise<ApplyResult> {
  const clientTargets = [
    "cursor",
    "claude-code",
    "gemini-cli",
    "antigravity",
    "vscode",
    "copilot-cli",
    "codex",
    "opencode",
  ] as const satisfies readonly ClientTarget[];
  const existingConfigs = Object.fromEntries(
    await Promise.all(
      clientTargets.map(async (clientTarget) => {
        const configPath = nativePathsAtHome(clientTarget, input.os, input.home).mcpConfigFile;
        if (clientTarget === "codex") {
          return [clientTarget, await readText(configPath)];
        }
        return [clientTarget, await readJson(configPath)];
      }),
    ),
  );
  return applySync({ ...input, existingConfigs });
}

export async function applySync(input: ApplyInput): Promise<ApplyResult> {
  const secrets = input.keychainSecrets ?? {};
  const missing = missingKeychainKeys(input.mergedManifest, secrets);
  if (missing.length > 0) {
    return { ok: false, applied: [], warnings: [], missingKeychainKeys: missing };
  }

  const { plans, warnings } = buildWritePlans({
    ...input,
    mergedManifest: resolveKeychainPlaceholders(input.mergedManifest, secrets),
    existingConfigs: input.existingConfigs as ApplyInput["existingConfigs"],
  });
  const plan = flattenWritePlans(rewritePlansForHome(plans, input.os, input.home));
  if (plan.files.length === 0) {
    return { ok: true, applied: [], warnings, missingKeychainKeys: [] };
  }

  try {
    const applied = await executeWritePlan(plan, input.backupDir);
    return { ok: true, applied, warnings, missingKeychainKeys: [] };
  } catch (error) {
    return {
      ok: false,
      applied: [],
      warnings,
      missingKeychainKeys: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export { restoreFromBackup };
