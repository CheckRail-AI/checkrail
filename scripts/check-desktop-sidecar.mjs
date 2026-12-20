import { access } from "node:fs/promises";
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const triples = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "win32-x64": "x86_64-pc-windows-msvc",
};
const triple = triples[`${process.platform}-${process.arch}`];
if (!triple) throw new Error(`Unsupported packaged desktop target: ${process.platform}-${process.arch}`);

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const binary = join(
  root,
  "apps/desktop/src-tauri/binaries",
  `mcp-node-${triple}${suffix}`,
);
const engine = join(root, "apps/desktop/src-tauri/resources/desktop-engine.mjs");

for (const required of [
  binary,
  engine,
  join(root, "apps/desktop/src-tauri/resources/third-party/CHECKRAIL-LICENSE"),
  join(root, "apps/desktop/src-tauri/resources/third-party/node/LICENSE"),
  join(root, "apps/desktop/src-tauri/resources/third-party/node/NOTICE"),
  join(root, "apps/desktop/src-tauri/resources/third-party/THIRD_PARTY_NOTICES.txt"),
]) {
  try {
    await access(required);
  } catch {
    throw new Error(
      `Desktop sidecar input is missing: ${required}\nRun "npm run desktop:prepare-sidecar" before a packaged Tauri build.`,
    );
  }
}

// Catch ESM/CJS bundle breakage before packaging (yaml require("process"), etc).
await new Promise((resolveCheck, reject) => {
  const child = spawn(binary, [engine], { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  const timer = setTimeout(() => {
    child.kill();
    reject(new Error("desktop-engine health check timed out"));
  }, 10_000);
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    if (stdout.includes("\n")) child.kill();
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.on("error", (error) => {
    clearTimeout(timer);
    reject(error);
  });
  child.on("close", (code) => {
    clearTimeout(timer);
    if (!stdout.includes('"ok":true') && !stdout.includes('"ok": true')) {
      reject(
        new Error(
          `desktop-engine failed health check (exit ${code}): ${stderr || stdout || "(no output)"}`,
        ),
      );
      return;
    }
    resolveCheck();
  });
  child.stdin.write(JSON.stringify({ id: "1", command: "health", params: {} }) + "\n");
  child.stdin.end();
});
