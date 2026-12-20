import { NextResponse } from 'next/server'

// Never prerendered: the healthcheck must reflect the running container, not
// a value baked at build time.
export const dynamic = 'force-dynamic'

/** Liveness probe for the container HEALTHCHECK — gates Coolify rolling updates. */
export function GET() {
  return NextResponse.json({ status: 'ok' })
}
