import { SignJWT } from 'jose'
import { env } from '../env.js'
import { randomOAuthSecret } from './mcp-oauth.js'
import { getMcpSigningKey } from './mcp-signing.js'

/** Gateway path for "Test with your account"; the token's audience is this URL on the gateway's public origin. */
export const CONNECTOR_TEST_PATH = '/internal/connectors/test'
/** Must match the gateway's INTERNAL_TOKEN_TYP: never an access token, so neither can stand in for the other. */
const INTERNAL_TOKEN_TYP = 'checkrail-internal+jwt'

/**
 * A 60-second token that lets the gateway run one connector test as one Member.
 * Signed with the MCP AS key the gateway already trusts (JWKS), with its own
 * `typ` and an audience bound to the test path.
 */
export async function connectorTestToken(input: { organizationId: string; memberId: string; slug: string }): Promise<string> {
  if (!env.gatewayUrl) throw new Error('GATEWAY_URL is not set')
  return new SignJWT({ org: input.organizationId, cid: input.slug })
    .setProtectedHeader({ alg: 'ES256', kid: env.mcpOauthKid, typ: INTERNAL_TOKEN_TYP })
    .setIssuer(env.mcpOauthIssuer)
    .setSubject(input.memberId)
    .setAudience(`${env.gatewayUrl}${CONNECTOR_TEST_PATH}`)
    .setIssuedAt()
    .setJti(randomOAuthSecret(16))
    .setExpirationTime('60s')
    .sign(await getMcpSigningKey())
}
