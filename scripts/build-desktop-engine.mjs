import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = resolve(root, "apps/desktop/src-tauri/resources/desktop-engine.mjs");

await mkdir(dirname(outfile), { recursive: true });
await build({
  entryPoints: [resolve(root, "packages/desktop-engine/src/main.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  sourcemap: false,
  legalComments: "external",
  // yaml's node export is CJS (`require("process")`); esbuild's ESM
  // __require shim throws. Prefer the browser ESM build instead.
  alias: {
    yaml: resolve(root, "node_modules/yaml/browser/index.js"),
  },
});

console.log(`Bundled desktop engine: ${outfile}`);
