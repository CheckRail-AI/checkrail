import { prisma } from '../db.js'
import { env } from '../env.js'

/** The "Last updated" date of https://checkrail.ai/terms. Change it with that page. */
export const TERMS_VERSION = '2026-12-30'
/** The wording next to the box (apps/admin/src/components/consent.tsx). Change it with that text. */
export const MARKETING_VERSION = '2026-12-30'

/**
 * Only the hosted service has our Terms: self-hosted installs run under the open-source license.
 * Dev open sign-up is exempt too, so the seed, smoke and E2E scripts keep working.
 */
export const consentRequired = () => env.deploymentMode === 'cloud' && !env.openSignup

export interface ConsentState {
  /** Ask before showing the console. */
  termsRequired: boolean
  marketing: boolean
}

/**
 * Null where nothing is asked. An owner accepts for their organization, so once per organization;
 * anyone else once. Someone in no organization yet accepts when they create one.
 */
export async function consentState(userId: string, member: { organizationId: string; orgRole: string } | null): Promise<ConsentState | null> {
  if (!consentRequired()) return null
  const [terms, marketing] = await Promise.all([
    member
      ? prisma.userConsent.findFirst({
          where: { userId, kind: 'terms', granted: true, ...(member.orgRole === 'owner' ? { organizationId: member.organizationId } : {}) },
          select: { id: true },
        })
      : null,
    prisma.userConsent.findFirst({
      where: { userId, kind: 'marketing_email' },
      // Of two answers in the same millisecond, the refusal counts.
      orderBy: [{ createdAt: 'desc' }, { granted: 'asc' }],
      select: { granted: true },
    }),
  ])
  return { termsRequired: member !== null && !terms, marketing: marketing?.granted === true }
}

export async function recordConsent(userId: string, given: { terms?: { organizationId: string | null }; marketing?: boolean }): Promise<void> {
  await prisma.userConsent.createMany({
    data: [
      ...(given.terms ? [{ userId, kind: 'terms', granted: true, version: TERMS_VERSION, organizationId: given.terms.organizationId }] : []),
      ...(given.marketing === undefined ? [] : [{ userId, kind: 'marketing_email', granted: given.marketing, version: MARKETING_VERSION }]),
    ],
  })
}
