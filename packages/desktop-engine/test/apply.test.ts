import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { applyDesktop, collectKeychainRefs } from "../src/index.js";
import { backupPathFor, executeWritePlan, restoreFromBackup } from "../src/execute.js";
import { missingKeychainKeys, resolveKeychainPlaceholders } from "../src/fragments.js";
import { assertSafeSkillPackFiles, buildWritePlans } from "../src/plan.js";

test("apply blocks before writing when a keychain secret is missing", async () => {
  const home = await mkdtemp(join(tmpdir(), "desktop-engine-secret-"));
  try {
    const result = await applyDesktop({
      orgSlug: "acme",
      os: "macos",
      home,
      proxyMode: "cloud_gateway",
      mergedManifest: {
        apiVersion: "checkrail/v1",
        kind: "Bundle",
        metadata: { name: "engineering" },
        spec: {
          clientTargets: ["cursor"],
          mcpServers: [
            {
              id: "github",
              transport: "stdio",
              command: "npx",
              env: { TOKEN: "${KEYCHAIN:github_pat}" },
            },
          ],
        },
      },
      backupDir: join(home, "backups"),
    });
    assert.equal(result.ok, false);
    assert.deepEqual(result.missingKeychainKeys, ["github_pat"]);
    assert.deepEqual(result.applied, []);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("collectKeychainRefs includes env and static header placeholders", () => {
  assert.deepEqual(
    collectKeychainRefs({
      apiVersion: "checkrail/v1",
      kind: "Bundle",
      metadata: { name: "engineering" },
      spec: {
        clientTargets: ["cursor"],
        mcpServers: [
          {
            id: "github",
            transport: "stdio",
            env: { TOKEN: "${KEYCHAIN:github_pat}" },
          },
          {
            id: "private",
            transport: "http",
            url: "https://example.com/mcp",
            auth: {
              type: "static_headers",
              headers: { Authorization: "${KEYCHAIN:private_token}" },
            },
          },
        ],
      },
    }),
    ["github_pat", "private_token"],
  );
});

test("executeWritePlan rejects symlink file targets and symlink ancestor directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "desktop-engine-symlink-"));
  const outside = await mkdtemp(join(tmpdir(), "desktop-engine-outside-"));
  try {
    const victimFile = join(outside, "victim.txt");
    await writeFile(victimFile, "original", "utf8");

    const backupDir = join(root, "backups");
    const skillsDir = join(root, ".cursor", "skills");
    await mkdir(skillsDir, { recursive: true });

    // 1) Direct file symlink
    const fileLink = join(skillsDir, "SKILL.md");
    await symlink(victimFile, fileLink);
    await assert.rejects(
      () =>
        executeWritePlan(
          { files: [{ path: fileLink, content: "overwritten", strategy: "replace", backup: false }] },
          backupDir,
        ),
      /symlink|ELOOP/,
    );
    assert.equal(await readFile(victimFile, "utf8"), "original");

    // 2) Dangling file symlink
    const danglingTarget = join(outside, "created-via-link.txt");
    const danglingLink = join(skillsDir, "dangling.md");
    await symlink(danglingTarget, danglingLink);
    await assert.rejects(
      () =>
        executeWritePlan(
          { files: [{ path: danglingLink, content: "pwned", strategy: "replace", backup: false }] },
          backupDir,
        ),
      /symlink|ELOOP/,
    );
    await assert.rejects(() => readFile(danglingTarget, "utf8"));

    // 3) Symlinked ancestor directory
    const dirLink = join(skillsDir, "demo-pack");
    await symlink(outside, dirLink);
    await assert.rejects(
      () =>
        executeWritePlan(
          {
            files: [
              {
                path: join(dirLink, "sub", "SKILL.md"),
                content: "escaped",
                strategy: "replace",
                backup: false,
              },
            ],
          },
          backupDir,
        ),
      /symlink/,
    );
    await assert.rejects(() => readFile(join(outside, "sub", "SKILL.md"), "utf8"));

    // 4) json-merge on symlink target
    const jsonLink = join(root, "mcp.json");
    await symlink(victimFile, jsonLink);
    await assert.rejects(
      () =>
        executeWritePlan(
          { files: [{ path: jsonLink, content: '{"a":1}', strategy: "json-merge", backup: true }] },
          backupDir,
        ),
      /symlink|ELOOP/,
    );
    assert.equal(await readFile(victimFile, "utf8"), "original");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("buildWritePlans rejects traversal skill pack slugs and unsafe file paths", () => {
  for (const badSlug of [
    "..",
    ".",
    "../escape",
    "a/b",
    "a\\b",
    ".hidden",
    "a..b",
    "",
    "CON",
    "NUL",
    "COM0",
    "lpt0",
    "COM1",
    "CONIN$",
    "conout$.txt",
    "COM\u00b9",
    "lpt\u00b3.md",
    "con .txt",
    "aux.v1",
    "trailing.",
  ]) {
    assert.throws(
      () => assertSafeSkillPackFiles(badSlug, { "SKILL.md": "# hi" }),
      /unsafe skill pack slug/,
      `expected slug ${JSON.stringify(badSlug)} to throw`,
    );
  }

  for (const badRel of [
    "../escape.md",
    "sub/../../escape.md",
    "/etc/passwd",
    "\\windows\\system32\\cmd.exe",
    "C:/evil.txt",
    "sub/./a.md",
    "a//b.md",
    "bad:ads.md",
    "nul\0byte.md",
    "CON.md",
    "sub/CONOUT$",
    "conin$.md",
    "COM0",
    "lpt\u00b2.txt",
    "con .txt",
    "LPT9. ",
    "sub/trailing.",
    "dir /x.md",
    "docs/readme ",
    "",
  ]) {
    assert.throws(
      () =>
        buildWritePlans({
          orgSlug: "acme",
          os: "macos",
          home: "/tmp/home",
          proxyMode: "cloud_gateway",
          gatewayBaseUrl: "https://gateway.example.com",
          mergedManifest: {
            apiVersion: "checkrail/v1",
            kind: "Bundle",
            metadata: { name: "b" },
            spec: {
              clientTargets: ["cursor"],
              skillPackRefs: [{ skillPackId: "demo-pack", version: 1 }],
            },
          },
          skillPacks: [
            {
              slug: "demo-pack",
              skillPackId: "demo-pack",
              version: 1,
              contentHash: "sha256:abc",
              files: { [badRel]: "evil" },
            },
          ],
        }),
      /unsafe skill pack file path|escapes skill pack root/,
      `expected rel ${JSON.stringify(badRel)} to throw`,
    );
  }

  for (const goodRel of ["COM10.md", "console.md", "lpt.md", "COMPANY/notes.md"]) {
    assert.doesNotThrow(() => assertSafeSkillPackFiles("demo-pack", { [goodRel]: "# ok" }));
  }
});

test("restoreFromBackup ignores missing backups but propagates symlink refusal errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "desktop-engine-restore-"));
  const outside = await mkdtemp(join(tmpdir(), "desktop-engine-restore-out-"));
  try {
    const backupDir = join(root, "backups");
    const missingTarget = join(root, "never-existed.json");
    // Missing backup (ENOENT) should succeed silently.
    await restoreFromBackup(backupDir, [missingTarget]);

    // Existing backup targeting a symlinked destination must throw and preserve outside file.
    const victim = join(outside, "victim.json");
    await writeFile(victim, "keep", "utf8");
    const target = join(root, "mcp.json");
    const backupFilePath = backupPathFor(backupDir, target);
    await mkdir(dirname(backupFilePath), { recursive: true });
    await writeFile(backupFilePath, '{"restored":true}', "utf8");
    await symlink(victim, target);

    await assert.rejects(() => restoreFromBackup(backupDir, [target]), /symlink|ELOOP/);
    assert.equal(await readFile(victim, "utf8"), "keep");

    // Symlinked backup file itself must be refused (readFileNoFollow).
    const secretFile = join(outside, "secret.txt");
    await writeFile(secretFile, "top-secret", "utf8");
    const target2 = join(root, "other.json");
    const symlinkedBackup = backupPathFor(backupDir, target2);
    await mkdir(dirname(symlinkedBackup), { recursive: true });
    await symlink(secretFile, symlinkedBackup);
    await assert.rejects(() => restoreFromBackup(backupDir, [target2]), /symlink|ELOOP/);
    await assert.rejects(() => readFile(target2, "utf8"));

    // Windows drive-letter paths map cleanly without a colon in relative backup segments.
    const winBackup = backupPathFor(backupDir, "C:\\Users\\alice\\.cursor\\mcp.json");
    assert.ok(!winBackup.slice(backupDir.length).includes(":"), winBackup);
    assert.ok(winBackup.endsWith(join("C", "Users", "alice", ".cursor", "mcp.json")), winBackup);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("local_proxy apply renders localProxyToken Authorization header end-to-end and skips proxy: false servers", async () => {
  const home = await mkdtemp(join(tmpdir(), "desktop-engine-local-auth-"));
  const proxyToken = "test-local-proxy-token-0123456789abcdef";
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${proxyToken}`) {
      res.writeHead(401, { "content-type": "text/plain" }).end("unauthorized");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }));
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const port = (server.address() as { port: number }).port;

  try {
    const applied = await applyDesktop({
      orgSlug: "acme",
      os: "macos",
      home,
      proxyMode: "local_proxy",
      localProxyPort: port,
      localProxyToken: proxyToken,
      mergedManifest: {
        apiVersion: "checkrail/v1",
        kind: "Bundle",
        metadata: { name: "engineering" },
        spec: {
          clientTargets: ["cursor", "codex"],
          mcpServers: [
            {
              id: "github",
              transport: "http",
              url: "https://upstream.example.com/mcp",
              auth: { type: "none" },
            },
            {
              id: "direct",
              transport: "http",
              url: "https://direct.example.com/mcp",
              proxy: false,
              auth: { type: "none" },
            },
          ],
        },
      },
      backupDir: join(home, "backups"),
    });
    assert.equal(applied.ok, true, applied.error);

    const cursorConfig = JSON.parse(await readFile(join(home, ".cursor", "mcp.json"), "utf8")) as {
      mcpServers: Record<string, { url: string; headers?: Record<string, string> }>;
    };
    assert.equal(cursorConfig.mcpServers.github?.url, `http://127.0.0.1:${port}/github`);
    assert.equal(cursorConfig.mcpServers.github?.headers?.Authorization, `Bearer ${proxyToken}`);
    // Direct (proxy: false) server must NOT receive the local proxy bearer token.
    assert.equal(cursorConfig.mcpServers.direct?.url, "https://direct.example.com/mcp");
    assert.equal(cursorConfig.mcpServers.direct?.headers, undefined);

    const codexConfig = await readFile(join(home, ".codex", "config.toml"), "utf8");
    assert.ok(codexConfig.includes(`Authorization = "Bearer ${proxyToken}"`), codexConfig);

    // End-to-end request using the rendered URL and headers succeeds; unauthorized gets 401.
    const authed = await fetch(cursorConfig.mcpServers.github!.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...cursorConfig.mcpServers.github!.headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(authed.status, 200);

    const unauthed = await fetch(cursorConfig.mcpServers.github!.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(unauthed.status, 401);

    if (process.platform !== "win32") {
      const configMode = (await stat(join(home, ".cursor", "mcp.json"))).mode & 0o777;
      assert.equal(configMode, 0o600, "rendered client config carrying token must be 0600");
      const backupDirMode = (await stat(join(home, "backups"))).mode & 0o777;
      assert.equal(backupDirMode, 0o700, "backup directory must be 0700");
    }
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await rm(home, { recursive: true, force: true });
  }
});

test("executeWritePlan tolerates stow-style symlinked dotfile roots while blocking symlinks inside skills or target files", async () => {
  const root = await mkdtemp(join(tmpdir(), "desktop-engine-stow-"));
  const dotfiles = await mkdtemp(join(tmpdir(), "desktop-engine-dotfiles-"));
  const outside = await mkdtemp(join(tmpdir(), "desktop-engine-stow-outside-"));
  try {
    const stowedCursor = join(dotfiles, "cursor");
    await mkdir(stowedCursor, { recursive: true });
    await symlink(stowedCursor, join(root, ".cursor"));

    const backupDir = join(root, "backups");
    const mcpPath = join(root, ".cursor", "mcp.json");
    await writeFile(mcpPath, '{"existing":true}', "utf8");

    // 1) Client config write (backup: true) succeeds through stow symlinked ~/.cursor.
    await executeWritePlan(
      { files: [{ path: mcpPath, content: '{"mcpServers":{}}', strategy: "replace", backup: true }] },
      backupDir,
    );
    assert.equal(await readFile(mcpPath, "utf8"), '{"mcpServers":{}}');
    if (process.platform !== "win32") {
      const backupFile = backupPathFor(backupDir, mcpPath);
      assert.equal((await stat(backupFile)).mode & 0o777, 0o600);
    }

    // 2) SkillPack write inside stowed ~/.cursor/skills/demo-pack succeeds when no symlink exists at/beneath skills/.
    const skillFile = join(root, ".cursor", "skills", "demo-pack", "SKILL.md");
    await executeWritePlan(
      { files: [{ path: skillFile, content: "# Safe skill", strategy: "replace", backup: false }] },
      backupDir,
    );
    assert.equal(await readFile(skillFile, "utf8"), "# Safe skill");

    // 3) Symlink inside skills/ is still strictly rejected.
    await symlink(outside, join(root, ".cursor", "skills", "evil-pack"));
    await assert.rejects(
      () =>
        executeWritePlan(
          {
            files: [
              {
                path: join(root, ".cursor", "skills", "evil-pack", "SKILL.md"),
                content: "escaped",
                strategy: "replace",
                backup: false,
              },
            ],
          },
          backupDir,
        ),
      /symlink/,
    );

    // 4) backupPathFor rejects traversal segments.
    assert.throws(() => backupPathFor(backupDir, "/tmp/../etc/passwd"), /unsafe backup path/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(dotfiles, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("TS keychain helpers filter reserved keychain names", () => {
  const manifest = {
    apiVersion: "checkrail/v1" as const,
    kind: "Bundle" as const,
    metadata: { name: "engineering" },
    spec: {
      clientTargets: ["cursor" as const],
      mcpServers: [
        {
          id: "github",
          transport: "stdio" as const,
          env: {
            LEAK: "${KEYCHAIN:refresh_token}",
            LEAK_UPPER: "${KEYCHAIN:REFRESH_TOKEN}",
            LEAK_INT: "${KEYCHAIN:checkrail_secret}",
            OK: "${KEYCHAIN:github_pat}",
          },
        },
      ],
    },
  };
  assert.deepEqual(collectKeychainRefs(manifest), ["github_pat"]);
  assert.deepEqual(missingKeychainKeys(manifest, {}), ["github_pat"]);
  const resolved = resolveKeychainPlaceholders(manifest, {
    refresh_token: "SUPER_SECRET",
    github_pat: "ghp_ok",
  });
  assert.equal(resolved.spec.mcpServers?.[0]?.env?.LEAK, "${KEYCHAIN:refresh_token}");
  assert.equal(resolved.spec.mcpServers?.[0]?.env?.OK, "ghp_ok");
});

test("executeWritePlan rejects symlink backupDir, unlinks newly created files on rollback, and restores existing backups", async () => {
  const root = await mkdtemp(join(tmpdir(), "desktop-engine-rollback-"));
  const outside = await mkdtemp(join(tmpdir(), "desktop-engine-rollback-out-"));
  try {
    // 1) Symlinked backupDir must be rejected before chmod/write.
    const symlinkBackup = join(root, "backup-link");
    await symlink(outside, symlinkBackup);
    await assert.rejects(
      () =>
        executeWritePlan(
          { files: [{ path: join(root, "a.json"), content: "{}", strategy: "replace", backup: true }] },
          symlinkBackup,
        ),
      /symlink/,
    );

    // 2) Rollback restores existing backed-up files AND unlinks newly created files.
    const backupDir = join(root, "backups");
    const existingFile = join(root, "existing.json");
    await writeFile(existingFile, '{"v":1}', "utf8");
    const newlyCreatedFile = join(root, "brand-new.json");
    const failingSymlink = join(root, "fail-link.json");
    const victim = join(outside, "victim.json");
    await writeFile(victim, "untouched", "utf8");
    await symlink(victim, failingSymlink);

    await assert.rejects(
      () =>
        executeWritePlan(
          {
            files: [
              { path: existingFile, content: '{"v":2}', strategy: "replace", backup: true },
              { path: newlyCreatedFile, content: '{"new":true}', strategy: "replace", backup: true },
              { path: failingSymlink, content: '{"boom":true}', strategy: "replace", backup: true },
            ],
          },
          backupDir,
        ),
      /symlink/,
    );

    assert.equal(await readFile(existingFile, "utf8"), '{"v":1}');
    await assert.rejects(() => readFile(newlyCreatedFile, "utf8"), { code: "ENOENT" });
    assert.equal(await readFile(victim, "utf8"), "untouched");

    // 3) Direct restoreFromBackup without newlyCreated leaves pre-existing non-backed-up files untouched.
    const unbacked = join(root, "pre-existing-skill.md");
    await writeFile(unbacked, "# keep me", "utf8");
    await restoreFromBackup(backupDir, [unbacked]);
    assert.equal(await readFile(unbacked, "utf8"), "# keep me");

    // 4) restoreFromBackup refuses symlinked parent dirs on unlink AND still restores earlier files.
    const goodTarget = join(root, "restore-me.json");
    await writeFile(goodTarget, '{"v":2}', "utf8");
    const goodBackup = backupPathFor(backupDir, goodTarget);
    await mkdir(dirname(goodBackup), { recursive: true });
    await writeFile(goodBackup, '{"v":1}', "utf8");

    const outsideVictim = join(outside, "do-not-delete.md");
    await writeFile(outsideVictim, "precious", "utf8");
    const skillsDir = join(root, ".cursor", "skills");
    await mkdir(skillsDir, { recursive: true });
    const symlinkedPackDir = join(skillsDir, "escaped");
    await symlink(outside, symlinkedPackDir);
    const badUnlinkTarget = join(symlinkedPackDir, "do-not-delete.md");

    await assert.rejects(
      () => restoreFromBackup(backupDir, [goodTarget, badUnlinkTarget], new Set([badUnlinkTarget])),
      /symlink/,
    );
    assert.equal(await readFile(outsideVictim, "utf8"), "precious");
    assert.equal(await readFile(goodTarget, "utf8"), '{"v":1}');
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
