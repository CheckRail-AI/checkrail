'use client'

import type { TeamRef } from '@/components/connectors/types'

export type Audience = { allMembers: boolean; teamIds: string[] }

const people = (n: number) => `${n} member${n === 1 ? '' : 's'}`

export const isNobody = (a: Audience) => !a.allMembers && a.teamIds.length === 0

/** How many Members an audience reaches; Teams can overlap, so several Teams is an upper bound. */
export function reach(audience: Audience, teams: TeamRef[], members: number) {
  if (audience.allMembers) return { n: members, text: people(members) }
  const chosen = teams.filter((t) => audience.teamIds.includes(t.id))
  const n = chosen.reduce((sum, t) => sum + (t.memberCount ?? 0), 0)
  const text = `${chosen.length > 1 ? 'Up to ' : ''}${people(n)}`
  return { n, text }
}

/** "all members", "Engineering and Sales", or "nobody yet". */
export function whoText(audience: Audience, teams: TeamRef[]) {
  if (audience.allMembers) return 'all members'
  const names = teams.filter((t) => audience.teamIds.includes(t.id)).map((t) => t.name)
  if (names.length === 0) return 'nobody yet'
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

/** `whoText`, short enough for a button. */
export const whoShort = (audience: Audience, teams: TeamRef[]) =>
  audience.allMembers || audience.teamIds.length < 3 ? whoText(audience, teams) : `${audience.teamIds.length} teams`

/** Every Member, or chosen Teams. Controlled: the caller decides when a choice is saved. */
export function AudiencePicker({
  value,
  onChange,
  teams,
  members,
  legend = 'Teams',
  disabled = false,
}: {
  value: Audience
  onChange: (next: Audience) => void
  teams: TeamRef[]
  members: number
  legend?: string
  disabled?: boolean
}) {
  const row = 'flex cursor-pointer items-center gap-3 rounded-[10px] border border-border px-3.5 py-3'
  const box = 'size-[18px] accent-[var(--primary)]'
  return (
    <fieldset className="m-0 flex flex-col gap-2.5 border-0 p-0" disabled={disabled}>
      <legend className="label">{legend}</legend>
      <label className={row}>
        <input
          type="checkbox"
          className={box}
          checked={value.allMembers}
          onChange={(e) => onChange({ allMembers: e.target.checked, teamIds: e.target.checked ? [] : value.teamIds })}
        />
        <span className="flex-1">
          <b className="font-medium">All members</b>
        </span>
        <span className="mono text-xs text-muted-foreground">{people(members)}</span>
      </label>
      {value.allMembers
        ? null
        : teams.map((t) => (
            <label key={t.id} className={row}>
              <input
                type="checkbox"
                className={box}
                checked={value.teamIds.includes(t.id)}
                onChange={(e) =>
                  onChange({
                    allMembers: false,
                    teamIds: e.target.checked ? [...value.teamIds, t.id] : value.teamIds.filter((id) => id !== t.id),
                  })
                }
              />
              <span className="flex-1">
                <b className="font-medium">{t.name}</b>
              </span>
              <span className="mono text-xs text-muted-foreground">{people(t.memberCount ?? 0)}</span>
            </label>
          ))}
      {!value.allMembers && teams.length === 0 ? (
        <p className="m-0 text-muted-foreground">No Teams yet: create them under People → Teams, or choose all members.</p>
      ) : null}
    </fieldset>
  )
}
