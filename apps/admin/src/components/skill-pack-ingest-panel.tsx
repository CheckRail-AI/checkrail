'use client'

import { useState } from 'react'
import { apiFetch, ApiError } from '@/lib/api'
import { formatApiError } from '@/lib/api-errors'
import { getApiUrl } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Alert } from '@/components/ui/alert'

export type IngestTab = 'upload' | 'git' | 'registry'

async function uploadPackVersion(packId: string, file: File) {
  const form = new FormData()
  form.append('file', file)
  const res = await fetch(`${getApiUrl()}/v1/skill-packs/${packId}/versions/upload`, {
    method: 'POST',
    credentials: 'include',
    body: form,
  })
  const body = await res.json().catch(() => null)
  if (!res.ok) throw new ApiError(formatApiErrorFromBody(body, res.statusText), res.status, body)
  return body as { skillPackVersion: { id: string }; warnings?: string[] }
}

function formatApiErrorFromBody(body: Record<string, unknown> | null, fallback: string): string {
  if (!body) return fallback
  const err = new ApiError(typeof body.error === 'string' ? body.error : fallback, 400, body)
  return formatApiError(err)
}

interface Props {
  packId: string
  onSuccess: (versionId: string) => void
  /** Pre-fill registry coord (e.g. from slug suggestion). */
  defaultRegistryCoord?: string
}

export function SkillPackIngestPanel({ packId, onSuccess, defaultRegistryCoord = '' }: Props) {
  const [tab, setTab] = useState<IngestTab>('upload')
  const [file, setFile] = useState<File | null>(null)
  const [repoUrl, setRepoUrl] = useState('')
  const [gitRef, setGitRef] = useState('main')
  const [registrySearch, setRegistrySearch] = useState(defaultRegistryCoord)
  const [registryCoord, setRegistryCoord] = useState(defaultRegistryCoord)
  const [registryResults, setRegistryResults] = useState<
    { coord: string; installs?: string }[]
  >([])
  const [registrySearchState, setRegistrySearchState] = useState<
    'idle' | 'loading' | 'done' | 'error'
  >('idle')
  const [registrySearchMessage, setRegistrySearchMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  const [pendingVersionId, setPendingVersionId] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  async function searchRegistry() {
    setError(null)
    setRegistrySearchState('loading')
    setRegistrySearchMessage(null)
    setRegistryResults([])
    try {
      const res = await apiFetch<{ results: { coord: string; installs?: string }[] }>(
        `/v1/skill-packs/registry/search?q=${encodeURIComponent(registrySearch.trim())}`,
      )
      setRegistryResults(res.results)
      setRegistrySearchState('done')
      if (res.results.length === 0) {
        setRegistrySearchMessage(
          registrySearch.trim()
            ? `No skills.sh entries matched "${registrySearch.trim()}". Try owner/repo@skill (e.g. mattpocock/skills@grill-me) in the coordinate field below.`
            : 'Search skills.sh catalog (requires network on API host).',
        )
      } else {
        setRegistrySearchMessage(`${res.results.length} skill(s) on skills.sh`)
      }
    } catch (err) {
      setRegistrySearchState('error')
      setRegistrySearchMessage(formatApiError(err))
    }
  }

  async function submit() {
    setError(null)
    setWarnings([])
    setPendingVersionId(null)
    setLoading(true)
    try {
      let versionId: string
      let ingestWarnings: string[] = []
      if (tab === 'upload') {
        if (!file) throw new Error('Select a .zip file containing SKILL.md at the root')
        const res = await uploadPackVersion(packId, file)
        versionId = res.skillPackVersion.id
        ingestWarnings = res.warnings ?? []
      } else if (tab === 'git') {
        const res = await apiFetch<{ skillPackVersion: { id: string }; warnings?: string[] }>(
          `/v1/skill-packs/${packId}/versions/from-git`,
          {
            method: 'POST',
            body: JSON.stringify({ repoUrl: repoUrl.trim(), ref: gitRef.trim() }),
          },
        )
        versionId = res.skillPackVersion.id
        ingestWarnings = res.warnings ?? []
      } else {
        const coord = registryCoord.trim()
        if (!coord) throw new Error('Enter or select a registry coordinate (owner/repo)')
        const res = await apiFetch<{ skillPackVersion: { id: string }; warnings?: string[] }>(
          `/v1/skill-packs/${packId}/versions/from-registry`,
          {
            method: 'POST',
            body: JSON.stringify({ coord }),
          },
        )
        versionId = res.skillPackVersion.id
        ingestWarnings = res.warnings ?? []
      }
      setWarnings(ingestWarnings)
      if (ingestWarnings.length > 0) {
        setPendingVersionId(versionId)
      } else {
        onSuccess(versionId)
      }
    } catch (err) {
      setError(formatApiError(err))
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="space-y-4">
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {warnings.length > 0 ? (
        <Alert>
          {warnings.map((w) => (
            <p key={w}>{w}</p>
          ))}
          {pendingVersionId ? (
            <Button
              type="button"
              className="mt-3"
              variant="secondary"
              onClick={() => onSuccess(pendingVersionId)}
            >
              Continue to version
            </Button>
          ) : null}
        </Alert>
      ) : null}

      <div className="flex gap-2 border-b pb-2">
        {(['upload', 'git', 'registry'] as IngestTab[]).map((t) => (
          <button
            key={t}
            type="button"
            className={`rounded px-3 py-1.5 text-sm ${tab === t ? 'bg-zinc-900 text-white' : 'bg-zinc-100 hover:bg-zinc-200'}`}
            onClick={() => setTab(t)}
          >
            {t === 'upload' ? 'Upload zip' : t === 'git' ? 'Git repo' : 'Skills registry'}
          </button>
        ))}
      </div>

      {tab === 'upload' ? (
        <div className="space-y-2">
          <label className="text-sm font-medium" htmlFor="sp-file">
            Zip archive
          </label>
          <p className="text-xs text-zinc-500">
            Must contain <code className="rounded bg-zinc-100 px-1">SKILL.md</code> at the pack root.
            Max 50 MB / 500 files.
          </p>
          <Input
            id="sp-file"
            type="file"
            accept=".zip,application/zip"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
          {file ? (
            <p className="text-xs text-zinc-600">
              Selected: {file.name} ({Math.round(file.size / 1024)} KB)
            </p>
          ) : null}
        </div>
      ) : null}

      {tab === 'git' ? (
        <div className="space-y-3">
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="sp-repo">
              Repository URL
            </label>
            <Input
              id="sp-repo"
              value={repoUrl}
              onChange={(e) => setRepoUrl(e.target.value)}
              placeholder="https://github.com/org/my-skill.git"
            />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="sp-ref">
              Ref (branch, tag, or SHA)
            </label>
            <Input id="sp-ref" value={gitRef} onChange={(e) => setGitRef(e.target.value)} />
          </div>
          <p className="text-xs text-zinc-500">
            Server shallow-clones at this ref, validates the tree, and stores an immutable snapshot on
            publish.
          </p>
        </div>
      ) : null}

      {tab === 'registry' ? (
        <div className="space-y-3">
          <div className="space-y-2">
            <label className="text-sm font-medium">Search registry</label>
            <p className="text-xs text-zinc-500">
              Searches <a href="https://skills.sh" className="underline" target="_blank" rel="noreferrer">skills.sh</a> via{' '}
              <code className="rounded bg-zinc-100 px-1">npx skills find</code>. Pick a row — coordinates
              look like <code className="rounded bg-zinc-100 px-1">owner/repo@skill-name</code>.
            </p>
            <div className="flex gap-2">
              <Input
                value={registrySearch}
                onChange={(e) => setRegistrySearch(e.target.value)}
                placeholder="Filter list or owner/repo"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void searchRegistry()
                  }
                }}
              />
              <Button
                type="button"
                variant="outline"
                disabled={registrySearchState === 'loading'}
                onClick={() => void searchRegistry()}
              >
                {registrySearchState === 'loading' ? 'Searching…' : 'Search'}
              </Button>
            </div>
            {registrySearchMessage ? (
              <p
                className={`text-xs ${registrySearchState === 'error' ? 'text-red-600' : 'text-zinc-600'}`}
              >
                {registrySearchMessage}
              </p>
            ) : null}
          </div>

          {registryResults.length > 0 ? (
            <ul className="max-h-48 overflow-auto rounded border text-sm">
              {registryResults.map((r) => (
                <li key={r.coord}>
                  <button
                    type="button"
                    className={`block w-full px-3 py-2 text-left hover:bg-zinc-50 ${registryCoord === r.coord ? 'bg-zinc-100 font-medium' : ''}`}
                        onClick={() => setRegistryCoord(r.coord)}
                      >
                        <span className="font-mono">{r.coord}</span>
                        {r.installs ? (
                          <span className="ml-2 text-zinc-500">{r.installs}</span>
                        ) : null}
                      </button>
                </li>
              ))}
            </ul>
          ) : null}

          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="sp-coord">
              Registry coordinate
            </label>
            <Input
              id="sp-coord"
              value={registryCoord}
              onChange={(e) => setRegistryCoord(e.target.value)}
              placeholder="owner/repo@skill-name"
            />
            <p className="text-xs text-zinc-500">
              Same as <code className="rounded bg-zinc-100 px-1">npx skills add owner/repo@skill</code>.
              Example: <code className="rounded bg-zinc-100 px-1">mattpocock/skills@grill-me</code> (not
              just <code className="rounded bg-zinc-100 px-1">mattpocock/skills</code> — that repo has 38
              skills).
            </p>
          </div>
        </div>
      ) : null}

      <Button type="button" disabled={loading} onClick={() => void submit()}>
        {loading ? 'Importing…' : 'Create draft version'}
      </Button>
    </div>
  )
}
