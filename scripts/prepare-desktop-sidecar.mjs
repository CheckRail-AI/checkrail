import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const NODE_VERSION = "24.22.1"; // Oct 2026 security release (CVE-2026-111497 et al.)
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const binariesDir = join(root, "apps/desktop/src-tauri/binaries");
const noticesDir = join(root, "apps/desktop/src-tauri/resources/third-party/node");

const targets = {
  "darwin-arm64": {
    archive: `node-v${NODE_VERSION}-darwin-arm64.tar.gz`,
    sha256: "89c682593d76cd44233fa53b1563264e7de9cbb189cad169135c5b4fadfbc0a7",
    folder: `node-v${NODE_VERSION}-darwin-arm64`,
    member: `node-v${NODE_VERSION}-darwin-arm64/bin/node`,
    triple: "aarch64-apple-darwin",
    runtimePath: "bin/node",
  },
  "darwin-x64": {
    archive: `node-v${NODE_VERSION}-darwin-x64.tar.gz`,
    sha256: "d132557e7ee2b85af08b0c8c34338e65c6430f2238d01f727728ef42dc83b035",
    folder: `node-v${NODE_VERSION}-darwin-x64`,
    member: `node-v${NODE_VERSION}-darwin-x64/bin/node`,
    triple: "x86_64-apple-darwin",
    runtimePath: "bin/node",
  },
  "win32-x64": {
    archive: `node-v${NODE_VERSION}-win-x64.zip`,
    sha256: "d2046d28c2c3dcd211ac5145c0bf30e2047ef9dfb306693c8c6e2eccd8b95fa5",
    folder: `node-v${NODE_VERSION}-win-x64`,
    member: `node-v${NODE_VERSION}-win-x64/node.exe`,
    triple: "x86_64-pc-windows-msvc",
    runtimePath: "node.exe",
  },
};

const targetKey = `${process.platform}-${process.arch}`;
const target = targets[targetKey];
if (!target) {
  throw new Error(`Unsupported desktop sidecar host target: ${targetKey}`);
}

async function download(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

function run(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: "inherit", ...options });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${command} exited with status ${String(code)}`));
    });
  });
}

const baseUrl = `https://nodejs.org/dist/v${NODE_VERSION}`;
const work = await mkdtemp(join(tmpdir(), "mcp-node-"));
try {
  const archive = await download(`${baseUrl}/${target.archive}`);
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== target.sha256) {
    throw new Error(`Node archive checksum mismatch: expected ${target.sha256}, got ${actual}`);
  }

  const archivePath = join(work, target.archive);
  await writeFile(archivePath, archive);
  await run("tar", [
    "-xf",
    archivePath,
    "-C",
    work,
    target.member,
    `${target.folder}/LICENSE`,
  ]);

  await mkdir(binariesDir, { recursive: true });
  const suffix = process.platform === "win32" ? ".exe" : "";
  const destination = join(binariesDir, `mcp-node-${target.triple}${suffix}`);
  await copyFile(join(work, target.folder, target.runtimePath), destination);
  if (process.platform !== "win32") await chmod(destination, 0o755);

  await mkdir(noticesDir, { recursive: true });
  await writeFile(join(noticesDir, "LICENSE"), await readFile(join(work, target.folder, "LICENSE")));
  await writeFile(
    join(noticesDir, "NOTICE"),
    [
      `Node.js v${NODE_VERSION}`,
      `Source: ${baseUrl}/`,
      `Archive: ${basename(target.archive)}`,
      `SHA256: ${actual}`,
      "The bundled runtime is distributed under the included Node.js license.",
      "",
    ].join("\n"),
  );
  console.log(`Prepared ${destination}`);
} finally {
  await rm(work, { recursive: true, force: true });
}

// Bundle CheckRail's own AGPL-3.0 LICENSE alongside third-party notices.
const thirdPartyDir = join(root, "apps/desktop/src-tauri/resources/third-party");
await mkdir(thirdPartyDir, { recursive: true });
await copyFile(join(root, "LICENSE"), join(thirdPartyDir, "CHECKRAIL-LICENSE"));

// Licenses of the npm packages bundled into the UI and the engine, and of the linked crates.
await run(process.execPath, [
  join(root, "scripts/third-party-notices.mjs"),
  "--workspace", "apps/desktop",
  "--workspace", "packages/desktop-engine",
  "--cargo", "apps/desktop/src-tauri",
  "--out", join(thirdPartyDir, "THIRD_PARTY_NOTICES.txt"),
], { cwd: root });
