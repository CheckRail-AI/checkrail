'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { PageHeader } from '@/components/page-header'
import { apiFetch, ApiError } from '@/lib/api'
import { useSession } from '@/lib/session'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Skeleton } from '@/components/ui/skeleton'

interface OrgRow {
  id: string
  name: string
  slug: string
  createdAt: string
  commercial: {
    status: string
    deploymentMode: string
    planTier: string
    seatLimit: number
    activeSeats: number
  } | null
}

export default function OperatorOrganizationsPage() {
  const { me } = useSession()
  const router = useRouter()
  const [rows, setRows] = useState<OrgRow[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    if (me && !me.isPlatformOperator) {
      router.replace('/')
      return
    }
    if (!me?.isPlatformOperator) return

    apiFetch<{ organizations: OrgRow[] }>('/v1/operator/organizations')
      .then((d) => setRows(d.organizations))
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load'))
      .finally(() => setLoading(false))
  }, [me, router])

  if (!me?.isPlatformOperator) return null

  return (
    <div className="space-y-6">
      <PageHeader
        title="Operator — Organizations"
        description="Provision and manage customer tenants."
        actions={
          <Button render={<Link href="/operator/organizations/new" />}>Provision org</Button>
        }
      />

      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">All organizations</CardTitle>
        </CardHeader>
        <CardContent>
          {loading ? (
            <Skeleton className="h-40 w-full" />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Slug</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Deployment</TableHead>
                  <TableHead>Seats</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell>{row.name}</TableCell>
                    <TableCell>{row.slug}</TableCell>
                    <TableCell>{row.commercial?.status ?? '—'}</TableCell>
                    <TableCell>{row.commercial?.deploymentMode ?? '—'}</TableCell>
                    <TableCell>
                      {row.commercial
                        ? `${row.commercial.activeSeats}/${row.commercial.seatLimit}`
                        : '—'}
                    </TableCell>
                    <TableCell>
                      <Button variant="link" size="sm" render={<Link href={`/operator/organizations/${row.id}`} />}>
                        Manage
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
