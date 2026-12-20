import dns from 'node:dns/promises'
import { isIP } from 'node:net'

export class UpstreamUrlBlockedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UpstreamUrlBlockedError'
  }
}

export interface PinnedAddress {
  address: string
  family: 4 | 6
}

export interface SafeUpstreamUrl {
  url: URL
  /** Resolved, checked address to connect to — pin the fetch to it so the answer can't change after this check (DNS rebinding). */
  pinnedAddress?: PinnedAddress
}

export type ResolveHost = (hostname: string) => Promise<PinnedAddress[]>

const resolveHostViaDns: ResolveHost = async (hostname) => {
  const results = await dns.lookup(hostname, { all: true, verbatim: true })
  return results.map((r) => ({ address: r.address, family: r.family as 4 | 6 }))
}

const BLOCKED_HOSTNAMES = new Set(['metadata', 'metadata.google.internal'])

/**
 * GATEWAY_ALLOW_LOOPBACK_UPSTREAMS=1 lets a published bundle or local test point
 * an upstream at loopback. Always ignored in production. Read per call so tests
 * can flip it.
 */
export function isLoopbackAllowed(): boolean {
  return process.env.NODE_ENV !== 'production' && process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS === '1'
}

function normalizeHostname(raw: string): string {
  let host = raw.toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  return host.replace(/\.+$/, '')
}

function stripZoneId(host: string): string {
  const idx = host.indexOf('%')
  return idx === -1 ? host : host.slice(0, idx)
}

export function isLoopbackHost(rawHostname: string): boolean {
  const host = normalizeHostname(rawHostname)
  if (!host || host.includes('%')) return false
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const ipKind = isIP(host)
  if (ipKind === 4) return isLoopbackIpv4(host)
  if (ipKind === 6) return isLoopbackIpv6(host)
  return false
}

/** Validate manifest upstream URL before server-side fetch (SSRF guard). */
export async function assertSafeUpstreamUrl(
  raw: string,
  resolveHost: ResolveHost = resolveHostViaDns,
): Promise<SafeUpstreamUrl> {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new UpstreamUrlBlockedError('invalid upstream url')
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UpstreamUrlBlockedError('upstream url must be http or https')
  }
  if (url.username || url.password) {
    throw new UpstreamUrlBlockedError('upstream url must not contain credentials')
  }

  const host = normalizeHostname(url.hostname)
  if (!host) throw new UpstreamUrlBlockedError('upstream url host missing')
  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith('.internal')) {
    throw new UpstreamUrlBlockedError('upstream url host blocked')
  }
  // ponytail: blocks decimal-IP encoding (e.g. 2130706433 → 127.0.0.1).
  if (/^\d+$/.test(host)) {
    throw new UpstreamUrlBlockedError('upstream url host blocked')
  }

  const allowLoopback = isLoopbackAllowed()
  if (host === 'localhost' || host.endsWith('.localhost')) {
    if (!allowLoopback) throw new UpstreamUrlBlockedError('upstream url host blocked')
    return { url }
  }

  // IPv6 zone-scoped literals (e.g. fe80::1%eth0) are always non-global.
  if (host.includes('%') && isIP(stripZoneId(host)) === 6) {
    throw new UpstreamUrlBlockedError('upstream url host blocked')
  }

  const ipKind = isIP(host)
  if (ipKind === 4) {
    if (isPrivateOrReservedIpv4(host)) {
      if (allowLoopback && isLoopbackIpv4(host)) return { url, pinnedAddress: { address: host, family: 4 } }
      throw new UpstreamUrlBlockedError('upstream url host blocked')
    }
    return { url, pinnedAddress: { address: host, family: 4 } }
  }
  if (ipKind === 6) {
    if (isPrivateOrReservedIpv6(host)) {
      if (allowLoopback && isLoopbackIpv6(host)) return { url, pinnedAddress: { address: host, family: 6 } }
      throw new UpstreamUrlBlockedError('upstream url host blocked')
    }
    return { url, pinnedAddress: { address: host, family: 6 } }
  }

  // Not an IP literal — resolve and check the actual addresses this hostname points
  // at. A name (a Docker network alias, an internal DNS record) can resolve to a
  // private address just as easily as a literal can.
  let addresses: PinnedAddress[]
  try {
    addresses = await resolveHost(host)
  } catch {
    throw new UpstreamUrlBlockedError('upstream url host does not resolve')
  }
  if (addresses.length === 0) {
    throw new UpstreamUrlBlockedError('upstream url host does not resolve')
  }
  for (const addr of addresses) {
    const blocked = addr.family === 4 ? isPrivateOrReservedIpv4(addr.address) : isPrivateOrReservedIpv6(addr.address)
    if (blocked) throw new UpstreamUrlBlockedError('upstream url host blocked')
  }

  return { url, pinnedAddress: addresses[0] }
}

// RFC 6890 / IANA IPv4 Special-Purpose Address Registry (all non-global ranges).
const BLOCKED_IPV4_CIDRS: readonly [number, number][] = [
  [0x00_00_00_00, 8], // 0.0.0.0/8       "This network" (RFC 1122)
  [0x0a_00_00_00, 8], // 10.0.0.0/8      Private-Use (RFC 1918)
  [0x64_40_00_00, 10], // 100.64.0.0/10   Shared Address Space / CGNAT / Tailscale / Alibaba IMDS (RFC 6598)
  [0x7f_00_00_00, 8], // 127.0.0.0/8     Loopback (RFC 1122)
  [0xa9_fe_00_00, 16], // 169.254.0.0/16  Link-Local / Cloud IMDS (RFC 3927)
  [0xac_10_00_00, 12], // 172.16.0.0/12   Private-Use (RFC 1918)
  [0xc0_00_00_00, 24], // 192.0.0.0/24    IETF Protocol Assignments (RFC 6890)
  [0xc0_00_02_00, 24], // 192.0.2.0/24    Documentation TEST-NET-1 (RFC 5737)
  [0xc0_58_63_00, 24], // 192.88.99.0/24  6to4 Relay Anycast (RFC 7526)
  [0xc0_a8_00_00, 16], // 192.168.0.0/16  Private-Use (RFC 1918)
  [0xc6_12_00_00, 15], // 198.18.0.0/15   Benchmarking (RFC 2544)
  [0xc6_33_64_00, 24], // 198.51.100.0/24 Documentation TEST-NET-2 (RFC 5737)
  [0xcb_00_71_00, 24], // 203.0.113.0/24  Documentation TEST-NET-3 (RFC 5737)
  [0xe0_00_00_00, 4], // 224.0.0.0/4     Multicast (RFC 1112)
  [0xf0_00_00_00, 4], // 240.0.0.0/4     Reserved / Limited Broadcast (RFC 1112)
]

function ipv4InCidr(ip: number, base: number, prefixLen: number): boolean {
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0
  return ((ip & mask) >>> 0) === ((base & mask) >>> 0)
}

function isLoopbackIpv4(host: string): boolean {
  const ip = parseIpv4(host)
  return ip !== null && ipv4InCidr(ip, 0x7f_00_00_00, 8)
}

function isPrivateOrReservedIpv4(host: string): boolean {
  const ip = parseIpv4(host)
  // Fail closed if an address claimed to be IPv4 cannot be parsed.
  if (ip === null) return true
  return BLOCKED_IPV4_CIDRS.some(([base, prefix]) => ipv4InCidr(ip, base, prefix))
}

// RFC 4291 / RFC 6890: only 2000::/3 is allocated for IPv6 Global Unicast.
// Everything outside 2000::/3 — ::/128, ::1/128, ::/96, ::ffff:0:0/96 (IPv4-mapped),
// 64:ff9b::/96 & 64:ff9b:1::/48 (NAT64), 100::/64, fc00::/7 (ULA), fe80::/10 (link-local),
// fec0::/10 (site-local), ff00::/8 (multicast) — is non-global.
const GLOBAL_UNICAST_V6_PREFIX = 0x2000n << 112n

// Non-global / transition / documentation prefixes inside 2000::/3.
const BLOCKED_IPV6_GLOBAL_SUBRANGES: readonly [bigint, number][] = [
  [0x2001_0000n << 96n, 23], // 2001::/23     IETF Protocol Assignments (incl. Teredo 2001::/32, 2001:2::/48, ORCHID)
  [0x2001_0db8n << 96n, 32], // 2001:db8::/32 Documentation (RFC 3849)
  [0x2002_0000n << 96n, 16], // 2002::/16     6to4 (RFC 3056)
  [0x3fff_0000n << 96n, 20], // 3fff::/20     Documentation (RFC 9637)
]

function ipv6InCidr(ip: bigint, base: bigint, prefixLen: number): boolean {
  const shift = BigInt(128 - prefixLen)
  return (ip >> shift) === (base >> shift)
}

function isLoopbackIpv6(host: string): boolean {
  if (host.includes('%')) return false
  return parseIpv6(host) === 1n
}

function isPrivateOrReservedIpv6(host: string): boolean {
  // Zone-scoped IPv6 addresses (e.g. fe80::1%eth0) are interface-local, never globally reachable.
  if (host.includes('%')) return true
  const ip = parseIpv6(host)
  // Fail closed if an address claimed to be IPv6 cannot be parsed.
  if (ip === null) return true
  if (!ipv6InCidr(ip, GLOBAL_UNICAST_V6_PREFIX, 3)) return true
  return BLOCKED_IPV6_GLOBAL_SUBRANGES.some(([base, prefix]) => ipv6InCidr(ip, base, prefix))
}

function parseIpv4(host: string): number | null {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  let out = 0
  for (const p of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(p)) return null
    const n = Number(p)
    if (n > 255) return null
    out = ((out << 8) | n) >>> 0
  }
  return out
}

function parseIpv6(raw: string): bigint | null {
  let addr = raw.toLowerCase()
  if (addr.startsWith('[') && addr.endsWith(']')) addr = addr.slice(1, -1)
  addr = stripZoneId(addr)
  if (!addr) return null

  // Rewrite trailing dotted-quad IPv4 (e.g. ::ffff:127.0.0.1 or 64:ff9b::169.254.169.254)
  // into two 16-bit hex groups before standard IPv6 parsing.
  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':')
    if (lastColon === -1) return null
    const v4 = parseIpv4(addr.slice(lastColon + 1))
    if (v4 === null) return null
    addr = `${addr.slice(0, lastColon + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`
  }

  const halves = addr.split('::')
  if (halves.length > 2) return null

  let groups: string[]
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : []
    const right = halves[1] ? halves[1].split(':') : []
    const missing = 8 - (left.length + right.length)
    if (missing < 1) return null
    groups = [...left, ...Array<string>(missing).fill('0'), ...right]
  } else {
    groups = halves[0]!.split(':')
    if (groups.length !== 8) return null
  }

  let out = 0n
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null
    out = (out << 16n) | BigInt(parseInt(g, 16))
  }
  return out
}
