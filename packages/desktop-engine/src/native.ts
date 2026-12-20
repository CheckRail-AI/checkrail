import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  nativePaths,
  parseJsonc,
  resolveHome,
  type NativePaths,
  type TargetOs,
} from "@checkrail-ai/adapters-shared";
import type { ClientTarget } from "@checkrail-ai/manifest-schema";

export function nativePathsAtHome(
  clientTarget: ClientTarget,
  os: TargetOs,
  home: string,
): NativePaths {
  const paths = nativePaths(clientTarget, os);
  const defaultHome = resolveHome(os).replace(/\\/g, "/");
  const rewrite = (path: string) => {
    const normalized = path.replace(/\\/g, "/");
    return normalized === defaultHome || normalized.startsWith(`${defaultHome}/`)
      ? join(home, normalized.slice(defaultHome.length))
      : path;
  };
  return {
    ...paths,
    home,
    mcpConfigFile: rewrite(paths.mcpConfigFile),
    skillsRoot: rewrite(paths.skillsRoot),
  };
}

export async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

export async function readJson(path: string): Promise<unknown | undefined> {
  try {
    return parseJsonc(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}
