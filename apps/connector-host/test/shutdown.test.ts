import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// Coolify replaces a container by sending the old one SIGTERM once the new one is
// healthy, and kills it 30 s later. The server has to exit on its own, even with an
// idle keep-alive connection open (Traefik keeps those), instead of being killed
// with requests in flight.
test('SIGTERM: exits 0 promptly with an idle keep-alive connection open', async (t) => {
  // Below 32768, where Linux starts handing out ports to other tests' connections.
  const port = 20000 + Math.floor(Math.random() * 12000)
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, PORT: String(port), CONNECTOR_HOST_URL: '', CONNECTOR_HOST_SECRET: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const agent = new http.Agent({ keepAlive: true })
  t.after(() => {
    agent.destroy()
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    child.on('exit', (code, signal) => resolve({ code, signal })),
  )
  let stderr = ''
  child.stderr.on('data', (d) => (stderr += d))
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (d) => String(d).includes('listening') && resolve())
    child.on('error', reject)
    void exited.then(({ code, signal }) => reject(new Error(`exited (${code ?? signal}) before listening:\n${stderr}`)))
  })

  const status = await new Promise((resolve, reject) =>
    http.get({ port, path: '/health', agent }, (res) => res.resume().on('end', () => resolve(res.statusCode))).on('error', reject),
  )
  assert.equal(status, 200)

  const start = Date.now()
  child.kill('SIGTERM')
  assert.deepEqual(await exited, { code: 0, signal: null })
  assert.ok(Date.now() - start < 3000, `took ${Date.now() - start} ms to exit`)
})
