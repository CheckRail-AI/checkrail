'use client'

import { useEffect, useState } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { PageHeader } from '@/components/page-header'
import { apiFetch, ApiError } from '@/lib/api'
import { useSession } from '@/lib/session'
import type { BillingSummary } from '@/lib/rbac'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  ActivityTab,
  AiAssistTab,
  AiToolsTab,
  ConnectorsTab,
  DevicesTab,
  loadMemberActivity,
  memberActivityText,
  OverviewTab,
  PoliciesTab,
  TeamsTab,
  type MemberActivity,
} from './insights'

interface OrgInvitation {
  id: string
  email: string
  role: string
  expiresAt: string
  expired: boolean
  inviteLink: string
}

interface OrgMember {
  id: string
  email: string
  name: string
  role: string
  active: boolean
}

const ORG_ROLES = ['owner', 'admin', 'member'] as const
const PLAN_TIERS = ['trial', 'free', 'starter', 'team', 'business', 'enterprise'] as const

/** The org's people (onboarding plus basic support): members, pending invitations, invite. */
function UsersCard({ orgId }: { orgId: string }) {
  const [members, setMembers] = useState<OrgMember[] | null>(null)
  const [activity, setActivity] = useState<Record<string, MemberActivity>>({})
  const [invitations, setInvitations] = useState<OrgInvitation[] | null>(null)
  const [emailEnabled, setEmailEnabled] = useState(true)
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteRole, setInviteRole] = useState<string>('member')
  const [link, setLink] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function load() {
    const [m, i, a] = await Promise.all([
      apiFetch<{ members: OrgMember[] }>(`/v1/operator/organizations/${orgId}/members`),
      apiFetch<{ invitations: OrgInvitation[]; emailEnabled: boolean }>(`/v1/operator/organizations/${orgId}/invitations`),
      loadMemberActivity(orgId).catch(() => ({})), // a nicety: the list works without it
    ])
    setMembers(m.members)
    setActivity(a)
    setInvitations(i.invitations)
    setEmailEnabled(i.emailEnabled)
  }

  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : 'Failed to load users'))
  }, [orgId]) // load only reads orgId

  async function run(action: () => Promise<string>) {
    setError(null)
    setNote(null)
    setLink(null)
    try {
      setNote(await action())
      await load()
    } catch (err) {
      const detail = err instanceof ApiError ? (err.body as { detail?: string } | null)?.detail : undefined
      setError(detail ?? (err instanceof ApiError ? err.message : 'Action failed'))
    }
  }

  async function copyLink(inv: OrgInvitation) {
    try {
      await navigator.clipboard.writeText(inv.inviteLink)
      setNote(`Link for ${inv.email} copied`)
    } catch {
      // No clipboard (console on plain HTTP, permission denied): show it to copy by hand.
      setNote(`Copy this link for ${inv.email}`)
      setLink(inv.inviteLink)
    }
  }

  const patchMember = (m: OrgMember, patch: { role?: string; active?: boolean }, done: string) =>
    run(async () => {
      await apiFetch(`/v1/operator/organizations/${orgId}/members/${m.id}`, { method: 'PATCH', body: JSON.stringify(patch) })
      return done
    })

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Users</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {!emailEnabled ? (
          <p className="text-sm text-muted-foreground">Email is not configured: copy links and send them yourself.</p>
        ) : null}
        {note ? <p className="text-sm break-all">{note}</p> : null}
        {link ? <Input readOnly value={link} aria-label="Link" className="font-mono text-xs" onFocus={(e) => e.target.select()} /> : null}
        {error ? <p className="text-sm text-destructive">{error}</p> : null}

        <div className="space-y-2">
          <h3 className="text-sm font-medium">Members</h3>
          {members?.length === 0 ? <p className="text-sm text-muted-foreground">None yet.</p> : null}
          {members?.map((m) => (
            <div key={m.id} className="flex flex-wrap items-center gap-2 text-sm">
              <span className={m.active ? 'font-mono' : 'font-mono text-muted-foreground line-through'}>{m.email}</span>
              {m.name ? <span className="text-muted-foreground">{m.name}</span> : null}
              <span className="text-xs text-muted-foreground">{memberActivityText(activity[m.id])}</span>
              <select
                className="select select-sm w-auto"
                aria-label={`Role for ${m.email}`}
                value={m.role}
                disabled={!m.active}
                onChange={(e) => void patchMember(m, { role: e.target.value }, `${m.email} is now ${e.target.value}`)}
              >
                {ORG_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
              {m.active ? (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      void run(async () => {
                        const r = await apiFetch<{ emailed: boolean; link?: string }>(`/v1/operator/organizations/${orgId}/sign-in-link`, {
                          method: 'POST',
                          body: JSON.stringify({ email: m.email }),
                        })
                        if (r.link) setLink(r.link)
                        return r.emailed ? `Sign-in link emailed to ${m.email}` : `Send this one-hour sign-in link to ${m.email}`
                      })
                    }
                  >
                    Sign-in link
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      if (confirm(`Remove ${m.email}? They lose access, AI tool connections and linked accounts; you can reactivate them later.`)) {
                        void patchMember(m, { active: false }, `Removed ${m.email}`)
                      }
                    }}
                  >
                    Remove
                  </Button>
                </>
              ) : (
                <Button size="sm" variant="outline" onClick={() => void patchMember(m, { active: true }, `Reactivated ${m.email}`)}>
                  Reactivate
                </Button>
              )}
            </div>
          ))}
        </div>

        <div className="space-y-2">
          <h3 className="text-sm font-medium">Pending invitations</h3>
          {invitations?.length === 0 ? <p className="text-sm text-muted-foreground">None.</p> : null}
          {invitations?.map((inv) => (
            <div key={inv.id} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-mono">{inv.email}</span>
              <span className="text-muted-foreground">
                {inv.role} · {inv.expired ? 'expired' : `until ${new Date(inv.expiresAt).toLocaleString()}`}
              </span>
              {inv.expired ? null : (
                <Button size="sm" variant="outline" onClick={() => void copyLink(inv)}>
                  Copy link
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  void run(async () => {
                    const r = await apiFetch<{ emailDelivery: string }>(`/v1/operator/organizations/${orgId}/invitations/${inv.id}/resend`, { method: 'POST' })
                    return r.emailDelivery === 'sent' ? `Emailed ${inv.email} again` : `Expiry extended for ${inv.email}`
                  })
                }
              >
                {emailEnabled ? 'Resend' : 'Extend'}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  void run(async () => {
                    await apiFetch(`/v1/operator/organizations/${orgId}/invitations/${inv.id}`, { method: 'DELETE' })
                    return `Revoked ${inv.email}`
                  })
                }
              >
                Revoke
              </Button>
            </div>
          ))}
        </div>

        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault()
            void run(async () => {
              const r = await apiFetch<{ inviteLink: string; emailDelivery: string; resent: boolean }>(`/v1/operator/organizations/${orgId}/invitations`, {
                method: 'POST',
                body: JSON.stringify({ email: inviteEmail, role: inviteRole }),
              })
              const verb = r.resent ? 'Re-invited' : 'Invited'
              setInviteEmail('')
              if (r.emailDelivery === 'sent') return `${verb} ${inviteEmail} by email`
              setLink(r.inviteLink)
              return `${verb} ${inviteEmail}: send them this link`
            })
          }}
        >
          <Label htmlFor="inviteEmail">Invite or re-invite a user</Label>
          <div className="flex gap-2">
            <Input id="inviteEmail" type="email" placeholder="person@customer.com" value={inviteEmail} onChange={(e) => setInviteEmail(e.target.value)} required />
            <select className="select w-auto" aria-label="Role" value={inviteRole} onChange={(e) => setInviteRole(e.target.value)}>
              {ORG_ROLES.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
            <Button type="submit" variant="secondary">
              Invite
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  )
}

export default function OperatorOrgDetailPage() {
  const params = useParams<{ id: string }>()
  const { me } = useSession()
  const router = useRouter()
  const [orgName, setOrgName] = useState('')
  const [orgSlug, setOrgSlug] = useState('')
  const [commercial, setCommercial] = useState<BillingSummary | null>(null)
  const [seatLimit, setSeatLimit] = useState('')
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [tab, setTab] = useState('overview')
  const [retentionDays, setRetentionDays] = useState(90)
  const [confirmSlug, setConfirmSlug] = useState('')

  const orgId = params.id

  useEffect(() => {
    if (me && !me.isPlatformOperator) {
      router.replace('/')
      return
    }
    if (!me?.isPlatformOperator || !orgId) return

    apiFetch<{
      organization: { name: string; slug: string }
      commercial: BillingSummary
      telemetryRetentionDays: number
    }>(`/v1/operator/organizations/${orgId}/commercial`)
      .then((d) => {
        setOrgName(d.organization.name)
        setOrgSlug(d.organization.slug)
        setCommercial(d.commercial)
        setRetentionDays(d.telemetryRetentionDays)
        setSeatLimit(String(d.commercial.seatLimit))
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load'))
      .finally(() => setLoading(false))
  }, [me, orgId, router])

  if (!me?.isPlatformOperator) return null

  async function saveCommercial(patch: { seatLimit?: number; checkrailAgent?: boolean; planTier?: string }) {
    setError(null)
    setMessage(null)
    try {
      const { commercial: updated } = await apiFetch<{ commercial: BillingSummary }>(
        `/v1/operator/organizations/${orgId}/commercial`,
        {
          method: 'PATCH',
          body: JSON.stringify(patch),
        },
      )
      setCommercial(updated)
      setSeatLimit(String(updated.seatLimit))
      setMessage('Commercial settings saved')
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Save failed')
    }
  }

  async function deleteOrg() {
    setError(null)
    try {
      await apiFetch(`/v1/operator/organizations/${orgId}`, {
        method: 'DELETE',
        body: JSON.stringify({ confirmSlug }),
      })
      router.push('/operator/organizations')
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Delete failed')
    }
  }

  async function toggleSuspend(suspended: boolean) {
    setError(null)
    try {
      await apiFetch(`/v1/operator/organizations/${orgId}/suspend`, {
        method: 'POST',
        body: JSON.stringify({ suspended }),
      })
      setCommercial((c) => (c ? { ...c, status: suspended ? 'suspended' : 'active' } : c))
      setMessage(suspended ? 'Organization suspended' : 'Organization unsuspended')
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Action failed')
    }
  }

  if (loading) return <Skeleton className="h-60 w-full" />

  return (
    <div className="space-y-6">
      <PageHeader
        title={orgName || 'Organization'}
        description={orgSlug ? `Slug: ${orgSlug}` : undefined}
      />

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

      {retentionDays < 30 ? (
        <Alert>
          <AlertDescription>
            This organization keeps telemetry for {retentionDays} days, so figures labelled &ldquo;30 days&rdquo; cover only the last {retentionDays}.
          </AlertDescription>
        </Alert>
      ) : null}

      <Tabs value={tab} onValueChange={(v) => setTab(String(v))}>
        <div className="overflow-x-auto">
          <TabsList>
            <TabsTrigger value="overview">Overview</TabsTrigger>
            <TabsTrigger value="users">Users</TabsTrigger>
            <TabsTrigger value="teams">Teams</TabsTrigger>
            <TabsTrigger value="devices">Devices</TabsTrigger>
            <TabsTrigger value="connectors">Connectors</TabsTrigger>
            <TabsTrigger value="ai-tools">AI tools</TabsTrigger>
            <TabsTrigger value="ai-assist">AI Assist</TabsTrigger>
            <TabsTrigger value="policies">Policies</TabsTrigger>
            <TabsTrigger value="activity">Activity</TabsTrigger>
            <TabsTrigger value="commercial">Commercial</TabsTrigger>
          </TabsList>
        </div>

        {orgId ? (
          <>
            <TabsContent value="overview">
              <OverviewTab orgId={orgId} openTab={setTab} />
            </TabsContent>
            <TabsContent value="users">
              <UsersCard orgId={orgId} />
            </TabsContent>
            <TabsContent value="teams">
              <TeamsTab orgId={orgId} />
            </TabsContent>
            <TabsContent value="devices">
              <DevicesTab orgId={orgId} />
            </TabsContent>
            <TabsContent value="connectors">
              <ConnectorsTab orgId={orgId} />
            </TabsContent>
            <TabsContent value="ai-tools">
              <AiToolsTab orgId={orgId} />
            </TabsContent>
            <TabsContent value="ai-assist">
              <AiAssistTab orgId={orgId} />
            </TabsContent>
            <TabsContent value="policies">
              <PoliciesTab orgId={orgId} />
            </TabsContent>
            <TabsContent value="activity">
              <ActivityTab orgId={orgId} />
            </TabsContent>
          </>
        ) : null}

        <TabsContent value="commercial">
          {commercial ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Commercial</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <dl className="grid grid-cols-2 gap-2 text-sm">
                  <dt className="text-muted-foreground">Status</dt>
                  <dd>{commercial.status}</dd>
                  <dt className="text-muted-foreground">Deployment</dt>
                  <dd>{commercial.deploymentMode}</dd>
                  {commercial.trialEndsAt ? (
                  <>
                    <dt className="text-muted-foreground">Trial ends</dt>
                    <dd>
                      {new Date(commercial.trialEndsAt).toLocaleDateString()}
                      {commercial.trialDaysRemaining > 0 ? ` (${commercial.trialDaysRemaining} days left)` : ' (ended)'}
                    </dd>
                  </>
                ) : null}
                <dt className="text-muted-foreground">Seats used</dt>
                  <dd>
                    {commercial.activeSeats}/{commercial.seatLimit}
                  </dd>
                </dl>
                <div className="space-y-2">
                  <Label htmlFor="planTier">Plan</Label>
                  <select
                    id="planTier"
                    className="select w-auto"
                    value={commercial.planTier}
                    disabled={!!commercial.stripeSubscriptionId}
                    onChange={(e) => void saveCommercial({ planTier: e.target.value })}
                  >
                    {PLAN_TIERS.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-muted-foreground">
                    {commercial.stripeSubscriptionId
                      ? 'Set by the Stripe subscription; change it in Stripe.'
                      : "Sets the plan's seat limit; leaving trial ends it, choosing trial starts 30 days."}
                  </p>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="seatLimit">Seat limit</Label>
                  <Input
                    id="seatLimit"
                    type="number"
                    value={seatLimit}
                    onChange={(e) => setSeatLimit(e.target.value)}
                  />
                </div>
                <div className="flex items-center gap-3">
                  <Switch
                    id="checkrailAgent"
                    checked={commercial.checkrailAgent}
                    onCheckedChange={(checked) => void saveCommercial({ checkrailAgent: checked })}
                  />
                  <Label htmlFor="checkrailAgent">CheckRail Agent licensed (Devices, Bundles, Skill packs, Assignments)</Label>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button onClick={() => void saveCommercial({ seatLimit: Number(seatLimit) })}>Save seat limit</Button>
                  {commercial.status === 'suspended' ? (
                    <Button variant="outline" onClick={() => void toggleSuspend(false)}>
                      Unsuspend
                    </Button>
                  ) : (
                    <Button variant="destructive" onClick={() => void toggleSuspend(true)}>
                      Suspend
                    </Button>
                  )}
                </div>
              </CardContent>
            </Card>
          ) : null}
          <Card className="mt-4 border-destructive/50">
            <CardHeader>
              <CardTitle className="text-base">Delete organization</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <p className="text-sm text-muted-foreground">
                Permanently deletes {orgName || 'this org'} and everything in it: Members, Devices, Bundles, SkillPacks,
                connectors, usage history and audit log. Users keep their accounts. This cannot be undone.
              </p>
              <div className="space-y-2">
                <Label htmlFor="confirmSlug">
                  Type <span className="font-mono">{orgSlug}</span> to confirm
                </Label>
                <Input id="confirmSlug" value={confirmSlug} onChange={(e) => setConfirmSlug(e.target.value)} />
              </div>
              <Button variant="destructive" disabled={!orgSlug || confirmSlug !== orgSlug} onClick={() => void deleteOrg()}>
                Delete organization
              </Button>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  )
}
