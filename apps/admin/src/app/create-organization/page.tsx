'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { apiFetch, ApiError } from '@/lib/api'
import { identifyUser } from '@/lib/analytics'
import { authClient } from '@/lib/auth-client'
import type { MeResponse } from '@/lib/rbac'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { DnsTxtRecord, DOMAIN_VERIFY_ERRORS, formatDomainError } from '@/components/domain-record'
import { ConsentFields, termsTicked } from '@/components/consent'
import { CheckRailLogo } from '@/components/CheckRailLogo'

// ponytail: mirrors the start of FREE_MAIL in apps/api/src/lib/org-domain.ts, only to decide
// whether to prefill the domain field; the API makes the real decision.
const FREE_MAIL = ['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'yahoo.com', 'icloud.com', 'proton.me', 'protonmail.com', 'gmx.de', 'web.de']

const slugify = (s: string) =>
  s.toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').slice(0, 64)

const MESSAGES: Record<string, string> = {
  domain_required: 'Enter your company’s domain, for example acme.com.',
  invalid_domain: 'That doesn’t look like a domain. Use the part after @ in your work email, for example acme.com.',
  free_mail_domain: 'Use your company’s domain, not a personal email provider.',
  slug_taken: 'That organization ID is taken. Pick another.',
  slug_reserved: 'That organization ID is reserved. Pick another.',
  terms_required: 'Accept the Terms of Service first. If you see no box for it, reload this page.',
  email_not_verified: 'Confirm your email first: check your inbox for the link.',
}

/** Self-serve sign-up: name the organization and its company domain, then start the trial. */
export default function CreateOrganizationPage() {
  const [me, setMe] = useState<MeResponse | null>(null)
  const [name, setName] = useState('')
  const [slug, setSlug] = useState('')
  const [slugEdited, setSlugEdited] = useState(false)
  const [domain, setDomain] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [owned, setOwned] = useState<string | null>(null)
  const [requested, setRequested] = useState(false)
  const [resent, setResent] = useState(false)
  const [marketing, setMarketing] = useState(false)
  const [loading, setLoading] = useState(false)
  const [created, setCreated] = useState<{
    domains: { id: string; domain: string; record: { host: string; value: string }; verified: boolean }[]
    trial: boolean
  } | null>(null)
  const [verifyError, setVerifyError] = useState<string | null>(null)
  const [verifying, setVerifying] = useState(false)

  useEffect(() => {
    apiFetch<MeResponse>('/v1/me')
      .then((m) => {
        setMe(m)
        const host = m.user.email.split('@')[1]?.toLowerCase() ?? ''
        if (host && !FREE_MAIL.includes(host)) setDomain(host)
      })
      .catch(() => window.location.assign('/login?next=/create-organization'))
  }, [])

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    const acceptTerms = termsTicked(e.currentTarget as HTMLFormElement)
    setError(null)
    setOwned(null)
    setLoading(true)
    try {
      const res = await apiFetch<{
        organizationId: string
        domain: string
        record: { host: string; value: string }
        domains?: { id: string; domain: string; record: { host: string; value: string } }[]
        trial?: boolean
      }>('/v1/signup/organization', {
        method: 'POST',
        body: JSON.stringify({
          name,
          slug,
          domain,
          ...(me?.consent ? { acceptTerms, ...(marketing ? { marketing } : {}) } : {}),
        }),
      })
      await authClient.organization.setActive({ organizationId: res.organizationId })
      if (me) identifyUser(me.user.id, res.organizationId, res.trial !== false ? 'trial' : 'free')
      // PostHog receives the authoritative server-side organization_created event from apps/api.
      const list = (res.domains && res.domains.length > 0 ? res.domains : [{ id: 'primary', domain: res.domain, record: res.record }]).map(
        (d) => ({ ...d, verified: false }),
      )
      setCreated({ domains: list, trial: res.trial !== false })
      setLoading(false)
    } catch (err) {
      const code = err instanceof ApiError ? err.message : ''
      const errDomain = err instanceof ApiError ? (err.body as { domain?: string } | undefined)?.domain : undefined
      if (code === 'domain_owned') setOwned(errDomain ?? domain)
      else setError(MESSAGES[code] ?? formatDomainError(code, errDomain))
      setLoading(false)
    }
  }

  async function checkDns() {
    if (!created) return
    setVerifyError(null)
    setVerifying(true)
    try {
      const res = await apiFetch<{
        domains?: { id: string; domain: string; verified: boolean; record: { host: string; value: string } | null }[]
        verified?: boolean
        verifiedNow?: string[]
        failed?: { id: string; domain: string; error: string }[]
      }>('/v1/organization-domain/verify', { method: 'POST', body: '{}' })
      const verifiedSet = new Set(res.domains ? res.domains.filter((d) => d.verified).map((d) => d.domain) : res.verified ? created.domains.map((d) => d.domain) : [])
      setCreated({
        ...created,
        domains: created.domains.map((d) => ({ ...d, verified: d.verified || verifiedSet.has(d.domain) })),
      })
      if (res.failed && res.failed.length > 0) {
        const allNotFound = res.failed.every((f) => f.error === 'record_not_found')
        const names = res.failed.map((f) => f.domain).join(', ')
        setVerifyError(
          allNotFound
            ? `Still waiting on DNS TXT records for ${names}. Check again shortly, or continue and finish later in Settings.`
            : `Could not verify ${names}: ${res.failed.map((f) => formatDomainError(f.error, f.domain)).join(' ')}`,
        )
      }
    } catch (err) {
      const code = err instanceof ApiError ? err.message : ''
      const errDomain = err instanceof ApiError ? (err.body as { domain?: string } | undefined)?.domain : undefined
      setVerifyError(
        code === 'record_not_found'
          ? 'The TXT record isn’t visible yet. DNS changes can take a few minutes; check again shortly, or skip for now.'
          : (errDomain ? formatDomainError(code, errDomain) : (DOMAIN_VERIFY_ERRORS[code] ?? 'Could not check the DNS record. Try again.')),
      )
    } finally {
      setVerifying(false)
    }
  }

  async function requestAccess() {
    await apiFetch('/v1/signup/request-access', { method: 'POST', body: JSON.stringify({ domain: owned }) }).catch(() => null)
    setRequested(true)
  }

  async function resend() {
    if (!me) return
    await authClient.sendVerificationEmail({ email: me.user.email, callbackURL: `${window.location.origin}/create-organization` })
    setResent(true)
  }

  const unverified = me && me.user.emailVerified === false
  const allVerified = Boolean(created && created.domains.every((d) => d.verified))
  const pendingCreated = created ? created.domains.filter((d) => !d.verified) : []
  const multipleCreated = Boolean(created && created.domains.length > 1)

  return (
    <div className="relative flex min-h-screen items-center justify-center bg-background px-4 py-8">
      <Card className="relative w-full max-w-md border-border/80 bg-card/60 backdrop-blur-xl">
        <CardHeader className="flex flex-col items-center pb-4">
          <CheckRailLogo variant="stacked" size={110} />
          <CardTitle className="mt-2 font-heading text-2xl font-bold tracking-tight">
            {created ? (multipleCreated ? 'Verify your company domains' : 'Verify your company domain') : 'Name your organization'}
          </CardTitle>
          <CardDescription className="text-center">
            {created
              ? `${created.trial ? '' : 'This organization starts on Free (up to 5 people): the 30-day trial comes with your first organization. '}${
                  multipleCreated
                    ? 'Publish these DNS TXT records to reserve your domains and unlock SSO. You can also skip and finish this from Get started.'
                    : `Publish this DNS TXT record for ${created.domains[0]!.domain} to reserve it and unlock SSO. You can also skip and finish this from Get started.`
                }`
              : 'Your 30-day trial covers up to 200 people. After it, Free covers up to 5.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {created ? (
            allVerified ? (
              <div className="space-y-4 text-sm" role="status">
                <p>
                  <strong>{created.domains.map((d) => d.domain).join(', ')}</strong>{' '}
                  {multipleCreated ? 'are verified for your organization. Nobody else can start an organization for them.' : 'is verified for your organization. Nobody else can start an organization for it.'}
                </p>
                <Button className="w-full font-semibold" onClick={() => window.location.assign('/get-started')}>
                  Continue to Get started
                </Button>
              </div>
            ) : (
              <div className="space-y-4 text-sm">
                {verifyError ? (
                  <Alert variant="destructive">
                    <AlertDescription>{verifyError}</AlertDescription>
                  </Alert>
                ) : null}
                <div className="space-y-3">
                  {created.domains.map((item) => (
                    <div key={item.domain} className="space-y-1.5">
                      {multipleCreated ? (
                        <div className="flex items-center justify-between gap-2">
                          <strong className="font-mono text-xs text-foreground">{item.domain}</strong>
                          <span className={item.verified ? 'badge b-allow' : 'badge b-pend'}>
                            {item.verified ? 'Verified' : 'Pending'}
                          </span>
                        </div>
                      ) : null}
                      {!item.verified ? <DnsTxtRecord host={item.record.host} value={item.record.value} /> : null}
                    </div>
                  ))}
                </div>
                <p className="text-xs text-muted-foreground">
                  Unverified {multipleCreated ? 'domains reserve nothing and lapse' : 'this domain reserves nothing and lapses'} after your 30-day trial.
                </p>
                <div className="flex flex-col gap-2">
                  <Button className="w-full font-semibold" disabled={verifying} onClick={() => void checkDns()}>
                    {verifying ? 'Checking…' : pendingCreated.length > 1 ? 'Verify all DNS records' : 'Check DNS record'}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="w-full"
                    disabled={verifying}
                    onClick={() => window.location.assign('/get-started')}
                  >
                    {created.domains.some((d) => d.verified) ? 'Continue to Get started' : 'Skip for now'}
                  </Button>
                </div>
              </div>
            )
          ) : !me ? (
            <p className="text-sm text-muted-foreground">Loading…</p>
          ) : unverified ? (
            <div className="space-y-3 text-sm" role="status">
              <p>
                Confirm <strong>{me.user.email}</strong> first: the link is in your inbox.
              </p>
              <Button variant="outline" onClick={() => void resend()} disabled={resent}>
                {resent ? 'Sent again' : 'Send the link again'}
              </Button>
            </div>
          ) : owned ? (
            <div className="space-y-3 text-sm" role="status">
              <p>
                An organization for <strong>{owned}</strong> already uses CheckRail and has verified that domain. Ask to join it
                instead of starting a second one.
              </p>
              {requested ? (
                <p className="text-muted-foreground">We&apos;ve asked its admins to invite you.</p>
              ) : (
                <Button onClick={() => void requestAccess()}>Request access</Button>
              )}
              <button type="button" className="block text-xs text-muted-foreground underline underline-offset-4" onClick={() => setOwned(null)}>
                Use a different domain
              </button>
            </div>
          ) : (
            <form onSubmit={(e) => void onSubmit(e)} className="space-y-4">
              {error ? (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              ) : null}
              <div className="space-y-2">
                <Label htmlFor="org-name">Organization name</Label>
                <Input
                  id="org-name"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value)
                    if (!slugEdited) setSlug(slugify(e.target.value))
                  }}
                  required
                  autoFocus
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="org-slug">Organization ID</Label>
                <Input
                  id="org-slug"
                  value={slug}
                  pattern="[a-z0-9-]{2,64}"
                  onChange={(e) => {
                    setSlugEdited(true)
                    setSlug(e.target.value)
                  }}
                  required
                  aria-describedby="org-slug-hint"
                />
                <p id="org-slug-hint" className="text-xs text-muted-foreground">
                  Lowercase letters, digits and hyphens. People type it when they install the CheckRail Agent.
                </p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="org-domain">Company domain(s)</Label>
                <Input
                  id="org-domain"
                  value={domain}
                  placeholder="acme.com, acme.co.uk"
                  onChange={(e) => setDomain(e.target.value)}
                  required
                  aria-describedby="org-domain-hint"
                />
                <p id="org-domain-hint" className="text-xs text-muted-foreground">
                  Enter one domain or separate multiple with commas. Next, you’ll get DNS TXT records to verify ownership (you can skip and finish or add more in Settings).
                </p>
              </div>
              {me.consent ? (
                <ConsentFields forOrganization askMarketing={!me.consent.marketing} marketing={marketing} onMarketing={setMarketing} />
              ) : null}
              <Button type="submit" className="w-full font-semibold" disabled={loading}>
                {loading ? 'Creating…' : 'Create organization'}
              </Button>
            </form>
          )}
          {!created ? (
            <p className="text-center text-xs">
              <Link href={me?.organization ? '/' : '/login'} className="text-muted-foreground underline underline-offset-4">
                {me?.organization ? 'Back to console' : 'Back to sign in'}
              </Link>
            </p>
          ) : null}
        </CardContent>
      </Card>
    </div>
  )
}
