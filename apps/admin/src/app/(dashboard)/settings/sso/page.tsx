'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { SettingsHeader } from '@/components/section-nav'
import { CopyField } from '@/components/connectors/sign-in-setup'
import { apiFetch, ApiError } from '@/lib/api'
import { getApiUrl } from '@/lib/utils'
import { useSession } from '@/lib/session'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'

interface SsoProvider {
  id: string
  providerId: string
  domain: string
  issuer: string
  /** False or null: the domain's DNS record is not checked yet, and the provider takes no sign-ins. */
  domainVerified: boolean | null
}

interface DnsRecord {
  host: string
  value: string
}

// Sign-in only; the API requests no more (no offline_access).
const SCOPES = 'openid email profile'

const ISSUER_EXAMPLES = [
  { idp: 'Okta', issuer: 'https://acme.okta.com' },
  { idp: 'Microsoft Entra ID', issuer: 'https://login.microsoftonline.com/{tenant-id}/v2.0' },
  { idp: 'Google Workspace', issuer: 'https://accounts.google.com' },
]

export default function SsoSettingsPage() {
  const { hasRole } = useSession()
  const router = useRouter()
  const [providers, setProviders] = useState<SsoProvider[]>([])
  const [callbackUrlPrefix, setCallbackUrlPrefix] = useState('')
  const [providerId, setProviderId] = useState('')
  const [domain, setDomain] = useState('')
  const [issuer, setIssuer] = useState('')
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loginUrl, setLoginUrl] = useState('/login')
  const [adding, setAdding] = useState(false)
  // The provider whose DNS records are shown, and those records.
  const [verifying, setVerifying] = useState<{ id: string; records: DnsRecord[] } | null>(null)

  async function loadProviders() {
    const data = await apiFetch<{ providers: SsoProvider[]; callbackUrlPrefix: string }>('/v1/sso/providers')
    setProviders(data.providers)
    setCallbackUrlPrefix(data.callbackUrlPrefix)
  }

  useEffect(() => {
    setLoginUrl(`${window.location.origin}/login`)
    if (!hasRole('admin')) {
      router.replace('/')
      return
    }
    loadProviders().catch((e) => setError(e instanceof Error ? e.message : 'Failed to load'))
  }, [hasRole, router])

  /** Hide the form and drop what was typed, the client secret included. */
  function closeForm() {
    setProviderId('')
    setDomain('')
    setIssuer('')
    setClientId('')
    setClientSecret('')
    setAdding(false)
  }

  async function register() {
    setError(null)
    setMessage(null)
    try {
      const created = await apiFetch<{ provider: SsoProvider; dnsRecords: DnsRecord[] }>('/v1/sso/register', {
        method: 'POST',
        body: JSON.stringify({
          providerId,
          domain: domain.trim().replace(/^@/, ''),
          issuer: issuer.trim(),
          oidcConfig: { clientId: clientId.trim(), clientSecret },
        }),
      })
      setMessage(`${providerId} registered. It takes sign-ins once you verify the domain below.`)
      setVerifying({ id: created.provider.id, records: created.dnsRecords })
      closeForm()
      await loadProviders()
    } catch (err) {
      const detail = err instanceof ApiError ? (err.body as { detail?: string } | undefined)?.detail : undefined
      setError(detail ?? (err instanceof Error ? err.message : 'Registration failed'))
    }
  }

  async function removeProvider(id: string) {
    setError(null)
    try {
      await apiFetch(`/v1/sso/providers/${id}`, { method: 'DELETE' })
      setMessage('SSO provider removed')
      await loadProviders()
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Delete failed')
    }
  }

  const errorDetail = (err: unknown, fallback: string) =>
    (err instanceof ApiError ? (err.body as { detail?: string } | undefined)?.detail : undefined) ??
    (err instanceof Error ? err.message : fallback)

  async function showDnsRecords(id: string) {
    setError(null)
    try {
      const data = await apiFetch<{ dnsRecords: DnsRecord[] }>(`/v1/sso/providers/${id}/domain-verification`, { method: 'POST' })
      setVerifying({ id, records: data.dnsRecords })
    } catch (err) {
      setError(errorDetail(err, 'Could not load the DNS record'))
    }
  }

  async function verifyDomain(p: SsoProvider) {
    setError(null)
    setMessage(null)
    try {
      await apiFetch(`/v1/sso/providers/${p.id}/verify-domain`, { method: 'POST' })
      setVerifying(null)
      setMessage(`${p.domain} verified. Test it: sign out, open ${loginUrl} and enter an email at ${p.domain}.`)
      await loadProviders()
    } catch (err) {
      setError(errorDetail(err, 'Verification failed'))
    }
  }

  if (!hasRole('admin')) return null

  const verifyingProvider = verifying ? providers.find((p) => p.id === verifying.id) : undefined
  const ready = providerId && domain.trim() && issuer.trim() && clientId.trim() && clientSecret
  // SSO state and session cookies are set on the host the console calls; the IdP returns to BETTER_AUTH_URL.
  const callbackOrigin = URL.canParse(callbackUrlPrefix) ? new URL(callbackUrlPrefix).origin : null
  const hostMismatch = callbackOrigin && callbackOrigin !== new URL(getApiUrl(), window.location.href).origin

  return (
    <div className="space-y-6">
      <SettingsHeader description="Let people sign in with your identity provider (Okta, Entra ID, Google Workspace, or any OIDC IdP). Anyone with an email at a verified domain joins this organization as a member on first sign-in." />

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
      {hostMismatch ? (
        <Alert variant="destructive">
          <AlertDescription>
            SSO sign-in will fail with <span className="mono">state_mismatch</span>: this console calls the API at{' '}
            <span className="mono">{getApiUrl()}</span>, but the identity provider returns people to{' '}
            <span className="mono">{callbackOrigin}</span> (<span className="mono">BETTER_AUTH_URL</span>). Make them the
            same host.
          </AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Registered providers</CardTitle>
          {adding ? null : (
            <CardAction>
              <Button size="sm" onClick={() => setAdding(true)}>
                Add OIDC provider
              </Button>
            </CardAction>
          )}
        </CardHeader>
        <CardContent className="space-y-3">
          {providers.length === 0 ? (
            <p className="text-sm text-muted-foreground">No SSO providers yet.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Provider ID</TableHead>
                  <TableHead>Domain</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Issuer</TableHead>
                  <TableHead>Redirect URI</TableHead>
                  <TableHead className="w-[200px]" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {providers.map((p) => (
                  <TableRow key={p.id}>
                    <TableCell>{p.providerId}</TableCell>
                    <TableCell>{p.domain}</TableCell>
                    <TableCell>
                      <span className={p.domainVerified ? 'badge b-allow' : 'badge b-pend'}>
                        {p.domainVerified ? 'Verified' : 'Domain not verified'}
                      </span>
                    </TableCell>
                    <TableCell className="max-w-xs truncate">{p.issuer}</TableCell>
                    <TableCell className="mono max-w-xs truncate text-xs">{callbackUrlPrefix + p.providerId}</TableCell>
                    <TableCell className="text-right">
                      {p.domainVerified ? null : (
                        <Button variant="outline" size="sm" onClick={() => void showDnsRecords(p.id)}>
                          Verify domain
                        </Button>
                      )}
                      <Button variant="ghost" size="sm" onClick={() => void removeProvider(p.id)}>
                        Remove
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          {verifyingProvider && verifying ? (
            <section className="space-y-3 rounded-md border p-4">
              <h3 className="text-sm font-medium">Verify {verifyingProvider.domain}</h3>
              <p className="text-sm text-muted-foreground">
                Prove your organization owns the domain: add {verifying.records.length === 1 ? 'this TXT record' : 'these TXT records'}{' '}
                at your DNS host, then check. Until then <span className="mono">{verifyingProvider.providerId}</span> takes no
                sign-ins. DNS changes can take a few minutes to show.
              </p>
              {verifying.records.map((r, i) => (
                <div key={r.host} className="space-y-2">
                  <CopyField id={`sso-txt-host-${i}`} label="TXT record name" value={r.host} />
                  <CopyField id={`sso-txt-value-${i}`} label="Value" value={r.value} />
                </div>
              ))}
              <div className="flex gap-2">
                <Button size="sm" onClick={() => void verifyDomain(verifyingProvider)}>
                  Check DNS record
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setVerifying(null)}>
                  Later
                </Button>
              </div>
            </section>
          ) : null}
          <p className="text-sm text-muted-foreground">
            People sign in at <span className="mono">{loginUrl}</span> with their work email. An email at a
            verified domain goes straight to that identity provider; any other email gets a sign-in link.
          </p>
        </CardContent>
      </Card>

      {adding ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Add an OIDC provider</CardTitle>
          </CardHeader>
          <CardContent className="space-y-6">
            <section className="space-y-3">
              <h3 className="text-sm font-medium">1. Name it</h3>
              <div className="space-y-2">
                <Label htmlFor="sso-provider-id">Provider ID</Label>
                <Input
                  id="sso-provider-id"
                  placeholder="okta"
                  value={providerId}
                  onChange={(e) => setProviderId(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))}
                />
                <p className="text-xs text-muted-foreground">
                  A short name you choose, like <span className="mono">okta</span> or <span className="mono">entra</span>.
                  It becomes part of the redirect URI, so pick it before creating the app.
                </p>
              </div>
            </section>

            <section className="space-y-3">
              <h3 className="text-sm font-medium">2. Create an app in your identity provider</h3>
              <p className="text-sm text-muted-foreground">
                Create an OIDC <b>web application</b> (confidential client, authorization code grant) and assign
                the people who should have access. Give it these values:
              </p>
              <CopyField
                id="sso-redirect"
                label="Sign-in redirect URI"
                value={callbackUrlPrefix + (providerId || '<provider-id>')}
              />
              <CopyField id="sso-scopes" label="Scopes" value={SCOPES} />
            </section>

            <section className="space-y-3">
              <h3 className="text-sm font-medium">3. Paste back what your identity provider gives you</h3>
              <div className="space-y-2">
                <Label htmlFor="sso-issuer">Issuer URL</Label>
                <Input
                  id="sso-issuer"
                  placeholder="https://acme.okta.com"
                  value={issuer}
                  onChange={(e) => setIssuer(e.target.value)}
                />
                <p className="text-xs text-muted-foreground">
                  Endpoints are discovered from <span className="mono">{'{issuer}'}/.well-known/openid-configuration</span>.
                </p>
                <ul className="space-y-0.5 text-xs text-muted-foreground">
                  {ISSUER_EXAMPLES.map((ex) => (
                    <li key={ex.idp}>
                      {ex.idp}: <span className="mono">{ex.issuer}</span>
                    </li>
                  ))}
                </ul>
              </div>
              <div className="space-y-2">
                <Label htmlFor="sso-client-id">Client ID</Label>
                <Input id="sso-client-id" value={clientId} onChange={(e) => setClientId(e.target.value)} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="sso-client-secret">Client secret</Label>
                <Input
                  id="sso-client-secret"
                  type="password"
                  autoComplete="off"
                  value={clientSecret}
                  onChange={(e) => setClientSecret(e.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="sso-domain">Email domain</Label>
                <Input
                  id="sso-domain"
                  placeholder="acme.com"
                  value={domain}
                  onChange={(e) => setDomain(e.target.value)}
                />
                <p className="text-xs text-muted-foreground">
                  People whose email ends in this domain use this provider and join the organization automatically,
                  once you prove you own the domain with a DNS record (the next step after registering).
                </p>
              </div>
            </section>

            <div className="flex gap-2">
              <Button disabled={!ready} onClick={() => void register()}>
                Register provider
              </Button>
              <Button variant="ghost" onClick={closeForm}>
                Cancel
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}
    </div>
  )
}
