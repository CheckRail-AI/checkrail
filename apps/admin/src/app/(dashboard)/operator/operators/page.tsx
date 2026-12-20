'use client'

import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { PageHeader } from '@/components/page-header'
import { apiFetch, ApiError } from '@/lib/api'
import { useSession } from '@/lib/session'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'

interface OperatorRow {
  userId: string
  email: string
  name: string
  source: string
  grantedAt: string
}

const errorText = (e: unknown) =>
  e instanceof ApiError && typeof (e.body as { message?: unknown })?.message === 'string'
    ? (e.body as { message: string }).message
    : e instanceof Error
      ? e.message
      : 'Request failed'

export default function PlatformOperatorsPage() {
  const { me } = useSession()
  const router = useRouter()
  const [rows, setRows] = useState<OperatorRow[]>([])
  const [email, setEmail] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(() => {
    apiFetch<{ operators: OperatorRow[] }>('/v1/operator/operators')
      .then((d) => setRows(d.operators))
      .catch((e) => setError(errorText(e)))
  }, [])

  useEffect(() => {
    if (me && !me.isPlatformOperator) router.replace('/')
    else if (me?.isPlatformOperator) load()
  }, [me, router, load])

  if (!me?.isPlatformOperator) return null

  async function add(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await apiFetch('/v1/operator/operators', { method: 'POST', body: JSON.stringify({ email }) })
      setEmail('')
      load()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  async function remove(row: OperatorRow) {
    if (!confirm(`Remove ${row.email} as a platform operator?`)) return
    setError(null)
    try {
      await apiFetch(`/v1/operator/operators/${encodeURIComponent(row.userId)}`, { method: 'DELETE' })
      load()
    } catch (err) {
      setError(errorText(err))
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader title="Operator — Platform operators" description="People who can manage every organization." />

      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Add operator</CardTitle>
        </CardHeader>
        <CardContent>
          <form className="flex items-end gap-2" onSubmit={(e) => void add(e)}>
            <div className="flex-1 space-y-2">
              <Label htmlFor="operatorEmail">Email of an existing account</Label>
              <Input id="operatorEmail" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
            </div>
            <Button type="submit" disabled={busy}>
              Add
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Operators</CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Email</TableHead>
                <TableHead>Name</TableHead>
                <TableHead>Source</TableHead>
                <TableHead>Granted</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.userId}>
                  <TableCell>{row.email}</TableCell>
                  <TableCell>{row.name}</TableCell>
                  <TableCell>{row.source}</TableCell>
                  <TableCell>{new Date(row.grantedAt).toLocaleDateString()}</TableCell>
                  <TableCell>
                    {row.userId === me.user.id ? null : (
                      <Button variant="link" size="sm" onClick={() => void remove(row)}>
                        Remove
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  )
}
