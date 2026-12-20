'use client'

import { useEffect, useMemo, useState } from 'react'
import { monogram } from '@/components/connectors/types'
import { PeopleHeader } from '@/components/section-nav'
import { apiFetch, ApiError } from '@/lib/api'
import { useRbacGuard } from '@/lib/use-rbac-guard'

interface MemberRow {
  id: string
  email: string
  name: string
  orgRole: string
  productRoles: string[]
  active: boolean
  teams: { id: string; name: string }[]
  /** Linked third-party accounts and connected AI tools. */
  linkedAccounts: number
  linkedServices: string[]
  aiTools: string[]
  lastActiveAt: string | null
}

interface Preview {
  aiToolGrants: { name: string }[]
  linkedAccounts: string[]
  devices: number
}

const ROLES = ['editor', 'security', 'admin'] as const

/** Why the API refused a sign-in link, in words an admin can act on. */
const RESET_REFUSALS: Record<string, string> = {
  sso_managed: 'signs in through your identity provider',
  target_is_admin: 'is an admin; admins sign in from the sign-in page, or ask CheckRail support for a link',
  member_of_other_organizations: 'also belongs to another organization; they sign in from the sign-in page',
}

function roleLabel(roles: string[]) {
  if (roles.includes('admin')) return roles.includes('security') ? 'Security admin' : 'Admin'
  if (roles.includes('security')) return roles.includes('editor') ? 'Security, editor' : 'Security'
  if (roles.includes('editor')) return 'Editor'
  return 'Member'
}

function lastActive(iso: string | null) {
  if (!iso) return '—'
  const min = (Date.now() - new Date(iso).getTime()) / 60000
  if (min < 2) return 'now'
  if (min < 60) return `${Math.floor(min)} min ago`
  if (min < 24 * 60) return `${Math.floor(min / 60)} h ago`
  if (min < 48 * 60) return 'yesterday'
  if (min < 7 * 24 * 60) return `${Math.floor(min / 1440)} days ago`
  return new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short' })
}

/** People → Members: who has access, through which AI tools and linked accounts; offboarding says what it ends. */
export default function PeopleMembersPage() {
  const { allowed, loading } = useRbacGuard('admin')
  const [members, setMembers] = useState<MemberRow[] | null>(null)
  const [query, setQuery] = useState('')
  const [asking, setAsking] = useState<{ member: MemberRow; preview: Preview } | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [reset, setReset] = useState<{ member: MemberRow; emailed: boolean; link?: string } | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function load() {
    const data = await apiFetch<{ members: MemberRow[] }>('/v1/members')
    setMembers(data.members)
  }

  useEffect(() => {
    if (!allowed) return
    load().catch((e) => setError(e instanceof Error ? e.message : 'Failed to load'))
  }, [allowed])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!members || !q) return members ?? []
    return members.filter((m) => m.email.toLowerCase().includes(q) || m.name?.toLowerCase().includes(q) || m.teams.some((t) => t.name.toLowerCase().includes(q)))
  }, [members, query])

  async function run(action: () => Promise<unknown>) {
    setBusy(true)
    setError(null)
    try {
      await action()
      await load()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Update failed')
    } finally {
      setBusy(false)
    }
  }

  async function ask(member: MemberRow) {
    setError(null)
    try {
      const preview = await apiFetch<Preview>(`/v1/members/${member.id}/deactivation-preview`)
      setAsking({ member, preview })
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load what goes with them')
    }
  }

  async function issueReset(member: MemberRow) {
    setError(null)
    setReset(null)
    try {
      const res = await apiFetch<{ emailed: boolean; link?: string }>(`/v1/members/${member.id}/sign-in-link`, { method: 'POST' })
      setReset({ member, ...res })
    } catch (e) {
      const who = member.name || member.email
      setError(e instanceof ApiError && RESET_REFUSALS[e.message] ? `${who} ${RESET_REFUSALS[e.message]}.` : 'Could not issue a sign-in link')
    }
  }

  if (loading || !allowed) return null
  const active = members?.filter((m) => m.active).length

  return (
    <>
      <PeopleHeader members={active} />
      {error ? <p className="m-0 text-denied">{error}</p> : null}

      {asking ? (
        <div className="flex flex-col gap-3 rounded-xl border border-denied-line bg-denied-soft px-5 py-[18px]" role="alertdialog" aria-label={`Deactivate ${asking.member.name}`}>
          <b>Deactivate {asking.member.name || asking.member.email}?</b>
          <span>
            This ends right away:{' '}
            <b>
              {asking.preview.aiToolGrants.length} AI-tool connection{asking.preview.aiToolGrants.length === 1 ? '' : 's'}
              {asking.preview.aiToolGrants.length ? ` (${asking.preview.aiToolGrants.map((g) => g.name).join(', ')})` : ''}
            </b>{' '}
            and{' '}
            <b>
              {asking.preview.linkedAccounts.length} linked account{asking.preview.linkedAccounts.length === 1 ? '' : 's'}
              {asking.preview.linkedAccounts.length ? ` (${asking.preview.linkedAccounts.join(', ')})` : ''}
            </b>
            {asking.preview.devices ? (
              <>
                , and <b>{asking.preview.devices} device{asking.preview.devices === 1 ? '' : 's'}</b> stop syncing
              </>
            ) : null}
            . Their AI tools stop reaching your connectors on the next call.
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              className="btn btn-sm btn-danger bg-card"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await apiFetch(`/v1/members/${asking.member.id}/active`, { method: 'PATCH', body: JSON.stringify({ active: false }) })
                  setAsking(null)
                })
              }
            >
              Deactivate and revoke
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setAsking(null)}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {reset ? (
        <div className="card flex flex-col gap-2 px-5 py-4" role="status">
          {reset.emailed ? (
            <span>Sign-in link emailed to {reset.member.email}. It works once, for one hour.</span>
          ) : (
            <>
              <span>Send this sign-in link to {reset.member.email} yourself. It works once, for one hour.</span>
              <input className="input mono text-[13px]" readOnly value={reset.link} aria-label="Sign-in link" onFocus={(e) => e.target.select()} />
            </>
          )}
          <button type="button" className="btn btn-sm btn-ghost self-start" onClick={() => setReset(null)}>
            Done
          </button>
        </div>
      ) : null}

      <div className="w-[320px] max-w-full">
        <label htmlFor="member-search" className="sr-only">
          Search members
        </label>
        <input id="member-search" className="input" type="search" placeholder="Search by name, email or team" value={query} onChange={(e) => setQuery(e.target.value)} />
      </div>

      <div className="card overflow-x-auto">
        <table className="tbl min-w-[940px]">
          <thead>
            <tr>
              <th>Member</th>
              <th>Team</th>
              <th>Role</th>
              <th>Linked accounts</th>
              <th>AI tools</th>
              <th>Last active</th>
              <th>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((m) => (
              <tr key={m.id} className={m.active ? '' : 'opacity-65'}>
                <td>
                  <div className="flex flex-col">
                    <b className="font-medium">{m.name || '—'}</b>
                    <span className="mono text-xs text-muted-foreground">{m.email}</span>
                  </div>
                </td>
                <td>{m.teams.map((t) => t.name).join(', ') || <span className="text-muted-foreground">—</span>}</td>
                <td className="text-muted-foreground">
                  {editing === m.id ? (
                    <fieldset className="m-0 flex flex-col gap-1 border-0 p-0" disabled={busy}>
                      <legend className="sr-only">Roles for {m.name || m.email}</legend>
                      {ROLES.map((role) => {
                        const has = m.productRoles.includes(role)
                        return (
                          <label key={role} className="flex items-center gap-2 text-[13px] text-foreground">
                            <input
                              type="checkbox"
                              className="size-4 accent-[var(--primary)]"
                              checked={has}
                              onChange={() =>
                                void run(() =>
                                  has
                                    ? apiFetch(`/v1/members/${m.id}/product-roles/${role}`, { method: 'DELETE' })
                                    : apiFetch(`/v1/members/${m.id}/product-roles`, { method: 'POST', body: JSON.stringify({ role }) }),
                                )
                              }
                            />
                            {role}
                          </label>
                        )
                      })}
                      <button type="button" className="btn btn-sm btn-ghost self-start px-0" onClick={() => setEditing(null)}>
                        Done
                      </button>
                    </fieldset>
                  ) : (
                    <button type="button" className="rowbtn font-sans text-sm text-muted-foreground" onClick={() => setEditing(m.id)} aria-label={`Change roles for ${m.name || m.email}`}>
                      {roleLabel(m.productRoles)}
                    </button>
                  )}
                </td>
                <td>
                  <div className="flex flex-wrap gap-1">
                    {m.linkedServices.length && m.active
                      ? m.linkedServices.map((s) => (
                          <span key={s} className="acc" title={`${s} linked`}>
                            {monogram(s)}
                          </span>
                        ))
                      : <span className="text-muted-foreground">none</span>}
                  </div>
                </td>
                <td className="text-muted-foreground">{m.active && m.aiTools.length ? m.aiTools.join(', ') : '—'}</td>
                <td className="text-muted-foreground">{lastActive(m.lastActiveAt)}</td>
                <td className="text-right">
                  {m.active ? (
                    <span className="inline-flex gap-1">
                      <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void issueReset(m)}>
                        Sign-in link
                      </button>
                      <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void ask(m)}>
                        Deactivate
                      </button>
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-2">
                      <span className="badge b-deny">deactivated · access revoked</span>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        disabled={busy}
                        onClick={() => void run(() => apiFetch(`/v1/members/${m.id}/active`, { method: 'PATCH', body: JSON.stringify({ active: true }) }))}
                      >
                        Reactivate
                      </button>
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  )
}
