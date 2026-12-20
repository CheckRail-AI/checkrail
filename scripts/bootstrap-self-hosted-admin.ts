/**
 * Attach the first org admin on a self-hosted install.
 *
 * API boot creates the Organization (from CHECKRAIL_ORG_SLUG); this links an existing User (after sign-up)
 * as owner + product admin for that org.
 *
 * Usage:
 *   npx tsx scripts/bootstrap-self-hosted-admin.ts admin@customer.com
 */
import { config } from 'dotenv'
import { randomUUID } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
config({ path: resolve(root, 'apps/api/.env') })
config({ path: resolve(root, 'deploy/self-hosted/.env') })

const email = process.argv[2]
if (!email) {
  console.error('Usage: npx tsx scripts/bootstrap-self-hosted-admin.ts <email>')
  process.exit(1)
}

async function main() {
  const { prismaBase: prisma } = await import('../apps/api/src/db.js')

  const commercial = await prisma.organizationCommercial.findFirst({
    where: { deploymentMode: 'self_hosted' },
  })
  if (!commercial) {
    throw new Error('No self_hosted OrganizationCommercial row — start the API once with CHECKRAIL_ORG_SLUG set')
  }

  const user = await prisma.user.findUnique({ where: { email } })
  if (!user) {
    throw new Error(`User ${email} not found — sign in at the admin console /login first, or open a link from scripts/sign-in-link.ts`)
  }

  const existing = await prisma.member.findFirst({
    where: { organizationId: commercial.organizationId, userId: user.id },
  })
  if (existing) {
    console.log(`[bootstrap] ${email} already a member of org ${commercial.organizationId}`)
    return
  }

  const memberId = randomUUID()
  await prisma.member.create({
    data: {
      id: memberId,
      organizationId: commercial.organizationId,
      userId: user.id,
      role: 'owner',
      createdAt: new Date(),
      active: true,
    },
  })

  await prisma.productRoleAssignment.create({
    data: {
      organizationId: commercial.organizationId,
      memberId,
      role: 'admin',
    },
  })

  const org = await prisma.organization.findUnique({ where: { id: commercial.organizationId } })
  console.log(`[bootstrap] ${email} is owner of org slug "${org?.slug}" (${commercial.organizationId})`)
  await prisma.$disconnect()
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
