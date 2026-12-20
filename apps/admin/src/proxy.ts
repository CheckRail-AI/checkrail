import { NextResponse, type NextRequest } from 'next/server'
import {
  buildAdminCsp,
  generateCspNonce,
  HSTS_HEADER,
  isHttpsRequest,
  PERMISSIONS_POLICY,
  referrerPolicyForPath,
  resolvePosthogConnectOrigin,
} from '@/lib/security-headers'
import { resolveServerApiUrl } from '@/lib/utils'

export function proxy(request: NextRequest) {
  const nonce = generateCspNonce()
  const isDev = process.env.NODE_ENV === 'development'
  const apiOrigin = new URL(resolveServerApiUrl()).origin
  const posthogOrigin = resolvePosthogConnectOrigin()
  const isHttps = isHttpsRequest(request.nextUrl.protocol, request.headers)
  const upgradeInsecure = !isDev && isHttps && apiOrigin.startsWith('https://')

  const csp = buildAdminCsp({
    nonce,
    apiOrigin,
    posthogOrigin,
    isDev,
    upgradeInsecure,
  })

  // Pass nonce and CSP on the incoming request headers so Next.js SSR attaches
  // the nonce automatically to framework/page scripts and RootLayout reads x-nonce.
  const requestHeaders = new Headers(request.headers)
  requestHeaders.set('x-nonce', nonce)
  requestHeaders.set('Content-Security-Policy', csp)

  const response = NextResponse.next({
    request: { headers: requestHeaders },
  })
  response.headers.set('Content-Security-Policy', csp)
  response.headers.set('X-Frame-Options', 'DENY')
  response.headers.set('X-Content-Type-Options', 'nosniff')
  response.headers.set('Referrer-Policy', referrerPolicyForPath(request.nextUrl.pathname))
  response.headers.set('Permissions-Policy', PERMISSIONS_POLICY)
  if (!isDev && isHttps) {
    response.headers.set('Strict-Transport-Security', HSTS_HEADER)
  }
  return response
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|ingest(?:/|$)|favicon.ico).*)'],
}
