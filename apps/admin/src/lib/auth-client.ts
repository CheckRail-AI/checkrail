import { createAuthClient } from 'better-auth/react'
import { magicLinkClient, organizationClient } from 'better-auth/client/plugins'
import { getApiUrl } from './utils'

export const authClient = createAuthClient({
  baseURL: getApiUrl(),
  plugins: [organizationClient(), magicLinkClient()],
})
