import { Hono } from 'hono'
import { internal } from './routes/internal.js'
import { mcp } from './routes/mcp.js'
import { org } from './routes/org.js'

export function buildApp(): Hono {
  const app = new Hono()

  app.get('/health', (c) => c.json({ ok: true }))
  // Before mcp: its POST /:mcpServerId must not shadow anything under /org.
  app.route('/', org)
  app.route('/', internal)
  app.route('/', mcp)

  return app
}
