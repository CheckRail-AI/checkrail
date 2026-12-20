import type { ServerType } from '@hono/node-server'
import type { WebSocketServer } from 'ws'

// Coolify replaces a container by starting the new one, waiting for its health check,
// then sending the old one SIGTERM and killing it 30 s later. Refuse new connections
// (Traefik retries them on the new container), let requests in flight finish, close
// keep-alive connections as they go idle, and finish as soon as nothing is left.
// Desktop tunnels are told to reconnect (1012, service restart), which lands them on
// the new container; one that never answers (a sleeping laptop) is dropped after
// graceMs so it can't hold the drain open.
export function createShutdown(
  server: ServerType,
  wss: WebSocketServer,
  done: (exitCode: number) => void,
  { graceMs = 5_000, deadlineMs = 25_000 } = {},
) {
  let started = false
  let finished = false
  const timers: NodeJS.Timeout[] = []
  const finish = (exitCode: number) => {
    if (finished) return
    finished = true
    for (const timer of timers) clearTimeout(timer)
    done(exitCode)
  }

  function shutdown() {
    // SIGTERM and SIGINT both call this: drain once, with one set of timers.
    if (started) return
    started = true
    for (const ws of wss.clients) ws.close(1012, 'gateway restarting')
    server.close(() => finish(0))
    if ('closeIdleConnections' in server) timers.push(setInterval(() => server.closeIdleConnections(), 100).unref())
    timers.push(setTimeout(() => wss.clients.forEach((ws) => ws.terminate()), graceMs).unref())
    timers.push(
      setTimeout(() => {
        console.warn(`[gateway] connections still open ${deadlineMs / 1000} s after SIGTERM, exiting anyway`)
        finish(1)
      }, deadlineMs).unref(),
    )
  }

  return { shutdown, isShuttingDown: () => started }
}
