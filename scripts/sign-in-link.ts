/**
 * Print a one-hour, single-use sign-in link for an account (CheckRail has no passwords).
 *
 * The break-glass path for whoever has database access: the first admin of a self-hosted
 * install without email, an admin locked out with no one to issue them a link, or a cloud
 * operator. An address with no account yet gets one when the link is opened, if sign-up
 * rules allow it (first account, an invitation, or self-serve sign-up).
 *
 * Usage (local dev, reads apps/api/.env):
 *   npx tsx scripts/sign-in-link.ts you@example.com
 *
 * Usage (another database, e.g. production):
 *   DATABASE_URL='postgresql://<user>:<pw>@<host>:<port>/<db>?schema=public' \
 *     BETTER_AUTH_URL=https://api.example.com ADMIN_ORIGIN=https://app.example.com \
 *     npx tsx scripts/sign-in-link.ts you@example.com
 */
import { config } from 'dotenv'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// Only fills gaps: an explicit DATABASE_URL in the environment still wins.
config({ path: resolve(root, 'apps/api/.env') })
config({ path: resolve(root, 'deploy/self-hosted/.env') })

const email = process.argv[2]
if (!email) {
  console.error('Usage: npx tsx scripts/sign-in-link.ts <email>')
  process.exit(1)
}

/** Host and database only — never the credentials embedded in DATABASE_URL. */
function describeTarget(url: string | undefined): string {
  if (!url) return '(DATABASE_URL unset)'
  try {
    const u = new URL(url)
    return `${u.hostname}:${u.port || '5432'}${u.pathname}`
  } catch {
    return '(unparseable DATABASE_URL)'
  }
}

async function main() {
  console.log(`[sign-in-link] database ${describeTarget(process.env.DATABASE_URL)}`)
  const { signInLink } = await import('../apps/api/src/lib/onboarding.js')
  const { prismaBase: prisma } = await import('../apps/api/src/db.js')
  console.log(`\nSign-in link for ${email} (works once, for one hour; treat it like a password):\n\n  ${await signInLink(email, 3600)}\n`)
  await prisma.$disconnect()
}

main().catch((err) => {
  console.error(`[sign-in-link] ${err instanceof Error ? err.message : err}`)
  process.exit(1)
})
