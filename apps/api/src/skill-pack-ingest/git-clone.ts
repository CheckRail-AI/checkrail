import { spawn } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { connect, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertAllowedGitRepoUrl, assertSafeGitRef } from './git-url.js'
import { buildPackArchiveFromDir, type PackArchive } from './archive.js'
import { findSkillPackRoot } from './find-skill-root.js'
import { listRepoSkills } from './dependencies.js'
import { maxSkillPackBytes } from './limits.js'

const GIT_STEP_TIMEOUT_MS = 30_000
const DEFAULT_OVERALL_TIMEOUT_MS = 60_000
const GIT_STDOUT_CAP = 256 * 1024
const GIT_STDERR_CAP = 64 * 1024
const CLONE_SIZE_POLL_MS = 200
const DEFAULT_MAX_CONCURRENT_CLONES = 4
const DEFAULT_MAX_CONCURRENT_CLONES_PER_ORG = 1
const SHA_RE = /^[0-9a-f]{40}$/

let activeGitClones = 0
const activeGitClonesByOrg = new Map<string, number>()

function maxConcurrentGitClones(): number {
  const n = Number(process.env.SKILL_PACK_MAX_CONCURRENT_CLONES ?? DEFAULT_MAX_CONCURRENT_CLONES)
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_CONCURRENT_CLONES
}

function maxConcurrentGitClonesPerOrg(): number {
  const n = Number(
    process.env.SKILL_PACK_MAX_CONCURRENT_CLONES_PER_ORG ?? DEFAULT_MAX_CONCURRENT_CLONES_PER_ORG,
  )
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_CONCURRENT_CLONES_PER_ORG
}

function maxCloneBytes(): number {
  const envVal = process.env.SKILL_PACK_MAX_CLONE_BYTES
  if (envVal !== undefined) {
    const n = Number(envVal)
    if (Number.isFinite(n) && n > 0) return n
  }
  return Math.max(maxSkillPackBytes() * 4, 100 * 1024 * 1024)
}

export interface GitSourceRef {
  gitUrl: string
  ref: string
  sha: string
  skill?: string
}

export type GitCloneSourceKind = 'git' | 'registry' | 'marketplace'

export interface GitCloneSlotOptions {
  organizationId?: string
  sourceKind?: GitCloneSourceKind
  /** Wall-clock deadline (epoch ms) for `fn`: the call rejects with GitCloneError once it passes. */
  deadlineAt?: number
}

export interface WithGitCloneOptions extends GitCloneSlotOptions {
  /** Single shared wall-clock deadline across all git steps in this clone (default 60s). */
  overallTimeoutMs?: number
}

export interface PinnedConnectProxy {
  proxyUrl: string
  port: number
  close: () => Promise<void>
}

/** Failure to obtain the clone (as opposed to whatever the caller does inside it). */
export class GitCloneError extends Error {}

/** Rejected immediately when the per-org or global concurrent git clone cap is reached. */
export class GitConcurrencyLimitError extends GitCloneError {}

interface GitExecInternalError extends Error {
  code?: string
  stderr?: string
  exitCode?: number | null
}

/**
 * Minimal allowlisted environment for git child processes — never inherits API secrets
 * or proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`).
 */
export function buildGitChildEnv(homeDir: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: homeDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    LC_ALL: 'C',
    ...(process.env.SSL_CERT_FILE ? { SSL_CERT_FILE: process.env.SSL_CERT_FILE } : {}),
    ...(process.env.SSL_CERT_DIR ? { SSL_CERT_DIR: process.env.SSL_CERT_DIR } : {}),
  }
}

/**
 * Hardened git `-c` flags: force HTTPS through the per-clone IP-pinning CONNECT proxy,
 * block redirects, non-HTTPS protocols, symlinks, hooks, and fsmonitor.
 */
export function buildGitCloneConfigArgs(proxyUrl: string): string[] {
  return [
    '-c', `http.proxy=${proxyUrl}`,
    '-c', 'http.followRedirects=false',
    '-c', 'protocol.allow=never',
    '-c', 'protocol.https.allow=always',
    '-c', 'core.symlinks=false',
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false',
  ]
}

function isExactConnectTarget(
  rawAuthority: string | undefined,
  expectedHost: string,
  expectedPort: number,
): boolean {
  if (!rawAuthority) return false
  const colon = rawAuthority.lastIndexOf(':')
  if (colon <= 0) return false
  const host = rawAuthority.slice(0, colon)
  const portStr = rawAuthority.slice(colon + 1)
  return host.toLowerCase() === expectedHost.toLowerCase() && portStr === String(expectedPort)
}

/**
 * Per-clone local HTTP `CONNECT` proxy bound to `127.0.0.1:0`.
 * Accepts ONLY `CONNECT <allowedHost>:<allowedPort>` and dials `pinnedIp` directly
 * via `net.connect` (no OS DNS lookup in `git`, preventing DNS rebinding).
 */
export async function startPinnedConnectProxy(
  allowedHost: string,
  allowedPort: number,
  pinnedIp: string,
): Promise<PinnedConnectProxy> {
  const sockets = new Set<Socket>()
  const server = createServer((_req, res) => {
    res.writeHead(403, { Connection: 'close' })
    res.end('Forbidden')
  })

  server.on('connection', (sock) => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
  })

  server.on('connect', (req, clientSocket, head) => {
    const client = clientSocket as Socket
    sockets.add(client)
    client.on('close', () => sockets.delete(client))
    client.on('error', () => client.destroy())

    if (!isExactConnectTarget(req.url, allowedHost, allowedPort)) {
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }

    let established = false
    const upstream = connect({ host: pinnedIp, port: allowedPort })
    sockets.add(upstream)
    upstream.setTimeout(DEFAULT_OVERALL_TIMEOUT_MS, () => upstream.destroy())

    upstream.on('connect', () => {
      if (client.destroyed) {
        upstream.destroy()
        return
      }
      established = true
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      upstream.pipe(client)
      client.pipe(upstream)
    })

    upstream.on('end', () => {
      if (!client.writableEnded) client.end()
    })

    upstream.on('error', () => {
      if (!client.destroyed) {
        if (!established && !client.writableEnded) {
          client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
        } else {
          client.destroy()
        }
      }
      upstream.destroy()
    })

    upstream.on('close', (hadError) => {
      sockets.delete(upstream)
      if (hadError && established) {
        client.destroy()
      } else if (!client.writableEnded) {
        client.end()
      }
    })

    client.on('close', () => upstream.destroy())
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  server.unref()

  const addr = server.address() as AddressInfo
  return {
    proxyUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    close: async () => {
      for (const sock of sockets) sock.destroy()
      sockets.clear()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function dirSizeBytes(root: string, limit: number): Promise<number> {
  let total = 0
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let names: string[]
    try {
      names = await readdir(dir)
    } catch {
      continue
    }
    for (const name of names) {
      const full = join(dir, name)
      let st
      try {
        st = await lstat(full)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        stack.push(full)
      } else if (st.isFile() || st.isSymbolicLink()) {
        total += st.size
        if (total > limit) return total
      }
    }
  }
  return total
}

function makeInternalError(
  message: string,
  code: string,
  stderr?: string,
  exitCode?: number | null,
): GitExecInternalError {
  const err = new Error(message) as GitExecInternalError
  err.code = code
  err.stderr = stderr
  err.exitCode = exitCode
  return err
}

/** Remaining budget for the next git step under a shared clone deadline. */
export function remainingStepTimeoutMs(deadlineAt: number, now = Date.now()): number {
  const remaining = deadlineAt - now
  if (remaining <= 0) {
    throw makeInternalError('git clone timed out', 'GIT_TIMEOUT')
  }
  return Math.min(remaining, GIT_STEP_TIMEOUT_MS)
}

export function runGit(
  args: string[],
  opts: {
    env: NodeJS.ProcessEnv
    timeoutMs?: number
    deadlineAt?: number
    watchDir?: string
    maxDirBytes?: number
    sizePollMs?: number
  },
): Promise<string> {
  let effectiveTimeoutMs: number
  if (opts.deadlineAt !== undefined) {
    const remaining = remainingStepTimeoutMs(opts.deadlineAt)
    effectiveTimeoutMs =
      opts.timeoutMs !== undefined ? Math.min(opts.timeoutMs, remaining) : remaining
  } else {
    effectiveTimeoutMs = opts.timeoutMs ?? GIT_STEP_TIMEOUT_MS
  }

  return new Promise((resolve, reject) => {
    const useProcessGroup = process.platform !== 'win32'
    const child = spawn('git', args, {
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: useProcessGroup,
    })

    const killProcessTree = () => {
      if (useProcessGroup && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL')
          return
        } catch {
          // Fall back to direct child kill if the process group already exited.
        }
      }
      child.kill('SIGKILL')
    }

    const stdoutChunks: Buffer[] = []
    let stdoutLen = 0
    const stderrChunks: Buffer[] = []
    let stderrLen = 0
    let settled = false
    let killReason: 'GIT_TIMEOUT' | 'GIT_SIZE_LIMIT' | null = null

    const finish = (err: Error | null, stdout = '') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (sizeTimer) clearInterval(sizeTimer)
      if (err) reject(err)
      else resolve(stdout)
    }

    const timer = setTimeout(() => {
      killReason = 'GIT_TIMEOUT'
      killProcessTree()
    }, effectiveTimeoutMs)
    timer.unref()

    let checkingSize = false
    const sizeTimer =
      opts.watchDir && opts.maxDirBytes
        ? setInterval(() => {
            if (checkingSize || settled) return
            checkingSize = true
            void dirSizeBytes(opts.watchDir!, opts.maxDirBytes!)
              .then((size) => {
                if (!settled && size > opts.maxDirBytes!) {
                  killReason = 'GIT_SIZE_LIMIT'
                  killProcessTree()
                }
              })
              .finally(() => {
                checkingSize = false
              })
          }, opts.sizePollMs ?? CLONE_SIZE_POLL_MS)
        : null
    sizeTimer?.unref()

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutLen < GIT_STDOUT_CAP) {
        const remaining = GIT_STDOUT_CAP - stdoutLen
        stdoutChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk)
        stdoutLen += chunk.length
      }
    })

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrLen < GIT_STDERR_CAP) {
        const remaining = GIT_STDERR_CAP - stderrLen
        stderrChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk)
        stderrLen += chunk.length
      }
    })

    child.on('error', (err: NodeJS.ErrnoException) => {
      finish(makeInternalError(err.message, err.code ?? 'GIT_SPAWN_ERROR'))
    })

    child.on('close', (code) => {
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      if (killReason === 'GIT_TIMEOUT') {
        finish(makeInternalError('git clone timed out', 'GIT_TIMEOUT', stderr, code))
        return
      }
      if (killReason === 'GIT_SIZE_LIMIT') {
        finish(makeInternalError('git clone size limit exceeded', 'GIT_SIZE_LIMIT', stderr, code))
        return
      }
      if (code !== 0) {
        finish(makeInternalError(`git exited with code ${code}`, 'GIT_EXIT_NONZERO', stderr, code))
        return
      }
      finish(null, Buffer.concat(stdoutChunks).toString('utf8'))
    })
  })
}

async function resolveSha(
  cloneDir: string,
  env: NodeJS.ProcessEnv,
  deadlineAt: number,
): Promise<string> {
  const out = await runGit(
    ['-c', 'core.hooksPath=/dev/null', '-C', cloneDir, 'rev-parse', 'HEAD'],
    { env, deadlineAt },
  )
  return out.trim()
}

async function cloneAtRef(
  repoUrl: string,
  ref: string,
  cloneDir: string,
  cfg: string[],
  env: NodeJS.ProcessEnv,
  sizeLimit: number,
  deadlineAt: number,
): Promise<void> {
  const baseOpts = { env, deadlineAt }
  const netOpts = { env, deadlineAt, watchDir: cloneDir, maxDirBytes: sizeLimit }
  if (SHA_RE.test(ref)) {
    // Exact snapshot (dependency import re-uses the SHA the dependent was ingested at).
    await runGit([...cfg, 'init', '-q', '--', cloneDir], baseOpts)
    await runGit([...cfg, '-C', cloneDir, 'remote', 'add', '--', 'origin', repoUrl], baseOpts)
    await runGit(
      [...cfg, '-C', cloneDir, 'fetch', '-q', '--depth', '1', '--no-tags', '--', 'origin', ref],
      netOpts,
    )
    await runGit([...cfg, '-C', cloneDir, 'checkout', '-q', 'FETCH_HEAD'], netOpts)
    return
  }
  try {
    await runGit(
      [
        ...cfg,
        'clone',
        '--depth',
        '1',
        '--single-branch',
        '--no-tags',
        '--branch',
        ref,
        '--',
        repoUrl,
        cloneDir,
      ],
      netOpts,
    )
  } catch (e) {
    const code = (e as GitExecInternalError)?.code
    if (code === 'ENOENT' || code === 'GIT_TIMEOUT' || code === 'GIT_SIZE_LIMIT') {
      throw e
    }
    await rm(cloneDir, { recursive: true, force: true })
    await runGit(
      [...cfg, 'clone', '--depth', '1', '--no-tags', '--', repoUrl, cloneDir],
      netOpts,
    )
    await runGit([...cfg, '-C', cloneDir, 'checkout', '-q', ref], netOpts)
  }
}

function scrubLogText(text: string): string {
  return text.replace(/https?:\/\/[^@\s]+@/gi, 'https://[redacted]@').slice(0, 500)
}

/** Log safely server-side and return a redacted, caller-safe GitCloneError (never raw git stderr). */
export function translateGitError(e: unknown): GitCloneError {
  if (e instanceof GitCloneError) return e
  const err = e as GitExecInternalError | undefined
  const detail = err?.stderr?.trim() || err?.message || 'unknown git error'
  console.error('[skill-pack-git] git operation failed:', {
    code: err?.code ?? 'UNKNOWN',
    exitCode: err?.exitCode ?? null,
    detail: scrubLogText(detail),
  })
  if (err?.code === 'ENOENT') {
    return new GitCloneError('git binary not found on server')
  }
  if (err?.code === 'GIT_TIMEOUT') {
    return new GitCloneError('git clone timed out')
  }
  if (err?.code === 'GIT_SIZE_LIMIT') {
    return new GitCloneError('git repository exceeds maximum allowed size')
  }
  return new GitCloneError(
    'git clone failed — verify the repository URL and ref are accessible over HTTPS',
  )
}

/**
 * Execute `fn` inside a fair concurrent git clone slot:
 * - At most `SKILL_PACK_MAX_CONCURRENT_CLONES_PER_ORG` (default 1) concurrent clone per org.
 * - Reserves 1 global slot for `sourceKind: 'marketplace'` whenever the global cap >= 2.
 * Always releases both counters on return or throw.
 */
export async function withGitCloneSlot<T>(
  fn: () => Promise<T>,
  opts: GitCloneSlotOptions = {},
): Promise<T> {
  const globalCap = maxConcurrentGitClones()
  const effectiveGlobalCap =
    opts.sourceKind === 'marketplace' || globalCap < 2 ? globalCap : globalCap - 1
  if (activeGitClones >= effectiveGlobalCap) {
    throw new GitConcurrencyLimitError('too many concurrent git imports; try again shortly')
  }

  const orgId = opts.organizationId
  if (orgId) {
    const orgCap = maxConcurrentGitClonesPerOrg()
    const currentOrg = activeGitClonesByOrg.get(orgId) ?? 0
    if (currentOrg >= orgCap) {
      throw new GitConcurrencyLimitError(
        'organization already has a git import in progress; try again shortly',
      )
    }
    activeGitClonesByOrg.set(orgId, currentOrg + 1)
  }

  activeGitClones += 1
  const work = (async () => {
    try {
      return await fn()
    } finally {
      activeGitClones = Math.max(0, activeGitClones - 1)
      if (orgId) {
        const remaining = (activeGitClonesByOrg.get(orgId) ?? 1) - 1
        if (remaining <= 0) activeGitClonesByOrg.delete(orgId)
        else activeGitClonesByOrg.set(orgId, remaining)
      }
    }
  })()
  return opts.deadlineAt === undefined ? work : beforeDeadline(work, opts.deadlineAt)
}

/**
 * Rejects once `deadlineAt` passes. ponytail: `work` is not cancelled; it keeps its slot (and its
 * temp dir) until it settles, so the caps still bound real work. Upgrade path: an AbortSignal into `fn`.
 */
async function beforeDeadline<T>(work: Promise<T>, deadlineAt: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new GitCloneError('git import timed out')), Math.max(0, deadlineAt - Date.now()))
  })
  try {
    return await Promise.race([work, expired])
  } finally {
    clearTimeout(timer)
    work.catch(() => {}) // settled later after a timeout: nobody awaits it any more
  }
}

/**
 * Shallow clone at ref into a temp dir via an IP-pinned local CONNECT proxy,
 * enforcing a single shared wall-clock deadline, stripping `.git`, and cleaning up.
 */
export async function withGitClone<T>(
  repoUrl: string,
  ref: string,
  /** `deadlineAt` is the shared deadline: work that writes must stop once it passes. */
  fn: (cloneDir: string, sha: string, deadlineAt: number) => Promise<T>,
  opts: WithGitCloneOptions = {},
): Promise<T> {
  assertSafeGitRef(ref)
  const allowed = await assertAllowedGitRepoUrl(repoUrl)

  // One deadline for the clone steps and for `fn` (validate, archive, the caller's own work).
  const deadlineAt = opts.deadlineAt ?? Date.now() + (opts.overallTimeoutMs ?? DEFAULT_OVERALL_TIMEOUT_MS)
  return withGitCloneSlot(async () => {
    let tmp: string | undefined
    let proxy: PinnedConnectProxy | undefined
    const sizeLimit = maxCloneBytes()
    try {
      tmp = await mkdtemp(join(tmpdir(), 'skill-pack-git-'))
      const homeDir = join(tmp, 'home')
      const cloneDir = join(tmp, 'repo')
      await mkdir(homeDir, { recursive: true })
      proxy = await startPinnedConnectProxy(
        allowed.host,
        allowed.port,
        allowed.pinnedAddress.address,
      )
      const env = buildGitChildEnv(homeDir)
      const cfg = buildGitCloneConfigArgs(proxy.proxyUrl)

      let sha: string
      try {
        await cloneAtRef(allowed.url.toString(), ref, cloneDir, cfg, env, sizeLimit, deadlineAt)
        sha = await resolveSha(cloneDir, env, deadlineAt)
        // Exclude .git metadata before caller inspects or archives the tree.
        await rm(join(cloneDir, '.git'), { recursive: true, force: true })
        const finalSize = await dirSizeBytes(cloneDir, sizeLimit)
        if (finalSize > sizeLimit) {
          throw new GitCloneError('git repository exceeds maximum allowed size')
        }
      } catch (e) {
        throw translateGitError(e)
      }
      return await fn(cloneDir, sha, deadlineAt)
    } finally {
      if (proxy) await proxy.close()
      if (tmp) await rm(tmp, { recursive: true, force: true })
    }
  }, { ...opts, deadlineAt })
}

/** Shallow clone at ref, validate + canonical zip. Optional skillName picks a subfolder. */
export async function ingestFromGit(
  repoUrl: string,
  ref: string,
  opts?: {
    skillName?: string
    organizationId?: string
    sourceKind?: GitCloneSourceKind
    overallTimeoutMs?: number
  },
): Promise<{
  archive: PackArchive
  sourceRef: GitSourceRef
  /** Skill names available elsewhere in the same repo (dependency resolution, task 19). */
  siblings: string[]
}> {
  return withGitClone(
    repoUrl,
    ref,
    async (cloneDir, sha) => {
      const packRoot = opts?.skillName
        ? await findSkillPackRoot(cloneDir, opts.skillName)
        : cloneDir
      const archive = await buildPackArchiveFromDir(packRoot)
      const siblings = opts?.skillName ? [...(await listRepoSkills(cloneDir)).keys()] : []
      return {
        archive,
        siblings,
        sourceRef: {
          gitUrl: repoUrl,
          ref,
          sha,
          ...(opts?.skillName ? { skill: opts.skillName } : {}),
        },
      }
    },
    {
      organizationId: opts?.organizationId,
      sourceKind: opts?.sourceKind,
      overallTimeoutMs: opts?.overallTimeoutMs,
    },
  )
}
