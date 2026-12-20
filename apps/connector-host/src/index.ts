import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { assertConnectorHostSecret, connectorHostOrigin, createHandler, loadCatalog } from './app.js'

const secret = process.env.CONNECTOR_HOST_SECRET?.trim()
const audience = connectorHostOrigin(process.env.CONNECTOR_HOST_URL)
assertConnectorHostSecret(secret)
// A compose stack without a connectors domain still starts: it serves /health and nothing else.
const configured = Boolean(secret && audience)
if (!configured) console.warn('CONNECTOR_HOST_URL or CONNECTOR_HOST_SECRET unset: serving no connectors')
const handler = configured
  ? createHandler({ secret: secret!, audience: audience as string, catalog: await loadCatalog() })
  : createHandler({ secret: randomBytes(32).toString('hex'), audience: 'unconfigured', catalog: {} })
const port = Number(process.env.PORT ?? 3003)
const server = createServer((req, res) => {
  handler(req, res).catch((error) => {
    // Never log request headers: they carry the org's credential.
    console.error('request failed:', error instanceof Error ? error.message : error)
    if (!res.headersSent) res.writeHead(500).end()
  })
})
server.headersTimeout = 15_000
server.requestTimeout = 60_000
server.listen(port, () => console.log(`connector-host listening on :${port}`))

// Coolify replaces a container by starting the new one, waiting for its health check,
// then sending the old one SIGTERM and killing it 30 s later. Refuse new connections
// (Traefik retries them on the new container), let requests in flight finish, close
// keep-alive connections as they go idle, and exit as soon as nothing is left.
process.once('SIGTERM', () => {
  server.close(() => process.exit(0))
  setInterval(() => server.closeIdleConnections(), 100).unref()
  setTimeout(() => {
    console.warn('connector-host: requests still open 25 s after SIGTERM, exiting anyway')
    process.exit(1)
  }, 25_000).unref()
})
