'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import type { DeviceOnlyServer } from '@/components/connectors/types'
import { apiFetch } from '@/lib/api'
import { useSession } from '@/lib/session'
import { useRbacGuard } from '@/lib/use-rbac-guard'

const CONTACT = `mailto:founders@checkrail.ai?subject=${encodeURIComponent('CheckRail Agent')}`

const features = [
  ['Inventory', 'Every MCP server and skill on every laptop.'],
  ['One managed configuration', 'Bundles and Skill packs, applied the same way in six clients.'],
  ['Drift', 'Know the moment a laptop stops matching what you approved.'],
  ['Same checks', 'Laptop calls go through CheckRail: your Policies apply, Activity logs them.'],
]

/** Unlicensed orgs only: the sidebar's locked CheckRail Agent item lands here, built from the org's own gap. */
export default function CheckRailAgentPage() {
  const { allowed, loading } = useRbacGuard('admin')
  const { me } = useSession()
  const router = useRouter()
  const licensed = me?.entitlements?.checkrailAgent ?? true
  const [laptopOnly, setLaptopOnly] = useState<DeviceOnlyServer[] | null>(null)
  const [members, setMembers] = useState<number | null>(null)

  useEffect(() => {
    if (allowed && licensed) router.replace('/devices')
  }, [allowed, licensed, router])

  useEffect(() => {
    if (!allowed || licensed) return
    apiFetch<{ members: number; deviceOnly: DeviceOnlyServer[] }>('/v1/connectors')
      .then((r) => {
        setLaptopOnly(r.deviceOnly)
        setMembers(r.members)
      })
      .catch(() => setLaptopOnly([]))
  }, [allowed, licensed])

  if (loading || !allowed || licensed) return null
  const org = me?.organization?.name ?? 'your organization'
  const first = laptopOnly?.[0]

  return (
    <div className="flex flex-col gap-8 pt-2">
      <header className="flex max-w-[760px] flex-col gap-3.5">
        <span className="kicker">CheckRail Agent</span>
        <h1 className="m-0 text-4xl leading-[44px] font-bold tracking-[-0.02em] text-balance">
          CheckRail checks every call it sees. Laptops can make calls it doesn’t.
        </h1>
        <p className="m-0 text-base leading-[26px] text-muted-foreground">
          CheckRail Agent runs on each laptop. It finds the MCP servers and skills already installed, keeps one managed configuration in
          Cursor, Claude Code and VS Code, and sends laptop calls through the same checks as Claude and ChatGPT.
        </p>
        <div className="flex flex-wrap gap-3">
          <a className="btn btn-primary" href={CONTACT}>
            Talk to us
          </a>
          <a className="btn" href="#how">
            How it works
          </a>
        </div>
      </header>

      <section className="flex flex-col gap-3">
        <span className="kicker">What {org} can’t see today</span>
        <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(260px,100%),1fr))]">
          <Link href="/connectors" className={`card flex flex-col gap-2 p-5 text-foreground no-underline ${laptopOnly?.length ? '' : 'border-dashed'}`}>
            <span className="text-[32px] leading-10 font-bold">{laptopOnly ? laptopOnly.length : '…'}</span>
            <b>connector{laptopOnly?.length === 1 ? ' can' : 's can'} only run on a laptop</b>
            <span className="text-muted-foreground">
              {first
                ? `${first.name} ${first.reason === 'runs_locally' ? 'is a local stdio server' : 'uses credentials kept on the laptop'}. Hosted AI tools can’t reach it, and nothing governs it today.`
                : 'Local stdio servers and servers with laptop credentials can’t be reached by hosted AI tools, so nothing governs them.'}
            </span>
          </Link>
          <Link href="/activity" className="card card-dashed flex flex-col gap-2 p-5 text-foreground no-underline">
            <span className="text-[32px] leading-10 font-bold">?</span>
            <b>calls made around CheckRail</b>
            <span className="text-muted-foreground">Cursor and Claude Code can be pointed straight at GitHub or anything else. Those calls never reach Activity.</span>
          </Link>
          <div className="card card-dashed flex flex-col gap-2 p-5">
            <span className="text-[32px] leading-10 font-bold">?</span>
            <b>MCP servers on {members ?? 'your'} laptops</b>
            <span className="text-muted-foreground">What members installed themselves, which versions, and whether it matches what you approved.</span>
          </div>
        </div>
      </section>

      <section id="how" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <span className="kicker">What you’d see</span>
          <span className="badge b-pend">sample data</span>
        </div>
        <div className="card overflow-x-auto opacity-85">
          <table className="tbl min-w-[760px]">
            <thead>
              <tr>
                <th>Laptop</th>
                <th>Member</th>
                <th>AI tools found</th>
                <th>MCP servers</th>
                <th>Matches policy</th>
              </tr>
            </thead>
            <tbody>
              {[
                ['mbp-achen', 'Alice Chen', 'Cursor, Claude Code', '6 · 2 not approved', false],
                ['mbp-rpatel', 'Ravi Patel', 'Claude Code, VS Code', '4', true],
                ['win-lgomez', 'Leo Gomez', 'Cursor', '3', true],
              ].map(([host, who, tools, servers, ok]) => (
                <tr key={String(host)}>
                  <td className="mono text-[13px]">{host}</td>
                  <td>{who}</td>
                  <td>{tools}</td>
                  <td>{servers}</td>
                  <td>{ok ? <span className="badge b-allow">in sync</span> : <span className="badge b-deny">drift</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(240px,100%),1fr))]">
          {features.map(([title, body]) => (
            <div key={title} className="card flex flex-col gap-1 p-4">
              <b>{title}</b>
              <span className="text-muted-foreground">{body}</span>
            </div>
          ))}
        </div>
      </section>

      <section className="card flex flex-wrap items-center justify-between gap-4 p-6">
        <div className="flex flex-col gap-1">
          <b className="text-base">Everything you set up here carries over.</b>
          <span className="text-muted-foreground">Connectors, Policies and Teams apply to laptops on day one — nothing to rebuild.</span>
        </div>
        <a className="btn btn-primary" href={CONTACT}>
          Talk to us
        </a>
      </section>
    </div>
  )
}
