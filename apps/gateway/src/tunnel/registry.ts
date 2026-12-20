import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { WebSocket, WebSocketServer } from 'ws'
import { randomUUID } from 'node:crypto'
import type { DeviceAccessClaims } from '../lib/tokens.js'
import type { LiveDeviceSessionResult } from '../middleware/device.js'
import type { RateVerdict } from '../routes/org.js'

const MAX_STDIO_SERVERS = 10
const RPC_TIMEOUT_MS = 60_000
export const DEFAULT_TUNNEL_PING_INTERVAL_MS = 30_000
export const DEFAULT_TUNNEL_RECHECK_INTERVAL_MS = 60_000
export const DEFAULT_TUNNEL_MSG_RPM = 600
const TUNNEL_MSG_WINDOW_MS = 60_000

function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim()
  if (!raw) return fallback
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

interface PendingRpc {
  resolve: (body: string) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export interface RegisterTunnelOptions {
  /** Periodically re-verify token/member/device liveness; returning false closes the tunnel (4001). */
  recheckAuth?: () => Promise<boolean>
  pingIntervalMs?: number
  recheckIntervalMs?: number
  maxMessagesPerWindow?: number
  messageWindowMs?: number
}

interface TunnelConnection {
  deviceId: string
  ws: WebSocket
  pending: Map<string, PendingRpc>
  alive: boolean
  /** Last pong or message from the device. */
  lastFrameAt: number
  pingTimer?: ReturnType<typeof setInterval>
  recheckTimer?: ReturnType<typeof setInterval>
  rechecking: boolean
  msgCount: number
  msgWindowResetAt: number
  maxMessagesPerWindow: number
  messageWindowMs: number
}

const tunnels = new Map<string, TunnelConnection>()

function clearConnectionTimers(conn: TunnelConnection): void {
  if (conn.pingTimer) {
    clearInterval(conn.pingTimer)
    conn.pingTimer = undefined
  }
  if (conn.recheckTimer) {
    clearInterval(conn.recheckTimer)
    conn.recheckTimer = undefined
  }
}

export function registerTunnel(deviceId: string, ws: WebSocket, opts: RegisterTunnelOptions = {}): void {
  const existing = tunnels.get(deviceId)
  if (existing) {
    clearConnectionTimers(existing)
    existing.ws.close(4000, 'replaced')
    for (const [, pending] of existing.pending) {
      clearTimeout(pending.timer)
      pending.reject(new Error('tunnel replaced'))
    }
  }
  const messageWindowMs = opts.messageWindowMs ?? TUNNEL_MSG_WINDOW_MS
  const conn: TunnelConnection = {
    deviceId,
    ws,
    pending: new Map(),
    alive: true,
    lastFrameAt: Date.now(),
    rechecking: false,
    msgCount: 0,
    msgWindowResetAt: Date.now() + messageWindowMs,
    maxMessagesPerWindow: opts.maxMessagesPerWindow ?? positiveIntEnv('GATEWAY_TUNNEL_MSG_RPM', DEFAULT_TUNNEL_MSG_RPM),
    messageWindowMs,
  }
  ws.on('pong', () => {
    conn.alive = true
    conn.lastFrameAt = Date.now()
  })

  const pingIntervalMs = opts.pingIntervalMs ?? DEFAULT_TUNNEL_PING_INTERVAL_MS
  if (pingIntervalMs > 0) {
    conn.pingTimer = setInterval(() => {
      if (tunnels.get(deviceId) !== conn) {
        clearConnectionTimers(conn)
        return
      }
      // A device that handles one RPC at a time reads no frames, so answers no ping, during a slow
      // call. While an RPC is pending, allow silence up to the RPC timeout plus one interval.
      const busy = conn.pending.size > 0 && Date.now() - conn.lastFrameAt < RPC_TIMEOUT_MS + pingIntervalMs
      if (!conn.alive && !busy) {
        console.warn(`[gateway] tunnel heartbeat missed device=${deviceId}; terminating`)
        unregisterTunnel(deviceId, ws)
        ws.terminate()
        return
      }
      conn.alive = false
      try {
        if (ws.readyState === ws.OPEN) ws.ping()
      } catch {
        unregisterTunnel(deviceId, ws)
        ws.terminate()
      }
    }, pingIntervalMs)
    conn.pingTimer.unref()
  }

  const recheckIntervalMs = opts.recheckIntervalMs ?? DEFAULT_TUNNEL_RECHECK_INTERVAL_MS
  if (opts.recheckAuth && recheckIntervalMs > 0) {
    const recheck = opts.recheckAuth
    conn.recheckTimer = setInterval(() => {
      if (tunnels.get(deviceId) !== conn || conn.rechecking) return
      conn.rechecking = true
      void recheck()
        .then((ok) => {
          if (!ok && tunnels.get(deviceId) === conn) {
            console.warn(`[gateway] tunnel revoked/offboarded device=${deviceId}; closing`)
            unregisterTunnel(deviceId, ws)
            ws.close(4001, 'revoked')
          }
        })
        .catch((err) => {
          console.warn(`[gateway] tunnel revocation re-check failed device=${deviceId}:`, err instanceof Error ? err.message : err)
        })
        .finally(() => {
          conn.rechecking = false
        })
    }, recheckIntervalMs)
    conn.recheckTimer.unref()
  }

  tunnels.set(deviceId, conn)
}

export function unregisterTunnel(deviceId: string, ws: WebSocket): void {
  const conn = tunnels.get(deviceId)
  if (!conn || conn.ws !== ws) return
  clearConnectionTimers(conn)
  for (const [, pending] of conn.pending) {
    clearTimeout(pending.timer)
    pending.reject(new Error('tunnel closed'))
  }
  tunnels.delete(deviceId)
}

export function handleTunnelMessage(deviceId: string, raw: string, now = Date.now(), ws?: WebSocket): void {
  const conn = tunnels.get(deviceId)
  if (!conn || (ws && conn.ws !== ws)) return
  conn.alive = true
  conn.lastFrameAt = now

  let msg: { type?: string; id?: string; body?: string } | undefined
  try {
    msg = JSON.parse(raw) as { type?: string; id?: string; body?: string }
  } catch {
    msg = undefined
  }
  // A reply to an RPC the gateway sent is bounded by what the gateway asked for, so only
  // unsolicited frames (pings, unknown ids, junk) count toward the limit.
  if (msg?.type === 'rpc' && msg.id && typeof msg.body === 'string') {
    const pending = conn.pending.get(msg.id)
    if (pending) {
      clearTimeout(pending.timer)
      conn.pending.delete(msg.id)
      pending.resolve(msg.body)
      return
    }
  }

  if (now >= conn.msgWindowResetAt) {
    conn.msgCount = 0
    conn.msgWindowResetAt = now + conn.messageWindowMs
  }
  conn.msgCount += 1
  if (conn.msgCount > conn.maxMessagesPerWindow) {
    console.warn(`[gateway] tunnel inbound message rate limit exceeded device=${deviceId}; closing`)
    const { ws } = conn
    unregisterTunnel(deviceId, ws)
    ws.close(1008, 'rate_limited')
    return
  }
  if (msg?.type === 'ping') {
    if (conn.ws.readyState === conn.ws.OPEN) {
      conn.ws.send(JSON.stringify({ type: 'pong' }))
    }
  }
}

export function rejectUpgrade(socket: Duplex, response: string): void {
  if (socket.destroyed) return
  if (socket.writable) {
    socket.end(response)
    setTimeout(() => {
      if (!socket.destroyed) socket.destroy()
    }, 1_000).unref()
  } else {
    socket.destroy()
  }
}

export interface TunnelUpgradeDeps {
  isShuttingDown(): boolean
  checkUpgradeIp(req: IncomingMessage): RateVerdict
  verifyToken(token: string): DeviceAccessClaims | null
  verifySession(claims: DeviceAccessClaims, opts?: { acceptRotated?: boolean }): Promise<LiveDeviceSessionResult>
  tunnelOptions?: Omit<RegisterTunnelOptions, 'recheckAuth'>
}

/**
 * Upgrade handler for `/tunnel`: attaches socket and WebSocket error listeners,
 * routes every rejection through `rejectUpgrade`, verifies live device session
 * ownership/revocation, and registers periodic liveness + revocation checks.
 */
export function createTunnelUpgradeHandler(wss: WebSocketServer, deps: TunnelUpgradeDeps) {
  return (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    socket.on('error', () => {
      if (!socket.destroyed) socket.destroy()
    })

    // Once draining, tunnels belong on the new container.
    if (deps.isShuttingDown()) {
      rejectUpgrade(socket, 'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      return
    }
    const url = req.url ?? ''
    if (!url.startsWith('/tunnel')) {
      rejectUpgrade(socket, 'HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      return
    }

    const upgradeVerdict = deps.checkUpgradeIp(req)
    if (!upgradeVerdict.allowed) {
      rejectUpgrade(
        socket,
        `HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${upgradeVerdict.retryAfterSec}\r\nConnection: close\r\n\r\n`,
      )
      return
    }

    const auth = req.headers.authorization
    if (!auth?.startsWith('Bearer ')) {
      rejectUpgrade(socket, 'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }

    const claims = deps.verifyToken(auth.slice('Bearer '.length))
    if (!claims) {
      rejectUpgrade(socket, 'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }

    let upgraded = false
    void (async () => {
      const session = await deps.verifySession(claims)
      if (!session.ok) {
        const statusLine = session.status === 409 ? '409 Conflict' : '401 Unauthorized'
        rejectUpgrade(socket, `HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`)
        return
      }
      const { deviceId } = session

      // The session check is async: shutdown may have started (and swept wss.clients) or socket closed meanwhile.
      if (deps.isShuttingDown()) {
        rejectUpgrade(socket, 'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
        return
      }
      if (socket.destroyed || !socket.writable) return

      upgraded = true
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('error', (err) => {
          console.warn(`[gateway] tunnel socket error device=${deviceId}:`, err.message)
          unregisterTunnel(deviceId, ws)
          ws.terminate()
        })
        registerTunnel(deviceId, ws, {
          ...deps.tunnelOptions,
          recheckAuth: async () => {
            const current = await deps.verifySession(claims, { acceptRotated: true })
            return current.ok && current.deviceId === deviceId
          },
        })
        console.log(`[gateway] tunnel connected device=${deviceId}`)
        ws.on('message', (data) => {
          handleTunnelMessage(deviceId, data.toString(), Date.now(), ws)
        })
        ws.on('close', () => {
          unregisterTunnel(deviceId, ws)
          console.log(`[gateway] tunnel disconnected device=${deviceId}`)
        })
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: 'ready', deviceId }))
        }
      })
    })().catch((err) => {
      console.error('[gateway] tunnel upgrade failed:', err)
      if (!upgraded) {
        rejectUpgrade(socket, 'HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n')
      } else if (!socket.destroyed) {
        socket.destroy()
      }
    })
  }
}

export function tunnelConnectedCount(): number {
  return tunnels.size
}

export function isTunnelConnected(deviceId: string): boolean {
  const conn = tunnels.get(deviceId)
  return conn !== undefined && conn.ws.readyState === conn.ws.OPEN
}

/** Forward stdio JSON-RPC via device tunnel — fail closed when disconnected. */
export async function forwardViaTunnel(
  deviceId: string,
  serverId: string,
  body: Uint8Array,
): Promise<Uint8Array> {
  const conn = tunnels.get(deviceId)
  if (!conn || conn.ws.readyState !== conn.ws.OPEN) {
    throw new Error('tunnel disconnected')
  }

  const id = randomUUID()
  const payload = JSON.stringify({
    type: 'rpc',
    id,
    serverId,
    body: new TextDecoder().decode(body),
  })

  const responseBody = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      conn.pending.delete(id)
      reject(new Error('tunnel rpc timeout'))
    }, RPC_TIMEOUT_MS)
    conn.pending.set(id, { resolve, reject, timer })
    conn.ws.send(payload, (err) => {
      if (err) {
        clearTimeout(timer)
        conn.pending.delete(id)
        reject(err)
      }
    })
  })

  return new TextEncoder().encode(responseBody)
}

export { MAX_STDIO_SERVERS }
