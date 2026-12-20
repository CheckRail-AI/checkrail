import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, parse, relative, resolve } from "node:path";
import { parseJsonc, stableStringify, type WritePlan, type WritePlanEntry } from "@checkrail-ai/adapters-shared";

const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_DIR_MODE = 0o700;
let tmpCounter = 0;

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function commonAncestorDir(a: string, b: string): string {
  const parsedA = parse(a);
  const parsedB = parse(b);
  if (parsedA.root.toLowerCase() !== parsedB.root.toLowerCase()) {
    return parsedA.root;
  }
  const partsA = a.slice(parsedA.root.length).split(/[\\/]+/).filter(Boolean);
  const partsB = b.slice(parsedB.root.length).split(/[\\/]+/).filter(Boolean);
  const common: string[] = [];
  const limit = Math.min(partsA.length, partsB.length);
  for (let i = 0; i < limit; i += 1) {
    if (partsA[i] !== partsB[i]) break;
    common.push(partsA[i]!);
  }
  return common.length > 0 ? join(parsedA.root, ...common) : parsedA.root;
}

async function assertNotSymlinkFile(filePath: string): Promise<boolean> {
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink()) {
      throw new Error(`refusing to access symlink: ${filePath}`);
    }
    return true;
  } catch (err) {
    if (isEnoent(err)) return false;
    throw err;
  }
}

type ParentSymlinkPolicy = "none" | "above-skills" | "dotfile-roots";

async function ensureSafeParentDirs(
  targetPath: string,
  backupDir: string,
  symlinkPolicy: ParentSymlinkPolicy,
  createMissing = true,
): Promise<void> {
  const resolvedTargetDir = dirname(resolve(targetPath));
  const resolvedBackup = resolve(backupDir);
  let walkStart = commonAncestorDir(resolvedTargetDir, resolvedBackup);
  const { root } = parse(resolvedTargetDir);

  // On macOS, /var, /tmp, and /etc are OS-managed root symlinks into /private/*.
  const isMacOsRootPrefix = (dir: string) =>
    process.platform === "darwin" && (dir === "/var" || dir === "/tmp" || dir === "/etc");
  if (process.platform === "darwin" && walkStart === root) {
    for (const prefix of ["/var", "/tmp", "/etc"]) {
      if (resolvedTargetDir === prefix || resolvedTargetDir.startsWith(`${prefix}/`)) {
        walkStart = prefix;
        break;
      }
    }
  }

  const rel = relative(walkStart, resolvedTargetDir);
  const segments = rel ? rel.split(/[\\/]+/).filter(Boolean) : [];
  // For stow-style dotfile setups (e.g. ~/.cursor -> ~/dotfiles/cursor):
  // - "dotfile-roots" (client configs with backup: true): tolerate symlinked parent dirs.
  // - "above-skills" (SkillPack writes): tolerate symlinks only above `skills/`, never at
  //   or beneath `skills/`, and never for non-skills writes.
  // - "none" (backupDir writes): never tolerate symlinks anywhere, even if a segment is named `skills`.
  const skillsIdx = symlinkPolicy === "above-skills" ? segments.indexOf("skills") : -1;
  let current = walkStart;

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    current = join(current, segment);
    const tolerateSymlinkHere =
      symlinkPolicy === "dotfile-roots" ||
      (symlinkPolicy === "above-skills" && skillsIdx > 0 && i < skillsIdx);

    try {
      const st = await lstat(current);
      if (st.isSymbolicLink()) {
        if (!tolerateSymlinkHere) {
          throw new Error(`refusing to traverse symlink directory: ${current}`);
        }
        const targetStat = await stat(current);
        if (!targetStat.isDirectory()) {
          throw new Error(`expected directory at path: ${current}`);
        }
      } else if (!st.isDirectory()) {
        throw new Error(`expected directory at path: ${current}`);
      }
    } catch (err) {
      if (!isEnoent(err)) throw err;
      if (!createMissing) return;
      try {
        await mkdir(current);
      } catch (mkErr) {
        if ((mkErr as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw mkErr;
        const st = await lstat(current);
        if (st.isSymbolicLink() && !tolerateSymlinkHere) {
          throw new Error(`refusing to traverse symlink directory: ${current}`);
        }
        const resolvedStat = st.isSymbolicLink() ? await stat(current) : st;
        if (!resolvedStat.isDirectory()) {
          throw new Error(`expected directory at path: ${current}`);
        }
      }
    }
  }

  if (
    resolvedTargetDir !== root &&
    resolvedTargetDir === walkStart &&
    !isMacOsRootPrefix(resolvedTargetDir) &&
    symlinkPolicy !== "dotfile-roots"
  ) {
    try {
      const st = await lstat(resolvedTargetDir);
      if (st.isSymbolicLink()) {
        throw new Error(`refusing to traverse symlink directory: ${resolvedTargetDir}`);
      }
    } catch (err) {
      if (createMissing || !isEnoent(err)) throw err;
      return;
    }
  }
}

async function readFileNoFollow(filePath: string): Promise<string> {
  const st = await lstat(filePath);
  if (st.isSymbolicLink()) {
    throw new Error(`refusing to read through symlink: ${filePath}`);
  }
  const handle = await open(filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
  try {
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

async function writeFileNoFollow(filePath: string, content: string): Promise<void> {
  await assertNotSymlinkFile(filePath);
  const tmpPath = join(
    dirname(filePath),
    `.${basename(filePath)}.tmp.${process.pid}.${tmpCounter++}.${randomBytes(8).toString("hex")}`,
  );
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    O_NOFOLLOW;
  const handle = await open(tmpPath, flags, PRIVATE_FILE_MODE);
  try {
    try {
      if (process.platform !== "win32") {
        await handle.chmod(PRIVATE_FILE_MODE);
      }
      await handle.writeFile(content, "utf8");
    } finally {
      await handle.close();
    }
    await assertNotSymlinkFile(filePath);
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export function backupPathFor(backupDir: string, filePath: string): string {
  const relativePath = filePath
    .replace(/\\/g, "/")
    .replace(/^([A-Za-z]):\/?/, "$1/")
    .replace(/^\/+/, "");
  const segments = relativePath.split("/").filter(Boolean);
  if (segments.some((seg) => seg === "." || seg === "..")) {
    throw new Error(`unsafe backup path: ${filePath}`);
  }
  return join(backupDir, ...segments);
}

async function backupFile(entry: WritePlanEntry, backupDir: string): Promise<void> {
  let existing: string;
  try {
    existing = await readFileNoFollow(entry.path);
  } catch (err) {
    if (isEnoent(err)) return; // No existing file — nothing to back up.
    throw err;
  }
  const destination = backupPathFor(backupDir, entry.path);
  await ensureSafeParentDirs(destination, backupDir, "none");
  await writeFileNoFollow(destination, existing);
}

async function writeEntry(
  entry: WritePlanEntry,
  backupDir: string,
  onAfterWrite: (filePath: string, existed: boolean, symlinkPolicy: ParentSymlinkPolicy) => void,
): Promise<void> {
  const symlinkPolicy: ParentSymlinkPolicy =
    entry.backup === true ? "dotfile-roots" : "above-skills";
  await ensureSafeParentDirs(entry.path, backupDir, symlinkPolicy);
  const existed = await assertNotSymlinkFile(entry.path);
  if (entry.backup) await backupFile(entry, backupDir);

  let nextContent: string;
  if (entry.strategy === "json-merge") {
    let merged: Record<string, unknown>;
    try {
      const existingRaw = await readFileNoFollow(entry.path);
      const existing = parseJsonc(existingRaw) as Record<string, unknown>;
      const incoming = JSON.parse(entry.content) as Record<string, unknown>;
      merged = { ...existing, ...incoming };
    } catch (err) {
      if (err instanceof Error && err.message.includes("symlink")) throw err;
      if ((err as NodeJS.ErrnoException | null)?.code === "ELOOP") throw err;
      merged = JSON.parse(entry.content) as Record<string, unknown>;
    }
    nextContent = stableStringify(merged);
  } else {
    nextContent = entry.content;
  }

  await writeFileNoFollow(entry.path, nextContent);
  onAfterWrite(entry.path, existed, symlinkPolicy);
}

export async function executeWritePlan(plan: WritePlan, backupDir: string): Promise<string[]> {
  const touched: string[] = [];
  const touchedSet = new Set<string>();
  const newlyCreated = new Set<string>();
  const newlyCreatedPolicies = new Map<string, ParentSymlinkPolicy>();
  const written: string[] = [];

  await assertNotSymlinkFile(backupDir);
  await mkdir(backupDir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const backupStat = await lstat(backupDir);
  if (backupStat.isSymbolicLink()) {
    throw new Error(`refusing to use symlink backup directory: ${backupDir}`);
  }
  if (!backupStat.isDirectory()) {
    throw new Error(`expected directory at backup path: ${backupDir}`);
  }
  if (process.platform !== "win32") {
    await chmod(backupDir, PRIVATE_DIR_MODE);
  }
  try {
    for (const entry of plan.files) {
      await writeEntry(entry, backupDir, (filePath, existed, symlinkPolicy) => {
        if (!touchedSet.has(filePath)) {
          touchedSet.add(filePath);
          touched.push(filePath);
          if (!existed) {
            newlyCreated.add(filePath);
            newlyCreatedPolicies.set(filePath, symlinkPolicy);
          }
        }
      });
      written.push(entry.path);
    }
    return written;
  } catch (error) {
    try {
      await restoreFromBackup(backupDir, touched, newlyCreated, newlyCreatedPolicies);
    } catch (rollbackError) {
      const rootMsg = error instanceof Error ? error.message : String(error);
      const rbMsg = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
      throw new AggregateError(
        [error, rollbackError],
        `${rootMsg} (rollback also failed: ${rbMsg})`,
      );
    }
    throw error;
  }
}

export async function restoreFromBackup(
  backupDir: string,
  files: string[],
  newlyCreated?: ReadonlySet<string>,
  newlyCreatedPolicies?: ReadonlyMap<string, ParentSymlinkPolicy>,
): Promise<void> {
  let firstError: unknown;
  for (const file of [...files].reverse()) {
    try {
      const backupPath = backupPathFor(backupDir, file);
      let content: string;
      try {
        content = await readFileNoFollow(backupPath);
      } catch (err) {
        if (isEnoent(err)) {
          if (newlyCreated?.has(file)) {
            const policy = newlyCreatedPolicies?.get(file) ?? "above-skills";
            await ensureSafeParentDirs(file, backupDir, policy, false);
            await assertNotSymlinkFile(file);
            try {
              await unlink(file);
            } catch (unlinkErr) {
              if (!isEnoent(unlinkErr)) throw unlinkErr;
            }
          }
          continue;
        }
        throw err;
      }
      await ensureSafeParentDirs(file, backupDir, "dotfile-roots");
      await writeFileNoFollow(file, content);
    } catch (err) {
      firstError ??= err;
    }
  }
  if (firstError !== undefined) {
    throw firstError;
  }
}
