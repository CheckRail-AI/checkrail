import { rateLimitByKey } from '../../middleware/rate-limit.js'
import { AiRateLimitedError } from './errors.js'

/**
 * TypeSafe judgments fire from page loads (queue triage, risk signals), so the buckets are wide.
 * ponytail: in-memory fixed window — fine for single-instance v1; upgrade to Redis when API scales out.
 */
export const TYPESAFE_ORG_RATE = { windowMs: 60_000, max: 300 } as const
export const TYPESAFE_MEMBER_RATE = { windowMs: 60_000, max: 120 } as const

export function assertAiRateLimit(orgId: string, memberId: string): void {
  const org = rateLimitByKey({
    key: `ai:typesafe:org:${orgId}`,
    windowMs: TYPESAFE_ORG_RATE.windowMs,
    max: TYPESAFE_ORG_RATE.max,
  })
  if (!org.allowed) throw new AiRateLimitedError(org.retryAfterSec)

  const member = rateLimitByKey({
    key: `ai:typesafe:member:${memberId}`,
    windowMs: TYPESAFE_MEMBER_RATE.windowMs,
    max: TYPESAFE_MEMBER_RATE.max,
  })
  if (!member.allowed) throw new AiRateLimitedError(member.retryAfterSec)
}

/** Test helper — clear buckets between tests. */
export function resetAiRateLimitBucketsForTests(): void {
  rateLimitByKey.buckets.clear()
}
