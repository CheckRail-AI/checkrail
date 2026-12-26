import { randomUUID } from 'node:crypto'
import { prismaBase, prisma } from '../db.js'
import { audit } from './audit.js'
import { CommercialError } from './commercial.js'
import { domainAndParents } from './org-domain.js'

/**
 * Auto-join by verified company domain (ADR-0029). How the sign-in proved the address:
 * an email link proves the inbox; Google counts only when the Workspace of that domain manages
 * the account (its `hd` claim), since anyone can make a personal Google account on a work address.
 */
export type AutoJoinProof = { via: 'email' } | { via: 'google'; hd: unknown }

const domainOf = (email: string) => email.trim().toLowerCase().split('@')[1] ?? ''

/** Whether `proof` covers an address at `verifiedDomain` (exact or a subdomain of it). Pure. */
export function autoJoinProofCovers(email: string, verifiedDomain: string, proof: AutoJoinProof): boolean {
  const covers = (host: string) => host === verifiedDomain || host.endsWith(`.${verifiedDomain}`)
  if (!covers(domainOf(email))) return false
  return proof.via === 'email' || (typeof proof.hd === 'string' && covers(proof.hd.toLowerCase()))
}

/** The org whose verified domain, with auto-join on, covers this sign-in; the most specific domain wins. */
export async function autoJoinOrganization(email: string, proof: AutoJoinProof): Promise<string | null> {
  const host = domainOf(email)
  if (!host) return null
  const parents = domainAndParents(host)
  const [domainRows, legacyRows] = await Promise.all([
    prismaBase.organizationDomain.findMany({
      where: { verifiedDomain: { in: parents }, organization: { settings: { is: { autoJoin: true } } } },
      select: { organizationId: true, verifiedDomain: true },
    }),
    prismaBase.organizationSettings.findMany({
      where: { autoJoin: true, verifiedDomain: { in: parents } },
      select: { organizationId: true, verifiedDomain: true },
    }),
  ])
  const match = [...domainRows, ...legacyRows]
    .filter((c) => c.verifiedDomain && autoJoinProofCovers(email, c.verifiedDomain, proof))
    .sort((a, b) => b.verifiedDomain!.length - a.verifiedDomain!.length)[0]
  return match?.organizationId ?? null
}

/** Google's `hd` claim from the ID token Better Auth stored on the account at sign-in. */
function hostedDomain(idToken: string | null | undefined): unknown {
  const payload = idToken?.split('.')[1]
  if (!payload) return undefined
  try {
    return (JSON.parse(Buffer.from(payload, 'base64url').toString()) as { hd?: unknown }).hd
  } catch {
    return undefined
  }
}

async function googleHostedDomain(userId: string): Promise<unknown> {
  const account = await prismaBase.account.findFirst({ where: { userId, providerId: 'google' }, select: { idToken: true } })
  return hostedDomain(account?.idToken)
}

/**
 * The verified company domain whose Google Workspace already signs a Member in, or null. Same
 * proof as auto-join: a personal Google account on a work address does not count.
 */
export async function googleWorkspaceDomain(organizationId: string, verifiedDomains: string[]): Promise<string | null> {
  if (verifiedDomains.length === 0) return null
  // ponytail: looks at 100 Google accounts, newest sign-in first; one match is enough. Store `hd` if that ever misses.
  const accounts = await prismaBase.account.findMany({
    where: {
      providerId: 'google',
      idToken: { not: null },
      user: {
        members: { some: { organizationId, active: true } },
        OR: verifiedDomains.flatMap((d) => [`@${d}`, `.${d}`]).map((end) => ({ email: { endsWith: end, mode: 'insensitive' as const } })),
      },
    },
    select: { idToken: true, user: { select: { email: true } } },
    orderBy: { updatedAt: 'desc' },
    take: 100,
  })
  for (const a of accounts) {
    const proof: AutoJoinProof = { via: 'google', hd: hostedDomain(a.idToken) }
    const domain = verifiedDomains.find((d) => autoJoinProofCovers(a.user.email, d, proof))
    if (domain) return domain
  }
  return null
}

/**
 * After a Google or email-link sign-in: add the person to the org that auto-joins their domain,
 * as a plain Member, and make it the session's active org. Never re-adds someone an admin
 * deactivated. Never runs for invitation-derived sign-ins or unverified email addresses.
 * A full plan (seat limit) adds nobody; they see "ask your admin".
 */
export async function autoJoinOnSignIn(session: { id: string; userId: string }, via: 'email' | 'google' | 'invitation'): Promise<void> {
  if (via === 'invitation') return
  const user = await prismaBase.user.findUnique({ where: { id: session.userId }, select: { email: true, emailVerified: true } })
  if (!user || !user.emailVerified) return
  const proof: AutoJoinProof = via === 'email' ? { via } : { via, hd: await googleHostedDomain(session.userId) }
  const organizationId = await autoJoinOrganization(user.email, proof)
  if (!organizationId) return
  if (await prismaBase.member.findFirst({ where: { organizationId, userId: session.userId }, select: { id: true } })) return
  try {
    // The extended client checks and locks the seat limit (ADR-0028).
    const member = await prisma.member.create({
      data: { id: randomUUID(), organizationId, userId: session.userId, role: 'member', createdAt: new Date() },
    })
    await prismaBase.session.update({ where: { id: session.id }, data: { activeOrganizationId: organizationId } })
    await audit({
      organizationId,
      actorType: 'system',
      action: 'member.auto_join',
      targetType: 'member',
      targetId: member.id,
      metadata: { via },
    })
  } catch (err) {
    if (!(err instanceof CommercialError)) throw err
    await audit({
      organizationId,
      actorType: 'system',
      action: 'member.auto_join.refused',
      targetType: 'user',
      targetId: session.userId,
      metadata: { via, reason: err.code },
    })
  }
}
