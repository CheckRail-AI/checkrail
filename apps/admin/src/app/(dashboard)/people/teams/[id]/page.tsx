'use client'

import Link from 'next/link'
import { useParams, useRouter } from 'next/navigation'
import { useEffect, useMemo, useState } from 'react'
import { PageHeader } from '@/components/page-header'
import { StatusBadge } from '@/components/status-badge'
import { apiFetch, ApiError } from '@/lib/api'
import { useRbacGuard } from '@/lib/use-rbac-guard'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'

interface TeamMember {
  memberId: string
  email: string
  name: string
  active: boolean
  orgRole: string
  productRoles: string[]
}

interface OrgMember {
  id: string
  email: string
  name: string
  active: boolean
}

interface SyncAssignment {
  id: string
  targetType: string
  targetId: string | null
  priority: number
  bundle: { displayName: string; version: number; status: string } | null
}

export default function TeamDetailPage() {
  const params = useParams<{ id: string }>()
  const router = useRouter()
  const { allowed, loading } = useRbacGuard('admin')
  const [teamName, setTeamName] = useState('')
  const [editName, setEditName] = useState('')
  const [members, setMembers] = useState<TeamMember[]>([])
  const [orgMembers, setOrgMembers] = useState<OrgMember[]>([])
  const [assignments, setAssignments] = useState<SyncAssignment[]>([])
  const [addMemberId, setAddMemberId] = useState('')
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const teamId = params.id

  async function load() {
    const [teamData, allMembers, assignmentData] = await Promise.all([
      apiFetch<{ team: { name: string }; members: TeamMember[] }>(`/v1/teams/${teamId}`),
      apiFetch<{ members: OrgMember[] }>('/v1/members'),
      apiFetch<{ syncAssignments: SyncAssignment[] }>('/v1/sync-assignments'),
    ])
    setTeamName(teamData.team.name)
    setEditName(teamData.team.name)
    setMembers(teamData.members)
    setOrgMembers(allMembers.members)
    setAssignments(
      assignmentData.syncAssignments.filter(
        (a) => a.targetType === 'team' && a.targetId === teamId,
      ),
    )
  }

  useEffect(() => {
    if (!allowed || !teamId) return
    load().catch((e) => {
      setError(e instanceof Error ? e.message : 'Failed to load')
    })
  }, [allowed, teamId])

  const availableMembers = useMemo(() => {
    const onTeam = new Set(members.map((m) => m.memberId))
    return orgMembers.filter((m) => m.active && !onTeam.has(m.id))
  }, [members, orgMembers])

  async function renameTeam() {
    if (!editName.trim() || editName === teamName) return
    setError(null)
    try {
      await apiFetch(`/v1/teams/${teamId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: editName.trim() }),
      })
      setTeamName(editName.trim())
      setMessage('Team renamed')
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Rename failed')
    }
  }

  async function addMember() {
    if (!addMemberId) return
    setError(null)
    try {
      await apiFetch(`/v1/teams/${teamId}/members`, {
        method: 'POST',
        body: JSON.stringify({ memberId: addMemberId }),
      })
      setAddMemberId('')
      setMessage('Member added')
      await load()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Add member failed')
    }
  }

  async function removeMember(memberId: string) {
    setError(null)
    try {
      await apiFetch(`/v1/teams/${teamId}/members/${memberId}`, { method: 'DELETE' })
      setMessage('Member removed from team')
      await load()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Remove failed')
    }
  }

  async function deleteTeam() {
    setError(null)
    try {
      await apiFetch(`/v1/teams/${teamId}`, { method: 'DELETE' })
      router.push('/people/teams')
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Delete failed')
    }
  }

  if (loading) return <p className="text-muted-foreground">Loading…</p>
  if (!allowed) return null

  return (
    <div className="space-y-6">
      <PageHeader
        title={teamName || 'Team'}
        description={`${members.length} member${members.length === 1 ? '' : 's'}`}
        breadcrumbs={[
          { label: 'People', href: '/people/members' },
          { label: 'Teams', href: '/people/teams' },
          { label: teamName || 'Team' },
        ]}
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

      <div className="flex flex-wrap items-end gap-3 rounded-lg border p-4">
        <div className="min-w-[240px] flex-1 space-y-2">
          <Label htmlFor="team-name">Team name</Label>
          <Input id="team-name" value={editName} onChange={(e) => setEditName(e.target.value)} />
        </div>
        <Button onClick={() => void renameTeam()} disabled={editName.trim() === teamName}>
          Save name
        </Button>
      </div>

      <Tabs defaultValue="members">
        <TabsList>
          <TabsTrigger value="members">Members</TabsTrigger>
          <TabsTrigger value="assignments">Bundles</TabsTrigger>
          <TabsTrigger value="danger">Danger zone</TabsTrigger>
        </TabsList>

        <TabsContent value="members" className="space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-[280px] flex-1 space-y-2">
              <Label>Add member</Label>
              <Select value={addMemberId} onValueChange={(v) => setAddMemberId(v ?? '')}>
                <SelectTrigger>
                  <SelectValue placeholder="Select member" />
                </SelectTrigger>
                <SelectContent>
                  {availableMembers.map((m) => (
                    <SelectItem key={m.id} value={m.id}>
                      {m.name || m.email}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button onClick={() => void addMember()} disabled={!addMemberId}>
              Add to team
            </Button>
          </div>

          <div className="rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Email</TableHead>
                  <TableHead>Roles</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="w-[100px]" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {members.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={5} className="text-center text-muted-foreground">
                      No members on this team yet.
                    </TableCell>
                  </TableRow>
                ) : (
                  members.map((m) => (
                    <TableRow key={m.memberId}>
                      <TableCell>{m.name || '—'}</TableCell>
                      <TableCell>{m.email}</TableCell>
                      <TableCell>
                        {m.productRoles.length ? m.productRoles.join(', ') : '—'}
                      </TableCell>
                      <TableCell>
                        <StatusBadge status={m.active ? 'active' : 'inactive'} />
                      </TableCell>
                      <TableCell>
                        <Button variant="ghost" size="sm" onClick={() => void removeMember(m.memberId)}>
                          Remove
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </TabsContent>

        <TabsContent value="assignments">
          <div className="rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Bundle</TableHead>
                  <TableHead>Version</TableHead>
                  <TableHead>Priority</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {assignments.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={3} className="text-center text-muted-foreground">
                      This team has no bundles yet.
                    </TableCell>
                  </TableRow>
                ) : (
                  assignments.map((a) => (
                    <TableRow key={a.id}>
                      <TableCell>{a.bundle?.displayName ?? a.id}</TableCell>
                      <TableCell>
                        v{a.bundle?.version ?? '—'}{' '}
                        {a.bundle?.status ? <StatusBadge status={a.bundle.status} /> : null}
                      </TableCell>
                      <TableCell>{a.priority}</TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
          <p className="mt-2 text-sm text-muted-foreground">
            Choose who gets a bundle on the bundle itself, under{' '}
            <Link href="/bundles" className="underline">
              Bundles
            </Link>
            .
          </p>
        </TabsContent>

        <TabsContent value="danger" className="space-y-3 rounded-lg border border-destructive/30 p-4">
          <p className="text-sm text-muted-foreground">
            Deleting a team removes its members from it, and the bundles it was given.
          </p>
          <Button variant="destructive" onClick={() => void deleteTeam()}>
            Delete team
          </Button>
        </TabsContent>
      </Tabs>

      <p className="text-sm">
        <Link href="/people/members" className="text-primary underline-offset-4 hover:underline">
          Manage all members
        </Link>
      </p>
    </div>
  )
}
