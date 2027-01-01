import { serve } from '@hono/node-server'
import { WebSocketServer } from 'ws'
import { buildApp } from './app.js'
import { createShutdown } from './shutdown.js'
import { db } from '@checkrail-ai/database'
import { env } from './env.js'
import { verifyDeviceAccessToken } from './lib/tokens.js'
import { verifyLiveDeviceSession } from './middleware/device.js'
import { createTunnelUpgradeHandler } from './tunnel/registry.js'
import { clientIpFrom, gatewayRateLimits, normalizeIpKey } from './routes/org.js'
import { DEFAULT_MAX_RESPONSE_BYTES } from './mcp/unary-transport.js'

// A tunnel frame carries a result of up to DEFAULT_MAX_RESPONSE_BYTES (10 MiB) inside a JSON
// envelope, where escaping can grow it well past the raw size: 2 × the cap + 1 MiB keeps valid
// results clear of WS close 1009 while still cutting ws's 100 MiB default.
const WS_MAX_PAYLOAD_BYTES = 2 * DEFAULT_MAX_RESPONSE_BYTES + 1024 * 1024

const app = buildApp()

const server = serve({ fetch: app.fetch, port: env.port }, (info) => {
  console.log(`[gateway] listening on http://localhost:${info.port}`)
})

const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD_BYTES })

const { shutdown, isShuttingDown } = createShutdown(server, wss, (exitCode) => {
  void db.close().finally(() => process.exit(exitCode))
})
process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)

server.on(
  'upgrade',
  createTunnelUpgradeHandler(wss, {
    isShuttingDown,
    checkUpgradeIp: (req) => {
      const xff = Array.isArray(req.headers['x-forwarded-for'])
        ? req.headers['x-forwarded-for'].join(', ')
        : req.headers['x-forwarded-for']
      const ip = normalizeIpKey(clientIpFrom(xff, req.socket.remoteAddress) ?? 'unknown')
      return gatewayRateLimits.tunnelUpgradeIp.check(ip)
    },
    verifyToken: verifyDeviceAccessToken,
    verifySession: (claims, opts) => verifyLiveDeviceSession(claims, undefined, opts),
  }),
)
