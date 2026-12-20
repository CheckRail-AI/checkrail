'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { PageHeader } from '@/components/page-header'
import { apiFetch, ApiError } from '@/lib/api'
import { useSession } from '@/lib/session'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'

export default function OperatorProvisionPage() {
  const { me, loading } = useSession()
  const router = useRouter()
  const [name, setName] = useState('')
  const [slug, setSlug] = useState('')
  const [adminEmail, setAdminEmail] = useState('')
  const [deploymentMode, setDeploymentMode] = useState<'cloud' | 'self_hosted'>('cloud')
  const [planTier, setPlanTier] = useState<'trial' | 'free' | 'starter' | 'team' | 'business' | 'enterprise'>('trial')
  const [seatLimit, setSeatLimit] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (!loading && !me?.isPlatformOperator) {
      router.replace('/')
    }
  }, [loading, me, router])

  if (loading || !me?.isPlatformOperator) {
    return null
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    setSubmitting(true)
    try {
      const body: Record<string, unknown> = {
        name,
        slug,
        adminEmail,
        deploymentMode,
        planTier,
      }
      if (seatLimit) body.seatLimit = Number(seatLimit)
      const res = await apiFetch<{ organization: { id: string } }>('/v1/operator/organizations', {
        method: 'POST',
        body: JSON.stringify(body),
      })
      router.push(`/operator/organizations/${res.organization.id}`)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Provision failed')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="mx-auto max-w-lg space-y-6">
      <PageHeader title="Provision organization" description="Create a new customer tenant." />
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Details</CardTitle>
        </CardHeader>
        <CardContent>
          <form className="space-y-4" onSubmit={(e) => void submit(e)}>
            <div className="space-y-2">
              <Label htmlFor="name">Organization name</Label>
              <Input id="name" value={name} onChange={(e) => setName(e.target.value)} required />
            </div>
            <div className="space-y-2">
              <Label htmlFor="slug">Slug</Label>
              <Input
                id="slug"
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                pattern="^[a-z0-9-]+$"
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="adminEmail">First admin email</Label>
              <Input
                id="adminEmail"
                type="email"
                value={adminEmail}
                onChange={(e) => setAdminEmail(e.target.value)}
                required
              />
            </div>
            <div className="space-y-2">
              <Label>Deployment</Label>
              <Select
                value={deploymentMode}
                onValueChange={(v) => setDeploymentMode(v as 'cloud' | 'self_hosted')}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="cloud">cloud</SelectItem>
                  <SelectItem value="self_hosted">self_hosted</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>Plan tier</Label>
              <Select
                value={planTier}
                onValueChange={(v) =>
                  setPlanTier(v as 'trial' | 'free' | 'starter' | 'team' | 'business' | 'enterprise')
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="trial">trial</SelectItem>
                  <SelectItem value="free">free</SelectItem>
                  <SelectItem value="starter">starter</SelectItem>
                  <SelectItem value="team">team</SelectItem>
                  <SelectItem value="business">business</SelectItem>
                  <SelectItem value="enterprise">enterprise</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="seats">Seat limit (optional override)</Label>
              <Input
                id="seats"
                type="number"
                min={1}
                value={seatLimit}
                onChange={(e) => setSeatLimit(e.target.value)}
              />
            </div>
            <Button type="submit" disabled={submitting}>
              {submitting ? 'Creating…' : 'Create organization'}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}
