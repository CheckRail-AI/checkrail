import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import { createShutdown } from '../src/shutdown.js'

// A gateway stand-in: an HTTP server whose upgrades join a noServer
// WebSocketServer, as in src/index.ts, minus the device-token check.
async function gateway(t: TestContext, options?: Parameters<typeof createShutdown>[3]) {
  const server = createServer((_req, res) => res.end('ok'))
  const wss = new WebSocketServer({ noServer: true })
  const exits: number[] = []
  let exited!: (code: number) => void
  const done = new Promise<number>((resolve) => (exited = resolve))
  const { shutdown, isShuttingDown } = createShutdown(server, wss, (code) => {
    exits.push(code)
    exited(code)
  }, options)
  server.on('upgrade', (req, socket, head) => {
    if (isShuttingDown()) return void socket.destroy()
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    for (const ws of wss.clients) ws.terminate()
    server.closeAllConnections()
    server.close()
  })
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/tunnel`
  return { url, exits, done, shutdown }
}

function connect(url: string) {
  const ws = new WebSocket(url)
  return new Promise<WebSocket>((resolve, reject) => ws.once('open', () => resolve(ws)).once('error', reject))
}

// A half-open peer (a sleeping laptop) never reads the close frame, so never answers it.
function goSilent(ws: WebSocket) {
  ;(ws as unknown as { _socket: { pause(): void } })._socket.pause()
}

test('shutdown: tunnels get close code 1012, then the server closes and done(0) runs', async (t) => {
  const g = await gateway(t)
  const client = await connect(g.url)
  const closed = new Promise<number>((resolve) => client.once('close', (code) => resolve(code)))

  g.shutdown()
  assert.equal(await closed, 1012)
  assert.equal(await g.done, 0)
  assert.deepEqual(g.exits, [0])
})

test('shutdown: a second signal (SIGTERM then SIGINT) does not end the drain early either', async (t) => {
  const g = await gateway(t, { graceMs: 60_000, deadlineMs: 60_000 })
  goSilent(await connect(g.url)) // keeps the drain open

  g.shutdown()
  g.shutdown()
  const early = await Promise.race([g.done.then(() => true), new Promise((r) => setTimeout(() => r(false), 300))])
  assert.equal(early, false, 'done ran while a tunnel was still open')
})

test('shutdown: a tunnel that never answers the close is terminated after the grace period', async (t) => {
  const g = await gateway(t, { graceMs: 200 })
  goSilent(await connect(g.url))

  const start = Date.now()
  g.shutdown()
  assert.equal(await g.done, 0)
  assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms`)
})

test('shutdown: the deadline exits 1 when connections never drain', async (t) => {
  const g = await gateway(t, { graceMs: 60_000, deadlineMs: 200 })
  goSilent(await connect(g.url))

  g.shutdown()
  assert.equal(await g.done, 1)
  assert.deepEqual(g.exits, [1])
})
