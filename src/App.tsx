import { useMemo, useState } from 'react'
import { buildNetwork } from './core/network'
import { COLORS } from './render/draw'
import { SimCanvas } from './render/SimCanvas'
import { makeArrivals } from './sim/demand'
import { Sim, type Metrics } from './sim/sim'
import { sites } from './sites'

const RUN = 3600 // s of traffic per run
const clock = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`
const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

export function App() {
  const [siteId, setSiteId] = useState(sites[0].id)
  const [seed, setSeed] = useState(1)
  const [demand, setDemand] = useState(100)
  const [run, setRun] = useState(0)
  const [playing, setPlaying] = useState(!calm)
  const [speed, setSpeed] = useState(4)
  const [conflicts, setConflicts] = useState(false)
  const [metrics, setMetrics] = useState<Metrics>()

  const site = sites.find((s) => s.id === siteId)!
  const net = useMemo(() => buildNetwork(site.graph), [site])
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `run` restarts with the same inputs
  const sim = useMemo(() => new Sim(net, makeArrivals(site.demand, seed, RUN, demand / 100)), [net, site, seed, demand, run])
  const total = Object.values(site.demand.volumes).reduce((a, b) => a + b, 0) * (demand / 100)
  const done = (metrics?.time ?? 0) >= RUN - 0.05

  const stats = [
    { label: 'Mean delay', value: metrics?.demanded ? metrics.meanDelay.toFixed(1) : '–', unit: 's per vehicle' },
    { label: 'Throughput', value: metrics?.finished ? Math.round(metrics.throughput).toLocaleString('en-US') : '–', unit: 'vehicles per hour' },
    { label: 'Near misses', value: metrics ? String(metrics.nearMisses) : '–', unit: 'under 1.5 s to collision' },
  ]
  const focus = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sign'

  return (
    <div className="flex min-h-dvh flex-col bg-white text-ink lg:h-dvh lg:flex-row">
      <aside className="order-2 flex shrink-0 flex-col gap-6 p-4 lg:order-1 lg:w-84 lg:overflow-y-auto">
        <h1 className="rounded-lg bg-sign p-1.5 text-2xl leading-tight font-bold text-white">
          <span className="block rounded-md border-2 border-white px-3 pt-2.5 pb-1.5">Intersection Fixer</span>
        </h1>

        <fieldset>
          <legend className="mb-2 text-sm font-semibold">Test site</legend>
          <div className="flex flex-col gap-1">
            {sites.map((s) => (
              <label key={s.id} className={`cursor-pointer rounded-md px-3 py-2 has-focus-visible:outline-2 has-focus-visible:outline-sign ${s.id === siteId ? 'bg-sign/10' : 'hover:bg-black/4'}`}>
                <input type="radio" name="site" className="sr-only" checked={s.id === siteId} onChange={() => setSiteId(s.id)} />
                <span className={`block ${s.id === siteId ? 'font-semibold text-sign' : ''}`}>{s.name}</span>
                {s.id === siteId && <span className="mt-0.5 block text-sm text-ink/75">{s.about}</span>}
              </label>
            ))}
          </div>
        </fieldset>

        <div className="flex flex-col gap-4">
          <label className="block text-sm">
            <span className="flex justify-between"><span className="font-semibold">Traffic volume (assumed)</span><span className="tabular-nums">{Math.round(total).toLocaleString('en-US')} veh/h</span></span>
            <input type="range" min={25} max={200} step={5} value={demand} onChange={(e) => setDemand(+e.target.value)} className="mt-2 w-full accent-sign" />
          </label>
          <div className="flex items-end justify-between gap-3">
            <label className="text-sm">
              <span className="mb-1 block font-semibold">Random seed</span>
              <input type="number" min={0} max={9999} value={seed} onChange={(e) => setSeed(Math.max(0, Math.min(9999, Math.floor(+e.target.value) || 0)))} className={`h-10 w-24 rounded-md border border-ink/25 px-2 text-base tabular-nums ${focus}`} />
            </label>
            <label className="flex h-10 cursor-pointer items-center gap-2 text-sm">
              <input type="checkbox" checked={conflicts} onChange={(e) => setConflicts(e.target.checked)} className="size-4 accent-sign" />
              Show conflict points
            </label>
          </div>
        </div>

        <ul className="flex flex-wrap gap-x-4 gap-y-1.5 text-sm">
          {[
            [COLORS.moving, 'Moving'], [COLORS.slow, 'Under 11 mph'], [COLORS.stopped, 'Stopped'],
            ...(conflicts ? [['#ff5fa2', 'Crossing'], ['#8fd3ff', 'Merging']] : []),
          ].map(([color, name]) => (
            <li key={name} className="flex items-center gap-1.5">
              <span className="h-3 w-5 rounded-sm border border-ink/40" style={{ background: color }} />{name}
            </li>
          ))}
        </ul>

        <p className="text-sm text-ink/75 lg:mt-auto">
          <strong className="font-semibold text-ink">Simulated concept, not engineering advice.</strong> These four sites and their volumes are made up for testing. Cars only; no right turn on red.
        </p>
      </aside>

      <main className="order-1 flex min-w-0 flex-1 flex-col lg:order-2">
        <div className="h-[56dvh] min-h-72 lg:h-auto lg:flex-1">
          <SimCanvas net={net} sim={sim} playing={playing} speed={speed} conflicts={conflicts} until={RUN} onMetrics={setMetrics} />
        </div>
        <div className="flex flex-wrap items-center gap-x-8 gap-y-3 border-t border-ink/15 px-4 py-3">
          <div className="flex items-center gap-2">
            <button onClick={() => setPlaying(!playing)} disabled={done} className={`h-10 w-20 rounded-md bg-sign font-semibold text-white hover:bg-sign-dark disabled:opacity-50 ${focus}`}>
              {playing ? 'Pause' : 'Play'}
            </button>
            <button onClick={() => setRun(run + 1)} className={`h-10 rounded-md border border-ink/25 px-3 hover:bg-black/4 ${focus}`}>Restart</button>
            <select aria-label="Playback speed" value={speed} onChange={(e) => setSpeed(+e.target.value)} className={`h-10 rounded-md border border-ink/25 bg-white px-2 ${focus}`}>
              {[1, 2, 4, 8, 16].map((s) => <option key={s} value={s}>{s}×</option>)}
            </select>
            <span className="w-14 text-right tabular-nums" aria-label="Simulated time">{clock(metrics?.time ?? 0)}</span>
          </div>
          <dl className="flex flex-wrap gap-x-8 gap-y-2">
            {stats.map((s) => (
              <div key={s.label}>
                <dt className="text-sm text-ink/75">{s.label}</dt>
                <dd><span className="text-xl font-semibold tabular-nums">{s.value}</span> <span className="text-sm text-ink/75">{s.unit}</span></dd>
              </div>
            ))}
          </dl>
        </div>
      </main>
    </div>
  )
}
