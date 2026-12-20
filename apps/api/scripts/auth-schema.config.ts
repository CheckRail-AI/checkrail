// Used only by `@better-auth/cli generate` to emit Prisma models for the
// Better Auth managed tables. Mirrors the plugin set in src/auth.ts but
// avoids importing the (possibly not yet generated) Prisma client.
import { betterAuth } from 'better-auth'
import { prismaAdapter } from 'better-auth/adapters/prisma'
import { organization } from 'better-auth/plugins'
import { sso } from '@better-auth/sso'

export const auth = betterAuth({
  database: prismaAdapter({} as never, { provider: 'postgresql' }),
  plugins: [
    organization({
      teams: { enabled: true },
    }),
    sso(),
  ],
})
