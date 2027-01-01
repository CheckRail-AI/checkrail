import { serve } from '@hono/node-server'
import { buildApp } from './app.js'
import { db } from '@checkrail-ai/database'
import { prismaBase } from './db.js'
import { env } from './env.js'
import { backfillConnectorsOnce } from './lib/connectors.js'
import { bootstrapSelfHostedOrg } from './lib/self-hosted-boot.js'
import { refreshUnpaidOrgs } from './lib/commercial.js'
import { expireUnverifiedDomains } from './lib/org-domain.js'

async function main() {
  if (env.selfHostedOrgSlug) await bootstrapSelfHostedOrg(prismaBase, env.selfHostedOrgSlug)

  const app = buildApp()
  // One-time, per org (ADR-0022 §6); never blocks boot, never fails it.
  void backfillConnectorsOnce().catch((error) => console.error('[connectors] backfill skipped:', error instanceof Error ? error.message : error))

  // ADR-0028: trials lapse and notices end on time even with no request to the org.
  if (env.deploymentMode === 'cloud') {
    const sweep = () => {
      void refreshUnpaidOrgs(prismaBase).catch((error) =>
        console.error('[commercial] sweep failed:', error instanceof Error ? error.message : error),
      )
      // Self-serve sign-up: an unverified domain claim lapses with the trial period.
      void expireUnverifiedDomains(prismaBase).catch((error) =>
        console.error('[domain] expiry failed:', error instanceof Error ? error.message : error),
      )
    }
    sweep()
    setInterval(sweep, 3600_000).unref()
  }

  const server = serve({ fetch: app.fetch, port: env.port }, (info) => {
    console.log(`[api] listening on http://localhost:${info.port}`)
  })

  // Coolify replaces a container by starting the new one, waiting for its health check,
  // then sending the old one SIGTERM and killing it 30 s later. Refuse new connections
  // (Traefik retries them on the new container), let requests in flight finish, close
  // keep-alive connections as they go idle, and exit as soon as nothing is left.
  process.once('SIGTERM', () => {
    server.close(() => void Promise.allSettled([prismaBase.$disconnect(), db.close()]).finally(() => process.exit(0)))
    if ('closeIdleConnections' in server) setInterval(() => server.closeIdleConnections(), 100).unref()
    setTimeout(() => {
      console.warn('[api] requests still open 25 s after SIGTERM, exiting anyway')
      process.exit(1)
    }, 25_000).unref()
  })
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
