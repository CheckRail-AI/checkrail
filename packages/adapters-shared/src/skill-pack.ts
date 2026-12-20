import { isAbsolute, join, relative, resolve } from "node:path";
import type {
  ExtractedSkillPack,
  InstalledSkillPack,
  NativePathsContent,
  RenderContext,
  WritePlan,
} from "./types.js";

const SAFE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DRIVE_PREFIX_RE = /^[A-Za-z]:/;

function isContainedPath(root: string, target: string): boolean {
  const rel = relative(root, target);
  return (
    Boolean(rel) &&
    rel !== ".." &&
    !rel.startsWith("../") &&
    !rel.startsWith("..\\") &&
    !isAbsolute(rel)
  );
}

function validateSkillPackSlug(slug: string, skillsRoot: string): string {
  if (
    typeof slug !== "string" ||
    !SAFE_SLUG_RE.test(slug) ||
    slug.includes("..") ||
    slug.endsWith(".")
  ) {
    throw new Error(`Unsafe skill pack slug: ${JSON.stringify(slug)}`);
  }
  const destRoot = join(skillsRoot, slug);
  if (!isContainedPath(resolve(skillsRoot), resolve(destRoot))) {
    throw new Error(`Unsafe skill pack slug: ${JSON.stringify(slug)}`);
  }
  return destRoot;
}

function validateRelativeSkillPackPath(rel: string, resolvedDestRoot: string): string[] {
  if (typeof rel !== "string" || !rel || CONTROL_CHAR_RE.test(rel)) {
    throw new Error(`Unsafe skill pack file path: ${JSON.stringify(rel)}`);
  }
  const normalized = rel.replace(/\\/g, "/");
  if (
    normalized.startsWith("/") ||
    normalized.endsWith("/") ||
    DRIVE_PREFIX_RE.test(normalized) ||
    isAbsolute(rel)
  ) {
    throw new Error(`Unsafe skill pack file path: ${JSON.stringify(rel)}`);
  }
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.includes(":")) {
      throw new Error(`Unsafe skill pack file path: ${JSON.stringify(rel)}`);
    }
  }
  const resolvedTarget = resolve(resolvedDestRoot, ...segments);
  if (!isContainedPath(resolvedDestRoot, resolvedTarget)) {
    throw new Error(`Skill pack file path escapes destination root: ${JSON.stringify(rel)}`);
  }
  return segments;
}

export function listInstalledSkillPacks(paths: NativePathsContent): InstalledSkillPack[] {
  const slugs = paths.installedSkillSlugs ?? [];
  return slugs.map((slug) => ({
    slug,
    path: join(paths.skillsRoot, slug),
  }));
}

export function materializeSkillPackWritePlan(
  paths: NativePathsContent,
  pack: ExtractedSkillPack,
  _ctx: RenderContext,
): WritePlan {
  const destRoot = validateSkillPackSlug(pack.slug, paths.skillsRoot);
  const resolvedDestRoot = resolve(destRoot);
  const files = Object.entries(pack.files).map(([rel, content]) => {
    const segments = validateRelativeSkillPackPath(rel, resolvedDestRoot);
    return {
      path: join(destRoot, ...segments),
      content,
      strategy: "replace" as const,
      backup: false,
    };
  });
  return { files };
}
