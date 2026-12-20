'use client'

import { useCallback, useEffect, useState } from 'react'
import { PeopleHeader } from '@/components/section-nav'
import { apiFetch, ApiError } from '@/lib/api'
import { useRbacGuard } from '@/lib/use-rbac-guard'

interface PendingInvitation {
  id: string
  email: string
  role: string
  teamName: string | null
  expiresAt: string
  expired: boolean
  inviteLink: string
}

interface InviteResult {
  email: string
  status: 'invited' | 'skipped' | 'error'
  /** Whether the invitation email went out; the link works either way. */
  emailDelivery?: 'sent' | 'logged' | 'failed'
  detail?: string
}

const TEMPLATE = 'email,role,team\nnew.user@example.com,member,Engineering\n'

function formatExpiry(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  })
}

export default function PeopleInvitationsPage() {
  const { allowed, loading } = useRbacGuard('admin')
  const [orgId, setOrgId] = useState<string | null>(null)
  const [pending, setPending] = useState<PendingInvitation[]>([])
  const [pendingLoading, setPendingLoading] = useState(true)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [emailEnabled, setEmailEnabled] = useState(true)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [csv, setCsv] = useState(TEMPLATE)
  const [results, setResults] = useState<InviteResult[]>([])
  const [summary, setSummary] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const loadPending = useCallback(async (id: string) => {
    setPendingLoading(true)
    try {
      const data = await apiFetch<{ invitations: PendingInvitation[]; emailEnabled: boolean }>(
        `/v1/organizations/${id}/invitations`,
      )
      setPending(data.invitations)
      setEmailEnabled(data.emailEnabled)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to load invitations')
    } finally {
      setPendingLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!allowed) return
    apiFetch<{ organization: { id: string } }>('/v1/me')
      .then((me) => {
        const id = me.organization?.id
        if (!id) throw new Error('No organization')
        setOrgId(id)
        return loadPending(id)
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load'))
  }, [allowed, loadPending])

  async function copyLink(row: PendingInvitation) {
    await navigator.clipboard.writeText(row.inviteLink)
    setCopiedId(row.id)
    setTimeout(() => setCopiedId((current) => (current === row.id ? null : current)), 2000)
  }

  async function act(row: PendingInvitation, action: 'resend' | 'revoke') {
    if (!orgId) return
    setBusyId(row.id)
    setError(null)
    setSummary(null)
    try {
      if (action === 'resend') {
        const res = await apiFetch<{ emailDelivery: string }>(`/v1/organizations/${orgId}/invitations/${row.id}/resend`, { method: 'POST' })
        setSummary(res.emailDelivery === 'sent' ? `Invitation emailed again to ${row.email}` : `Expiry extended for ${row.email}; copy the link to send it`)
      } else {
        await apiFetch(`/v1/organizations/${orgId}/invitations/${row.id}`, { method: 'DELETE' })
        setSummary(`Invitation for ${row.email} revoked`)
      }
      await loadPending(orgId)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Update failed')
    } finally {
      setBusyId(null)
    }
  }

  async function bulkInvite() {
    if (!orgId) return
    setError(null)
    setSummary(null)
    try {
      const result = await apiFetch<{
        invited: number
        total: number
        results: InviteResult[]
      }>(`/v1/organizations/${orgId}/invitations/bulk`, {
        method: 'POST',
        body: JSON.stringify({ csv }),
      })
      setResults(result.results)
      setSummary(`Invited ${result.invited} of ${result.total}`)
      await loadPending(orgId)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Bulk invite failed')
    }
  }

  if (loading) return <p className="text-muted-foreground">Loading…</p>
  if (!allowed) return null

  return (
    <>
      <PeopleHeader />
      {!emailEnabled ? (
        <p className="m-0 text-[13px] text-muted-foreground" role="note">
          Email is not configured on this CheckRail install. Copy each link and send it yourself.
        </p>
      ) : null}
      {summary ? <p className="m-0 text-allowed">{summary}</p> : null}
      {error ? <p className="m-0 text-denied">{error}</p> : null}

      {pendingLoading ? (
        <p className="m-0 text-muted-foreground">Loading pending invitations…</p>
      ) : (
        <div className="card overflow-x-auto">
          <table className="tbl min-w-[600px]">
            <thead>
              <tr>
                <th>Email</th>
                <th>Team</th>
                <th>Role</th>
                <th>Expires</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {pending.map((row) => (
                <tr key={row.id}>
                  <td className="mono text-[13px]">{row.email}</td>
                  <td>{row.teamName ?? '—'}</td>
                  <td className="text-muted-foreground">{row.role}</td>
                  <td className="text-muted-foreground">
                    {row.expired ? <span className="badge b-deny">expired</span> : formatExpiry(row.expiresAt)}
                  </td>
                  <td className="text-right">
                    <span className="inline-flex gap-1">
                      {row.expired ? null : (
                        <button type="button" className="btn btn-sm" onClick={() => void copyLink(row)}>
                          {copiedId === row.id ? 'Copied' : 'Copy link'}
                        </button>
                      )}
                      <button type="button" className="btn btn-sm btn-ghost" disabled={busyId === row.id} onClick={() => void act(row, 'resend')}>
                        {emailEnabled ? 'Resend' : 'Extend'}
                      </button>
                      <button type="button" className="btn btn-sm btn-ghost" disabled={busyId === row.id} onClick={() => void act(row, 'revoke')}>
                        Revoke
                      </button>
                    </span>
                  </td>
                </tr>
              ))}
              {pending.length === 0 ? (
                <tr>
                  <td colSpan={5} className="text-center text-muted-foreground">
                    No pending invitations.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      )}
      <span className="text-[13px] text-muted-foreground">
        Most members join through your identity provider automatically. Invitations are for people outside it, or to place someone in a Team before they first sign in. Links last 7 days.
      </span>

      <section className="card flex flex-col gap-3 px-6 py-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="m-0 text-base font-semibold">Invite people</h2>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => setCsv(TEMPLATE)}>
            Reset template
          </button>
        </div>
        <label htmlFor="invite-csv" className="text-[13px] text-muted-foreground">
          One per line as CSV: email, role, team. The team is assigned when they accept.
        </label>
        <textarea id="invite-csv" className="input mono text-[13px]" value={csv} onChange={(e) => setCsv(e.target.value)} rows={6} />
        <button type="button" className="btn btn-primary self-start" onClick={() => void bulkInvite()}>
          Send invitations
        </button>
        {results.length > 0 ? (
          <div className="flex flex-col">
            {results.map((row) => (
              <div key={row.email} className="kv items-center">
                <span className="mono text-[13px]">{row.email}</span>
                <span className="flex items-center gap-2">
                  {row.detail ? <span className="text-[13px] text-muted-foreground">{row.detail}</span> : null}
                  {row.emailDelivery === 'failed' ? <span className="text-[13px] text-denied">email failed: copy the link above</span> : null}
                  {row.emailDelivery === 'sent' ? <span className="text-[13px] text-muted-foreground">emailed</span> : null}
                  <span className={row.status === 'invited' ? 'badge b-allow' : row.status === 'skipped' ? 'badge b-pend' : 'badge b-deny'}>{row.status}</span>
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </section>
    </>
  )
}
