import { Hono } from 'hono'
import { inventorySnapshotToCsv } from '@checkrail-ai/inventory-schema'
import { prisma } from '../db.js'
import { contentDispositionAttachment } from '../lib/safe-download.js'
import { inventorySummary, parseSnapshotPayload } from '../inventory/helpers.js'
import { requireMember, requireProductRole } from '../middleware/session.js'

export const inventory = new Hono()

inventory.use('/v1/inventory/*', requireMember(), requireProductRole('admin'))

inventory.get('/v1/inventory/summary', async (c) => {
  const ctx = c.get('member')
  return c.json(await inventorySummary(ctx.organizationId))
})

inventory.get(
  '/v1/devices/:id/inventory.csv',
  requireMember(),
  requireProductRole('admin'),
  async (c) => {
  const ctx = c.get('member')
  const device = await prisma.device.findFirst({
    where: { id: c.req.param('id'), organizationId: ctx.organizationId },
  })
  if (!device) return c.json({ error: 'not_found' }, 404)

  const latest = await prisma.deviceInventorySnapshot.findFirst({
    where: { deviceId: device.id },
    orderBy: { capturedAt: 'desc' },
  })
  if (!latest) return c.json({ error: 'no_inventory' }, 404)

  const snapshot = parseSnapshotPayload(latest.payload)
  if (!snapshot) return c.json({ error: 'invalid_inventory' }, 500)

  const csv = inventorySnapshotToCsv(snapshot)
  c.header('Content-Type', 'text/csv; charset=utf-8')
  c.header('Content-Disposition', contentDispositionAttachment(device.hostname))
  return c.body(csv)
  },
)
