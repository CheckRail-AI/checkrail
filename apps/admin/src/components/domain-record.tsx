'use client'

import { useState } from 'react'
import { Button } from '@/components/ui/button'

export const DOMAIN_VERIFY_ERRORS: Record<string, string> = {
  invalid_domain: 'That doesn’t look like a domain, for example acme.com.',
  free_mail_domain: 'Use your company’s domain, not a personal email provider.',
  domain_owned: 'Another organization has already verified this domain.',
  domain_exists: 'This domain is already added to your organization.',
  too_many_domains: 'This organization has reached the maximum number of domains.',
  record_not_found: 'The TXT record isn’t visible yet. DNS changes can take a few minutes; check again shortly.',
  already_verified: 'This organization’s domain is verified. Contact CheckRail support to change it.',
}

export function formatDomainError(code: string, domain?: string): string {
  const base = DOMAIN_VERIFY_ERRORS[code] ?? 'Something went wrong. Try again.'
  return domain && code in DOMAIN_VERIFY_ERRORS ? `${domain}: ${base}` : base
}

function CopyField({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="flex items-start justify-between gap-2">
      <div className="min-w-0">
        <dt className="text-muted-foreground">{label}</dt>
        <dd className="break-all">{value}</dd>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 shrink-0 px-2 font-sans text-xs"
        aria-label={`Copy ${label.toLowerCase()}`}
        onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true))}
      >
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  )
}

/** DNS TXT record box shared by sign-up, Get started, and Settings → Organization. */
export function DnsTxtRecord({ host, value }: { host: string; value: string }) {
  return (
    <dl className="grid gap-2 rounded-md border border-border bg-secondary/40 p-3 font-mono text-xs">
      <CopyField label="Host" value={host} />
      <CopyField label="Value" value={value} />
    </dl>
  )
}
