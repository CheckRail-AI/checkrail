'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { SettingsHeader } from '@/components/section-nav'
import { DnsTxtRecord, DOMAIN_VERIFY_ERRORS, formatDomainError } from '@/components/domain-record'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { apiFetch, ApiError } from '@/lib/api'
import { useRbacGuard } from '@/lib/use-rbac-guard'

type OrgDomain = {
  id: string
  domain: string
  verified: boolean
  verifiedAt: string | null
  record: { host: string; value: string } | null
}

type DomainState = {
  domains: OrgDomain[]
  domain: string | null
  verified: boolean
  allVerified: boolean
  autoJoin: boolean
  record: { host: string; value: string } | null
}

type VerifyFailure = {
  id: string
  domain: string
  error: string
}

type VerifyResponse = DomainState & {
  verifiedNow?: string[]
  failed?: VerifyFailure[]
}

type ApiErrorBody = {
  error?: string
  domain?: string
  failed?: VerifyFailure[]
}

export default function DomainsSettingsPage() {
  const { allowed, loading } = useRbacGuard('admin')
  const [state, setState] = useState<DomainState | null>(null)
  const [draft, setDraft] = useState('')
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null)

  useEffect(() => {
    if (!allowed) return
    apiFetch<DomainState>('/v1/organization-domain')
      .then(setState)
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load domain settings'))
  }, [allowed])

  const busy = busyAction !== null

  function extractError(err: unknown): { code: string; domain?: string; failed?: VerifyFailure[] } {
    if (err instanceof ApiError) {
      const body = (err.body ?? {}) as ApiErrorBody
      return { code: err.message, domain: body.domain, failed: body.failed }
    }
    return { code: '' }
  }

  async function addDomains(e: React.FormEvent) {
    e.preventDefault()
    if (!draft.trim()) return
    setError(null)
    setMessage(null)
    setBusyAction('add')
    try {
      const prevCount = state?.domains.length ?? 0
      const next = await apiFetch<DomainState>('/v1/organization-domain', {
        method: 'POST',
        body: JSON.stringify({ domain: draft }),
      })
      const added = Math.max(1, next.domains.length - prevCount)
      setState(next)
      setDraft('')
      setMessage(
        added > 1
          ? `${added} domains added. Publish the DNS TXT records below, then verify them.`
          : 'Domain added. Publish the DNS TXT record below, then check it.',
      )
      window.dispatchEvent(new Event('checkrail:onboarding-changed'))
    } catch (err) {
      const { code, domain } = extractError(err)
      setError(formatDomainError(code, domain))
    } finally {
      setBusyAction(null)
    }
  }

  async function verifyDomains(domainId?: string) {
    setError(null)
    setMessage(null)
    setBusyAction(domainId ? `verify:${domainId}` : 'verify:all')
    if (domainId) {
      setRowErrors((prev) => {
        const next = { ...prev }
        delete next[domainId]
        return next
      })
    } else {
      setRowErrors({})
    }
    try {
      const next = await apiFetch<VerifyResponse>('/v1/organization-domain/verify', {
        method: 'POST',
        body: JSON.stringify(domainId ? { domainId } : {}),
      })
      setState(next)
      const verifiedNow = next.verifiedNow ?? []
      const failed = next.failed ?? []
      if (failed.length > 0) {
        const nextRowErrors: Record<string, string> = {}
        for (const f of failed) {
          nextRowErrors[f.id] = DOMAIN_VERIFY_ERRORS[f.error] ?? 'Could not verify this domain yet.'
        }
        setRowErrors((prev) => ({ ...prev, ...nextRowErrors }))
      }
      if (verifiedNow.length > 0 && failed.length > 0) {
        const allNotFound = failed.every((f) => f.error === 'record_not_found')
        setMessage(
          allNotFound
            ? `Verified ${verifiedNow.join(', ')}. ${failed.length} ${failed.length === 1 ? 'domain is' : 'domains are'} still waiting on DNS.`
            : `Verified ${verifiedNow.join(', ')}. ${failed.length} ${failed.length === 1 ? 'domain' : 'domains'} could not be verified — see details below.`,
        )
      } else if (verifiedNow.length === 1) {
        setMessage(`${verifiedNow[0]} verified.`)
      } else if (verifiedNow.length > 1) {
        setMessage(`Verified all ${verifiedNow.length} domains: ${verifiedNow.join(', ')}.`)
      } else {
        setMessage('All domains are verified.')
      }
      window.dispatchEvent(new Event('checkrail:onboarding-changed'))
    } catch (err) {
      const { code, domain, failed } = extractError(err)
      if (failed && failed.length > 0) {
        const nextRowErrors: Record<string, string> = {}
        for (const f of failed) {
          nextRowErrors[f.id] = DOMAIN_VERIFY_ERRORS[f.error] ?? 'Could not verify this domain yet.'
        }
        setRowErrors((prev) => ({ ...prev, ...nextRowErrors }))
        if (failed.length > 1) {
          const allNotFound = failed.every((f) => f.error === 'record_not_found')
          setError(
            allNotFound
              ? `None of the ${failed.length} pending DNS TXT records are visible yet. DNS changes can take a few minutes; check again shortly.`
              : `${failed.length} domains could not be verified. See the details on each domain below.`,
          )
        } else {
          setError(formatDomainError(failed[0]!.error, failed[0]!.domain))
        }
      } else {
        setError(formatDomainError(code, domain))
      }
    } finally {
      setBusyAction(null)
    }
  }

  async function removeDomain(item: OrgDomain) {
    setError(null)
    setMessage(null)
    setBusyAction(`remove:${item.id}`)
    try {
      const next = await apiFetch<DomainState>(`/v1/organization-domain/${encodeURIComponent(item.id)}`, {
        method: 'DELETE',
      })
      setState(next)
      setConfirmRemoveId(null)
      setRowErrors((prev) => {
        const copy = { ...prev }
        delete copy[item.id]
        return copy
      })
      setMessage(`Removed ${item.domain}.`)
      window.dispatchEvent(new Event('checkrail:onboarding-changed'))
    } catch (err) {
      const { code, domain } = extractError(err)
      setError(formatDomainError(code, domain))
    } finally {
      setBusyAction(null)
    }
  }

  async function toggleAutoJoin(enabled: boolean) {
    setError(null)
    setMessage(null)
    setBusyAction('auto-join')
    try {
      const next = await apiFetch<DomainState>('/v1/organization-domain/auto-join', {
        method: 'PUT',
        body: JSON.stringify({ enabled }),
      })
      setState(next)
      setMessage(enabled ? 'Auto-join enabled.' : 'Auto-join disabled.')
    } catch (err) {
      const { code, domain } = extractError(err)
      setError(formatDomainError(code, domain))
    } finally {
      setBusyAction(null)
    }
  }

  if (loading || !allowed) return null

  const domains = state?.domains ?? []
  const verifiedDomains = domains.filter((d) => d.verified)
  const pendingDomains = domains.filter((d) => !d.verified)
  const hasMultipleInput = /[\n,;]/.test(draft)

  return (
    <div className="space-y-6">
      <SettingsHeader description="Verify ownership of your company domains and control automatic member sign-up." />

      {message ? (
        <Alert>
          <AlertDescription>{message}</AlertDescription>
        </Alert>
      ) : null}
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {!state ? (
        <Skeleton className="h-44 w-full" />
      ) : (
        <>
          <Card id="company-domain">
            <CardHeader>
              <CardTitle className="text-base">Company domains</CardTitle>
              <CardAction>
                <div className="flex flex-wrap items-center gap-2">
                  {verifiedDomains.length > 0 ? (
                    <span className="badge b-allow">
                      {verifiedDomains.length} verified
                    </span>
                  ) : null}
                  {pendingDomains.length > 0 ? (
                    <span className="badge b-pend">
                      {pendingDomains.length} pending
                    </span>
                  ) : null}
                  {domains.length === 0 ? <span className="badge">None added</span> : null}
                </div>
              </CardAction>
            </CardHeader>
            <CardContent className="space-y-4 text-sm">
              <form className="space-y-1.5" onSubmit={(e) => void addDomains(e)}>
                <Label htmlFor="company-domain-input">Add domain</Label>
                <div className="flex flex-wrap items-center gap-3">
                  <Input
                    id="company-domain-input"
                    name="domain"
                    className="min-w-[260px] flex-1"
                    placeholder="acme.com, acme.co.uk"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    aria-describedby="company-domain-hint"
                    required
                  />
                  <Button type="submit" disabled={busy}>
                    {busyAction === 'add' ? 'Adding…' : hasMultipleInput ? 'Add domains' : 'Add domain'}
                  </Button>
                </div>
                <p id="company-domain-hint" className="m-0 text-xs text-muted-foreground">
                  Enter one domain or a comma-separated list to add multiple domains at once.
                </p>
              </form>

              {pendingDomains.length >= 2 ? (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-secondary/30 px-4 py-3">
                  <p className="m-0 text-muted-foreground">
                    <strong className="text-foreground">{pendingDomains.length} domains</strong> are waiting for DNS TXT verification.
                  </p>
                  <Button type="button" size="sm" disabled={busy} onClick={() => void verifyDomains()}>
                    {busyAction === 'verify:all' ? 'Checking all…' : 'Verify all'}
                  </Button>
                </div>
              ) : null}

              {domains.length > 0 ? (
                <ul className="m-0 list-none space-y-3 p-0">
                  {domains.map((item) => {
                    const isVerifying = busyAction === `verify:${item.id}` || busyAction === 'verify:all'
                    const isRemoving = busyAction === `remove:${item.id}`
                    const confirming = confirmRemoveId === item.id
                    return (
                      <li key={item.id} className="space-y-3 rounded-lg border border-border p-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <strong className="font-mono text-sm text-foreground">{item.domain}</strong>
                            <span className={item.verified ? 'badge b-allow' : 'badge b-pend'}>
                              {item.verified ? 'Verified' : 'Pending DNS check'}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            {!item.verified ? (
                              <Button
                                type="button"
                                size="sm"
                                disabled={busy}
                                onClick={() => void verifyDomains(item.id)}
                              >
                                {isVerifying ? 'Checking…' : 'Check DNS record'}
                              </Button>
                            ) : null}
                            {confirming ? (
                              <>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="destructive"
                                  disabled={busy}
                                  onClick={() => void removeDomain(item)}
                                >
                                  {isRemoving ? 'Removing…' : 'Confirm remove'}
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  disabled={busy}
                                  onClick={() => setConfirmRemoveId(null)}
                                >
                                  Cancel
                                </Button>
                              </>
                            ) : (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={busy}
                                onClick={() => {
                                  if (item.verified) setConfirmRemoveId(item.id)
                                  else void removeDomain(item)
                                }}
                              >
                                {isRemoving ? 'Removing…' : 'Remove'}
                              </Button>
                            )}
                          </div>
                        </div>

                        {confirming ? (
                          <p className="m-0 text-xs text-muted-foreground">
                            Removing a verified domain releases it so another organization could claim it, and stops colleague auto-join for{' '}
                            <strong>{item.domain}</strong>.
                          </p>
                        ) : item.verified ? (
                          <p className="m-0 text-muted-foreground">
                            Verified for this organization. Nobody else can claim it or start a second organization for it.
                          </p>
                        ) : item.record ? (
                          <div className="space-y-2">
                            <p className="m-0 text-muted-foreground">
                              Not verified yet, so it reserves nothing and lapses after 30 days. Publish this DNS TXT record, then check it:
                            </p>
                            {rowErrors[item.id] ? (
                              <p className="m-0 text-xs text-denied" role="alert">
                                {rowErrors[item.id]}
                              </p>
                            ) : null}
                            <DnsTxtRecord host={item.record.host} value={item.record.value} />
                          </div>
                        ) : null}
                      </li>
                    )
                  })}
                </ul>
              ) : null}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Colleague auto-join</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4 text-sm">
              <div className="flex items-start justify-between gap-4 rounded-lg border border-border p-4">
                <div className="space-y-1">
                  <Label htmlFor="auto-join">
                    {verifiedDomains.length === 1
                      ? `Let anyone at ${verifiedDomains[0]!.domain} join`
                      : verifiedDomains.length > 1
                        ? `Let anyone at your ${verifiedDomains.length} verified domains join`
                        : 'Let colleagues with a verified company email join'}
                  </Label>
                  <p className="m-0 text-muted-foreground">
                    People who sign in with an emailed link, or a Google account managed by your Google Workspace, join as Members without an invite. Each takes a seat; when the plan is full, they&apos;re told to ask you. Turning this off doesn&apos;t remove anyone.
                  </p>
                  {verifiedDomains.length > 1 ? (
                    <p className="m-0 pt-1 text-xs text-muted-foreground">
                      Covered domains: <span className="font-mono text-foreground">{verifiedDomains.map((d) => d.domain).join(', ')}</span>
                    </p>
                  ) : null}
                  {verifiedDomains.length === 0 ? (
                    <p className="m-0 pt-1 text-xs text-muted-foreground">
                      Verify at least one company domain above to turn on auto-join.
                    </p>
                  ) : null}
                </div>
                <Switch
                  id="auto-join"
                  checked={state.autoJoin}
                  disabled={verifiedDomains.length === 0 || busy}
                  onCheckedChange={(enabled) => void toggleAutoJoin(enabled)}
                />
              </div>
              <p className="m-0 text-xs text-muted-foreground">
                Require everyone on your domain to sign in through Okta, Microsoft Entra ID, or Google Workspace OIDC?{' '}
                <Link href="/settings/sso" className="underline">
                  Configure SSO →
                </Link>
              </p>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  )
}
