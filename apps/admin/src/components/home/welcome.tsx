import { X } from 'lucide-react'
import type { HomeData } from '@/components/home/live-map'

const n = (x: number) => x.toLocaleString()
const plural = (x: number, one: string) => `${n(x)} ${x === 1 ? one : `${one}s`}`

function greeting(name: string | undefined) {
  const hour = new Date().getHours()
  const hello = hour < 5 || hour >= 18 ? 'Good evening' : hour < 12 ? 'Good morning' : 'Good afternoon'
  // An account made from an email link may carry the address as its name.
  const first = name && !name.includes('@') ? name.trim().split(/\s+/)[0] : ''
  return first ? `${hello}, ${first}` : hello
}

function summary(data: HomeData, week: NonNullable<HomeData['week']>) {
  if (week.calls) {
    const checked = `CheckRail checked ${plural(week.calls, 'call')} in the last 7 days`
    return week.denied ? `${checked} and stopped ${n(week.denied)} that your policy doesn’t allow.` : `${checked}. Nothing needed stopping.`
  }
  if (!data.connectors.length) return 'Welcome to CheckRail. You choose what AI tools can reach here, one connector at a time. Start whenever you’re ready.'
  if (!data.aiTools.length) return 'Your connectors are in place. Connect an AI tool and its calls show up here.'
  return 'It’s been a quiet week: no calls in the last 7 days. Everything is ready when your team is.'
}

/** A hello and what CheckRail did this week. No row of zeros: the tiles wait for the first call. */
export function Welcome({ data, week, name, onHide }: { data: HomeData; week: NonNullable<HomeData['week']>; name?: string; onHide: () => void }) {
  const tiles = [
    { label: 'Calls checked', value: week.calls, sub: 'last 7 days' },
    { label: 'Stopped by policy', value: week.denied, sub: 'last 7 days' },
    { label: 'People using AI tools', value: week.people, sub: 'last 7 days' },
    { label: 'Accounts linked', value: data.linkedAccounts, sub: 'tokens stored encrypted' },
  ]
  return (
    <section className="card flex flex-col gap-4 px-6 py-5" aria-labelledby="welcome-title">
      <div className="flex items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h2 id="welcome-title" className="m-0 text-lg leading-[26px] font-semibold">
            {greeting(name)}
          </h2>
          <p className="m-0 text-muted-foreground">{summary(data, week)}</p>
        </div>
        <button type="button" className="btn btn-ghost btn-sm shrink-0 px-2" aria-label="Hide welcome" title="Hide" onClick={onHide}>
          <X className="size-4" aria-hidden />
        </button>
      </div>
      {week.calls ? (
        <dl className="m-0 grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(130px,1fr))]">
          {tiles.map((t) => (
            <div key={t.label} className="flex flex-col gap-0.5 rounded-[10px] border border-border px-4 py-3">
              <dt className="text-[13px] text-muted-foreground">{t.label}</dt>
              <dd className="m-0 text-2xl leading-8 font-semibold">{n(t.value)}</dd>
              <dd className="m-0 text-xs text-muted-foreground">{t.sub}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </section>
  )
}
