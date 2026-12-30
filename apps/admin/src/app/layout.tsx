import type { Metadata } from 'next'
import { headers } from 'next/headers'
import './globals.css'
import { IBM_Plex_Mono, Inter, Outfit } from 'next/font/google'
import { cn, resolveServerApiUrl } from '@/lib/utils'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ThemeProvider } from '@/components/theme-provider'
import { AnalyticsProvider } from '@/components/analytics-provider'

function readPosthogKey(): string | null {
  const raw = (process.env.POSTHOG_KEY ?? process.env.NEXT_PUBLIC_POSTHOG_KEY)?.trim()
  return raw && /^phc_[A-Za-z0-9_-]+$/.test(raw) ? raw : null
}

function readPosthogHost(): string {
  const raw = (process.env.POSTHOG_HOST ?? process.env.NEXT_PUBLIC_POSTHOG_HOST)?.trim()
  if (!raw) return '/ingest'
  if (raw.startsWith('/') && !raw.startsWith('//')) return raw.replace(/\/+$/, '') || '/ingest'
  try {
    const url = new URL(raw)
    if (url.protocol === 'https:') return url.toString().replace(/\/+$/, '')
  } catch {
    // Fall back to the first-party proxy on malformed env input.
  }
  return '/ingest'
}

const outfit = Outfit({ subsets: ['latin'], variable: '--font-heading' })
const inter = Inter({ subsets: ['latin'], variable: '--font-sans' })
const plexMono = IBM_Plex_Mono({ subsets: ['latin'], weight: ['400', '500'], variable: '--font-plex-mono' })

export const metadata: Metadata = {
  title: 'CheckRail',
  description: 'Govern which AI tools act for your members, what they can reach, and what they may do',
  robots: { index: false, follow: false },
}

// ponytail: read API_URL from container env per request (Coolify preview domains)
export const dynamic = 'force-dynamic'

const THEME_BOOTSTRAP = `
try {
  const saved = localStorage.getItem('checkrail-theme') || 'dark';
  const root = document.documentElement;
  let resolved = saved;
  if (saved === 'system') {
    resolved = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  root.classList.add(resolved);
  root.classList.remove(resolved === 'dark' ? 'light' : 'dark');
} catch (e) {}
`.trim()

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const apiUrl = resolveServerApiUrl()
  // GIT_SHA is baked into our images; Coolify sets SOURCE_COMMIT.
  const commit = (process.env.GIT_SHA || process.env.SOURCE_COMMIT || '').slice(0, 7)
  const posthogKey = readPosthogKey()
  const posthogHost = readPosthogHost()
  const nonce = (await headers()).get('x-nonce') ?? undefined

  return (
    <html lang="en" className={cn('font-sans', inter.variable, outfit.variable, plexMono.variable)} suppressHydrationWarning>
      <head>
        <meta name="checkrail-api-url" content={apiUrl} />
        <meta name="checkrail-version" content={`${process.env.APP_VERSION} ${commit}`.trim()} />
        {posthogKey ? <meta name="checkrail-posthog-key" content={posthogKey} /> : null}
        {posthogKey ? <meta name="checkrail-posthog-host" content={posthogHost} /> : null}
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP }} />
      </head>
      <body className="min-h-screen antialiased bg-background text-foreground">
        <ThemeProvider>
          <AnalyticsProvider />
          <TooltipProvider>{children}</TooltipProvider>
        </ThemeProvider>
      </body>
    </html>
  )
}
