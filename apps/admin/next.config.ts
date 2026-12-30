import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  output: 'standalone',
  // The release this console was built from; only the root layout reads it.
  env: { APP_VERSION: readFileSync(path.join(__dirname, '../../version.txt'), 'utf8').trim() },
  // Admin does not use next/image; disable server-side image optimization so sharp is never invoked.
  images: { unoptimized: true },
  // No generated AGENTS.md/CLAUDE.md in apps/admin; the root AGENTS.md covers agents.
  agentRules: false,
  outputFileTracingRoot: path.join(__dirname, '../../'),
  // Required so PostHog POSTs to /ingest/e/ reach the /ingest route handler without a 308 redirect.
  skipTrailingSlashRedirect: true,
  // Dev only: the console on the local tunnel (local.checkrail.ai), same site as the API so auth cookies stick.
  allowedDevOrigins: ['*.checkrail.ai'],
  async headers() {
    const baseHeaders = [
      { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
      { key: 'X-Frame-Options', value: 'DENY' },
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
    ]
    return [
      {
        source: '/:path*',
        headers: baseHeaders,
      },
      {
        source: '/accept-invite',
        headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }],
      },
      {
        source: '/accept-invite/:path*',
        headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }],
      },
      {
        source: '/link',
        headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }],
      },
      {
        source: '/link/:path*',
        headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }],
      },
    ]
  },
  async redirects() {
    return [
      // Section index pages. No old-URL redirects: nobody has bookmarks yet.
      { source: '/settings', destination: '/settings/org', permanent: false },
      { source: '/people', destination: '/people/members', permanent: false },
      // "Link your account" links already sit in chat transcripts.
      {
        source: '/me/linked-accounts',
        has: [{ type: 'query', key: 'server', value: '(?<server>[a-z0-9][a-z0-9-]*)' }],
        destination: '/link/:server',
        permanent: false,
      },
      // Linked accounts moved into My access.
      { source: '/me/linked-accounts', destination: '/me/access', permanent: false },
    ]
  },
}

export default nextConfig
