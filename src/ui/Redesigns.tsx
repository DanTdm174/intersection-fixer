import type { Study } from './useRedesigns'
import { BEFORE } from './useRedesigns'
import { RUNS, flaw, sound, summary, verdict, type RunResult } from '../sim/batch'

const focus = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sign'
const secs = (v: number) => (v < 10 ? v.toFixed(1) : String(Math.round(v)))
const count = (v: number) => Math.round(v).toLocaleString('en-US')

interface Props {
  study: Study
  /** Still finding out how much traffic to assume. */
  checking: boolean
  shown?: string
  onShow: (id: string | undefined) => void
  onStart: () => void
  onStop: () => void
  /** The site comes from the map, so its signal timing is a guess. */
  real: boolean
}

interface Row { id: string; name: string; notes: string[]; runs: RunResult[] }

export function Redesigns({ study, checking, shown, onShow, onStart, onStop, real }: Props) {
  const { status, designs, refused, runs, total } = study
  const done = Object.values(runs).reduce((t, r) => t + r.length, 0)
  const before = runs[BEFORE] ?? []
  const delay = (r: RunResult[]) => summary(r.map((q) => q.delay))
  const rows: Row[] = designs.map((d) => ({ ...d, runs: runs[d.id] ?? [] }))
  const ready = status === 'done'
  const usable = sound(before)
  if (ready) rows.sort((a, b) => Number(sound(b.runs)) - Number(sound(a.runs)) || delay(a.runs).mean - delay(b.runs).mean)
  const max = Math.max(1, ...[before, ...rows.map((r) => r.runs)].filter((r) => r.length).map((r) => delay(r).high))
  const best = ready && rows.length && sound(rows[0].runs) ? verdict(before, rows[0].runs).verdict : undefined

  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-lg font-bold">Redesigns</h2>
      {status === 'idle' && (
        <>
          <p className="text-sm text-ink/75">Tries each redesign on this site, then runs {RUNS} simulations of every one with the same cars and drivers.</p>
          <button onClick={onStart} disabled={checking} className={`h-11 rounded-md bg-sign px-4 font-semibold text-white hover:bg-sign-dark disabled:opacity-60 ${focus}`}>Find redesigns</button>
          {checking && <p className="text-sm" role="status">Checking how much traffic today’s layout can carry</p>}
        </>
      )}
      {status === 'failed' && <p className="text-sm text-[#a3271c]">The comparison stopped: {study.error} <button className="underline" onClick={onStart}>Try again</button></p>}
      {status === 'working' && (
        <div className="text-sm">
          <div className="flex items-center justify-between"><span>{total ? `Simulating, ${done} of ${total} runs` : 'Checking what fits'}</span><button className="h-9 rounded-md px-2 underline" onClick={onStop}>Cancel</button></div>
          <progress className="mt-1 h-1.5 w-full accent-sign" aria-label="Simulation progress" value={total ? done : undefined} max={total || undefined} />
        </div>
      )}
      <p className="sr-only" aria-live="polite">{ready ? 'Comparison finished.' : ''}</p>
      {ready && !rows.length && <p>No redesign was found for this site. The current layout is simulated as it is.</p>}
      {!usable && (
        <p className="rounded-md border-2 border-[#a3271c] p-3 text-sm"><strong className="font-semibold">Don’t trust these numbers.</strong> {flaw(before) === 'clash' ? 'The mapped lanes overlap here, so simulated cars pass through each other. Try a smaller boundary or check the lane counts.' : 'Simulated traffic locks up here, which real drivers would sort out. Try a smaller boundary or less traffic.'}</p>
      )}
      {ready && usable && rows.length > 0 && best !== 'better' && <p className="font-semibold">None of these beats the current layout.</p>}

      {(ready || rows.length > 0) && (
        <div>
          <p className="mb-1 text-sm text-ink/75">Delay per vehicle: average and range of {RUNS} runs</p>
          <ul className="flex flex-col gap-1">
            <li><Item name="Current layout" runs={before} max={max} on={!shown} onClick={() => onShow(undefined)} /></li>
            {rows.map((r) => (
              <li key={r.id}><Item name={r.name} runs={r.runs} max={max} on={shown === r.id} onClick={() => onShow(r.id)} before={ready && usable ? before : undefined} notes={r.notes} /></li>
            ))}
          </ul>
        </div>
      )}
      {ready && refused.length > 0 && (
        <details className="text-sm">
          <summary className={`cursor-pointer py-1 font-semibold ${focus}`}>Does not work here ({refused.length})</summary>
          <dl className="mt-1 flex flex-col gap-2">{refused.map((r) => <div key={r.id}><dt className="font-semibold">{r.name}</dt><dd className="text-ink/75">{r.why}</dd></div>)}</dl>
        </details>
      )}
      {ready && real && usable && rows.length > 0 && <p className="text-sm text-ink/75">Today’s volumes, turn shares and signal timing are assumed, so these gains are too.</p>}
    </section>
  )
}

function Item({ name, runs, max, on, onClick, before, notes }: { name: string; runs: RunResult[]; max: number; on: boolean; onClick: () => void; before?: RunResult[]; notes?: string[] }) {
  const d = runs.length ? summary(runs.map((r) => r.delay)) : undefined
  const near = runs.length ? summary(runs.map((r) => r.near)) : undefined
  const flow = runs.length ? summary(runs.map((r) => r.throughput)) : undefined
  const ok = sound(runs)
  const v = before && d && ok ? verdict(before, runs) : undefined
  const old = before && summary(before.map((r) => r.delay)).mean
  const oldNear = before && summary(before.map((r) => r.near)).mean
  const pct = v && old ? Math.round((Math.abs(v.change) / old) * 100) : 0
  const x = (n: number) => `${(n / max) * 100}%`
  return (
    <button aria-pressed={on} onClick={onClick} className={`w-full rounded-md border-2 px-3 py-2 text-left ${on ? 'border-sign bg-sign/5' : 'border-transparent hover:bg-black/4'} ${focus}`}>
      <span className="flex items-baseline justify-between gap-3">
        <span className="font-semibold">{name}</span>
        <span className="shrink-0 font-semibold tabular-nums">{d ? `${secs(d.mean)} s` : '–'}</span>
      </span>
      {d && (
        <span className="relative my-1.5 block h-3" title={`${secs(d.low)} to ${secs(d.high)} s across ${runs.length} runs`}>
          <span className="absolute inset-x-0 top-1/2 h-px bg-ink/15" />
          <span className="absolute top-1/2 h-1 -translate-y-1/2 rounded-full bg-ink/40" style={{ left: x(d.low), width: `max(4px, ${x(d.high - d.low)})` }} />
          <span className={`absolute top-1/2 size-3 -translate-1/2 rounded-full border-2 border-white ${notes ? 'bg-sign' : 'bg-ink'}`} style={{ left: x(d.mean) }} />
        </span>
      )}
      {v && (
        <span className={`block text-sm font-semibold ${{ better: 'text-sign', worse: 'text-[#a3271c]', same: 'text-ink' }[v.verdict]}`}>
          {v.verdict === 'same' ? 'No clear difference in delay' : v.verdict === 'better' ? `Better: ${secs(-v.change)} s less delay (${pct}%)` : `Worse: ${secs(v.change)} s more delay (${pct}%)`}
        </span>
      )}
      {before && !ok && <span className="block text-sm font-semibold text-[#a3271c]">Not ranked: {flaw(runs) === 'clash' ? 'simulated cars pass through each other' : 'simulated traffic locks up'} in this layout</span>}
      {near && flow && <span className="block text-sm text-ink/75 tabular-nums">{secs(d!.low)}–{secs(d!.high)} s range, {count(flow.mean)} vehicles/h, {count(near.mean)} near {Math.round(near.mean) === 1 ? 'miss' : 'misses'}</span>}
      {near && oldNear !== undefined && near.mean > oldNear * 1.5 + 3 && <span className="block text-sm font-semibold text-[#8a5a00]">More near misses than the current layout ({count(oldNear)})</span>}
      {on && notes?.map((n) => <span key={n} className="mt-1 block text-sm">{n}</span>)}
    </button>
  )
}
