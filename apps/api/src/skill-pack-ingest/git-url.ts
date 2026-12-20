import { isIP } from 'node:net'
import {
  assertSafeUpstreamUrl,
  type PinnedAddress,
  type ResolveHost,
} from '@checkrail-ai/credential-broker/ssrf'

const BLOCKED_GIT_HOSTS = new Set([
  'localhost',
  'metadata',
  'metadata.google',
  'metadata.google.internal',
  '169.254.169.254',
])

/** Validation error for disallowed or malformed Git repository URLs (mapped to a generic API error). */
export class GitUrlError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GitUrlError'
  }
}

export interface AllowedGitRepoUrl {
  url: URL
  host: string
  port: number
  pinnedAddress: PinnedAddress
}

/** Git ref / branch / tag / SHA — no leading dash (option injection) or traversal syntax. */
export function assertSafeGitRef(ref: string): void {
  if (!ref || ref.length > 256) throw new Error('invalid git ref')
  if (ref.startsWith('-') || ref.startsWith('/') || ref.endsWith('/')) {
    throw new Error('invalid git ref')
  }
  if (ref.includes('..') || ref.includes('@{') || ref.endsWith('.lock')) {
    throw new Error('invalid git ref')
  }
  if (!/^[A-Za-z0-9._/+-]+$/.test(ref)) throw new Error('invalid git ref')
}

function isLoopbackPinned(addr: PinnedAddress): boolean {
  if (addr.family === 4) {
    return addr.address.startsWith('127.')
  }
  const lower = addr.address.toLowerCase()
  return (
    lower === '::1' ||
    lower.startsWith('::ffff:127.') ||
    /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(lower)
  )
}

/**
 * HTTPS-only (port 443) git repository URL validator backed by `@checkrail-ai/credential-broker`'s
 * SSRF guard. Returns the resolved, validated IP so `git clone` pins transport connections
 * via a per-clone local HTTP CONNECT proxy (preventing DNS rebinding).
 */
export async function assertAllowedGitRepoUrl(
  repoUrl: string,
  resolveHost?: ResolveHost,
): Promise<AllowedGitRepoUrl> {
  let url: URL
  try {
    url = new URL(repoUrl)
  } catch {
    throw new GitUrlError('invalid git URL')
  }
  if (url.protocol !== 'https:') {
    throw new GitUrlError('git URL must use https')
  }
  if (url.username || url.password) {
    throw new GitUrlError('git URL must not embed credentials')
  }

  const port = url.port ? Number(url.port) : 443
  if (port !== 443) {
    throw new GitUrlError('git URL must use port 443')
  }

  const rawHost = url.hostname.toLowerCase()
  const bareHost = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost
  const normalizedHost = bareHost.replace(/\.+$/, '')
  if (!normalizedHost) throw new GitUrlError('invalid git URL')
  if (
    bareHost !== normalizedHost ||
    BLOCKED_GIT_HOSTS.has(normalizedHost) ||
    normalizedHost.endsWith('.localhost') ||
    normalizedHost.endsWith('.internal')
  ) {
    throw new GitUrlError('git host not allowed')
  }
  // Never permit raw IPv6 literals or IPv4 loopback even if GATEWAY_ALLOW_LOOPBACK_UPSTREAMS=1.
  if (isIP(normalizedHost) === 6) {
    throw new GitUrlError('git host not allowed')
  }
  if (isIP(normalizedHost) === 4 && normalizedHost.startsWith('127.')) {
    throw new GitUrlError('git host not allowed')
  }

  let safeUrl: URL
  let pinnedAddress: PinnedAddress | undefined
  try {
    ;({ url: safeUrl, pinnedAddress } = await assertSafeUpstreamUrl(repoUrl, resolveHost))
  } catch (e) {
    throw new GitUrlError(e instanceof Error ? e.message : 'git host not allowed')
  }
  if (!pinnedAddress || isLoopbackPinned(pinnedAddress)) {
    throw new GitUrlError('git host not allowed')
  }

  return {
    url: safeUrl,
    host: normalizedHost,
    port,
    pinnedAddress,
  }
}
