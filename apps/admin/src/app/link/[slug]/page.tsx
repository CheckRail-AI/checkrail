'use client'

import { CheckRailLogo } from '@/components/CheckRailLogo'
import Link from 'next/link'
import { useEffect, useState } from 'react'
import { useParams, useSearchParams } from 'next/navigation'
import { VendorLogo } from '@/components/connectors/vendor-logo'
import { apiFetch, ApiError } from '@/lib/api'
import { getApiUrl } from '@/lib/utils'

interface LinkRow {
  serverId: string
  displayName: string
  configured: boolean
  linked: boolean
}

const ERRORS: Record<string, string> = {
  not_configured: 'Your admin has not set this connector up for linking yet.',
  not_assigned: 'This connector is not assigned to you.',
  provider_denied: 'Linking was cancelled.',
  link_failed: 'The service did not accept the link. Try again, or ask your admin.',
}

/**
 * Just-in-time link page: where a "link your account" tool error sends a
 * Member. One connector, one button, then back to the AI tool. No dashboard, and
 * no token in the URL (ADR-0020 §4).
 */
export default function LinkPage() {
  const { slug } = useParams<{ slug: string }>()
  const params = useSearchParams()
  const [row, setRow] = useState<LinkRow | null | undefined>(undefined)
  const [enabled, setEnabled] = useState(true)
  const [org, setOrg] = useState<string | null>(null)
  const [summary, setSummary] = useState<string | null>(null)
  const [icon, setIcon] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(params.get('error') ? (ERRORS[params.get('error')!] ?? 'Linking failed.') : null)
  const linked = params.get('linked') === '1'

  useEffect(() => {
    apiFetch<{ enabled: boolean; servers: LinkRow[] }>('/v1/me/linked-accounts')
      .then((data) => {
        setEnabled(data.enabled)
        setRow(data.servers.find((s) => s.serverId === slug) ?? null)
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) {
          const search = params.toString()
          window.location.replace(`/login?next=${encodeURIComponent(`/link/${slug}${search ? `?${search}` : ''}`)}`)
          return
        }
        setError(e instanceof Error ? e.message : 'Failed to load')
        setRow(null)
      })
    // The org's name and what this connector may do for me, for the copy.
    apiFetch<{ orgName: string; connectors: { slug: string; summary: string; icon?: string | null }[] }>('/v1/me/access')
      .then((a) => {
        const c = a.connectors.find((c) => c.slug === slug)
        setOrg(a.orgName)
        setSummary(c?.summary ?? null)
        setIcon(c?.icon ?? null)
      })
      .catch(() => undefined)
  }, [params, slug])

  const name = row?.displayName ?? slug
  const done = linked || row?.linked
  return (
    <div className="ds-page flex min-h-screen flex-col items-center gap-5 bg-background px-4 py-[72px]">
      <div className="flex items-center gap-2.5">
        <CheckRailLogo variant="icon" size={28} className="shrink-0" />
        <span className="font-semibold">{org ?? 'CheckRail'}</span>
        {org ? <span className="text-muted-foreground">· secured by CheckRail</span> : null}
      </div>

      {row === undefined ? (
        <div className="card h-64 w-full max-w-[520px] animate-pulse" aria-label="Loading" />
      ) : done ? (
        <main className="flex w-full max-w-[520px] flex-col gap-4 rounded-2xl border border-allowed-line bg-card px-8 py-9">
          <span className="badge b-key self-start">linked</span>
          <h1 className="m-0 text-[26px] leading-[34px] font-bold">Done. Go back to your AI tool and try again.</h1>
          <p className="m-0 text-muted-foreground">
            You can close this tab. Your AI tool can now use {name} as you
            {summary && summary !== 'All tools allowed' ? ` — with ${org ?? 'your organization'}’s rules: ${summary.charAt(0).toLowerCase()}${summary.slice(1)}.` : '.'}
          </p>
        </main>
      ) : (
        <main className="flex w-full max-w-[520px] flex-col gap-5 rounded-2xl border border-credential-line bg-card px-8 py-9">
          <VendorLogo name={name} icon={icon} className="logo logo-xl" />
          <div className="flex flex-col gap-2">
            <h1 className="m-0 text-[26px] leading-[34px] font-bold tracking-[-0.01em]">Link {name} to continue</h1>
            <p className="m-0 text-muted-foreground">
              Your AI tool needs your {name} account for that. {org ?? 'Your organization'} uses your own account, so the AI tool can only do what you can.
            </p>
          </div>
          {error ? <p className="m-0 text-denied">{error}</p> : null}
          {!enabled ? (
            <p className="m-0">Account linking is not enabled on this deployment. Ask your admin.</p>
          ) : !row ? (
            <p className="m-0">{ERRORS.not_assigned}</p>
          ) : !row.configured ? (
            <p className="m-0">{ERRORS.not_configured}</p>
          ) : (
            <button
              type="button"
              className="btn btn-xl btn-key-solid"
              onClick={() => {
                // A top-level navigation: the provider's consent page must not run in a frame.
                window.location.href = `${getApiUrl()}/v1/linked-accounts/${encodeURIComponent(slug)}/authorize`
              }}
            >
              Link {name}
            </button>
          )}
          <span className="text-[13px] text-muted-foreground">
            You’ll sign in at {name}. CheckRail keeps the account encrypted; your AI tool never sees it. You can unlink it any time on{' '}
            <Link href="/me/access">My access</Link>.
          </span>
        </main>
      )}
    </div>
  )
}
