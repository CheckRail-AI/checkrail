import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { z } from 'zod'

const invocationSchema = z.object({
  mcpServerId: z.string().min(1).max(255),
  toolName: z.string().min(1).max(255),
  startedAt: z.string().datetime(),
  durationMs: z.number().int().min(0),
  status: z.enum(['ok', 'error']),
  errorClass: z.string().max(255).optional(),
  proxyMode: z.enum(['cloud_gateway', 'local_proxy']),
  clientTarget: z.string().max(64).optional(),
  protocolEra: z.string().max(64).optional(),
  protocolVersion: z.string().max(64).optional(),
  route: z.string().max(64).optional(),
  fallbackReason: z.string().max(255).optional(),
})

const batchSchema = z.object({
  events: z.array(invocationSchema).min(1).max(500),
})

describe('invocation event batch schema', () => {
  it('accepts a valid local_proxy batch', () => {
    const parsed = batchSchema.safeParse({
      events: [
        {
          mcpServerId: 'github',
          toolName: 'create_issue',
          startedAt: '2026-06-09T12:00:00.000Z',
          durationMs: 420,
          status: 'ok',
          proxyMode: 'local_proxy',
        },
      ],
    })
    assert.equal(parsed.success, true)
  })

  it('rejects empty batches', () => {
    const parsed = batchSchema.safeParse({ events: [] })
    assert.equal(parsed.success, false)
  })

  it('rejects oversize batches', () => {
    const events = Array.from({ length: 501 }, (_, i) => ({
      mcpServerId: 'github',
      toolName: `tool_${i}`,
      startedAt: '2026-06-09T12:00:00.000Z',
      durationMs: 1,
      status: 'ok' as const,
      proxyMode: 'local_proxy' as const,
    }))
    const parsed = batchSchema.safeParse({ events })
    assert.equal(parsed.success, false)
  })

  it('accepts telemetry metadata fields', () => {
    const parsed = batchSchema.safeParse({
      events: [
        {
          mcpServerId: 'github',
          toolName: 'create_issue',
          startedAt: '2026-06-09T12:00:00.000Z',
          durationMs: 420,
          status: 'ok',
          proxyMode: 'cloud_gateway',
          clientTarget: 'cursor',
          protocolEra: 'modern',
          protocolVersion: '2026-07-28',
          route: 'cloud',
          fallbackReason: 'legacy_stateless_fallback',
        },
      ],
    })
    assert.equal(parsed.success, true)
  })

  it('rejects invalid status values', () => {
    const parsed = batchSchema.safeParse({
      events: [
        {
          mcpServerId: 'github',
          toolName: 'list',
          startedAt: '2026-06-09T12:00:00.000Z',
          durationMs: 10,
          status: 'pending',
          proxyMode: 'local_proxy',
        },
      ],
    })
    assert.equal(parsed.success, false)
  })
})
