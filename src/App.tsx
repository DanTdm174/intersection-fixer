import { Suspense, lazy, useMemo, useRef, useState } from 'react'
import { buildNetwork } from './core/network'
import { importSite, type BuiltSite } from './osm/assemble'
import { applyEdits, confidence, countEdits, noEdits, siteTitle, type Edits } from './osm/edits'
import { LOAD_RADIUS, loadRoads } from './osm/overpass'
import { projection, type OsmData } from './osm/roads'
import { inUS, type Place } from './osm/search'
import { suggestBoundary, type Boundary } from './osm/site'
import { COLORS } from './render/draw'
import { landOf } from './redesign'
import { scaleTurns } from './redesign/layout'
import { SimCanvas, type Pane } from './render/SimCanvas'
import { samples, type Sample } from './samples'
import { scaled } from './sim/carry'
import { makeArrivals } from './sim/demand'
import { Sim, type Metrics } from './sim/sim'
import { sites } from './sites'
import { JunctionEditor, Tag, junctionLabel } from './ui/Editor'
import { Redesigns } from './ui/Redesigns'
import { SearchBox } from './ui/SearchBox'
import { useCarry } from './ui/useCarry'
import { useRedesigns } from './ui/useRedesigns'

/** Built for hosts that block outside requests: saved places only, no map. */
const OFFLINE = import.meta.env.VITE_OFFLINE === '1'
const MapView = OFFLINE ? undefined : lazy(() => import('./ui/MapView').then((m) => ({ default: m.MapView })))

const RUN = 3600 // s of traffic per run
const FT = 3.28084
const MAX_R = 560
const clock = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`
const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
const focus = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sign'
const item = 'w-full rounded-md px-3 py-2 text-left hover:bg-black/4 focus-visible:outline-2 focus-visible:outline-sign'

interface Area { data: OsmData; boundary: Boundary; at: [number, number] }

export function App() {
  const [area, setArea] = useState<Area>()
  const [testId, setTestId] = useState<string>()
  const [edits, setEdits] = useState<Edits>(noEdits)
  const [selected, setSelected] = useState<string>()
  const [junctionId, setJunctionId] = useState<string>()
  const [tab, setTab] = useState<'map' | 'sim'>(OFFLINE ? 'sim' : 'map')
  const [load, setLoad] = useState<{ text?: string; error?: string; retry?: () => void }>({})
  const [target, setTarget] = useState<{ lat: number; lon: number; zoom: number }>()
  const loading = useRef<AbortController>(null)

  const [seed, setSeed] = useState(1)
  const [picked, setPicked] = useState<number>() // the volume the user chose, in percent of the guess
  const [turning, setTurning] = useState(100)
  const [shown, setShown] = useState<string>()
  const [run, setRun] = useState(0)
  const [playing, setPlaying] = useState(!calm)
  const [speed, setSpeed] = useState(4)
  const [conflicts, setConflicts] = useState(false)
  const [metrics, setMetrics] = useState<Metrics[]>([])

  const test = sites.find((s) => s.id === testId)
  const built = useMemo<{ site?: BuiltSite; error?: string }>(() => {
    if (!area) return {}
    try {
      return { site: importSite(area.data, area.boundary, (m) => applyEdits(m, edits)) }
    } catch (e) {
      return { error: (e as Error).message }
    }
  }, [area, edits])
  const { site } = built
  const net = useMemo(() => (test ? buildNetwork(test.graph) : site?.net), [test, site])
  const base = test?.demand ?? site?.demand
  const checked = picked === undefined ? site : undefined
  const carry = useCarry(checked?.graph, checked?.demand)
  const demand = picked ?? (carry.status === 'done' ? carry.percent : 100)
  const spec = useMemo(() => {
    if (!base || !net) return undefined
    const turned = scaleTurns(net, base, turning / 100)
    return scaled(turned, demand)
  }, [base, net, turning, demand])
  const total = spec ? Object.values(spec.volumes).reduce((a, b) => a + b, 0) : 0

  const land = useMemo(() => (area ? landOf(area.data) : undefined), [area?.data])
  const context = useMemo(() => (net && spec ? { graph: net.graph, demand: spec, land } : undefined), [net, spec, land])
  const { study, start, stop } = useRedesigns(context)
  const design = study.designs.find((d) => d.id === shown)
  const after = useMemo(() => design && buildNetwork(design.graph), [design])
  const highlight = useMemo(() => (selected && site ? [...site.laneRoad].filter(([, r]) => r === selected).map(([l]) => l) : undefined), [selected, site])
  // Both layouts get the same arrivals. `run` restarts with the same inputs.
  const panes = useMemo(() => {
    if (!net || !spec) return undefined
    const arrivals = makeArrivals(spec, seed, RUN)
    const list: Pane[] = [{ id: 'before', label: after && 'Before', net, sim: new Sim(net, arrivals), highlight }]
    if (after && design) list.push({ id: design.id, label: `After: ${design.name}`, net: after, sim: new Sim(after, arrivals) })
    return list
  }, [net, spec, seed, after, design, highlight, run])
  const trust = useMemo(() => site && confidence(site), [site])
  const title = useMemo(() => site && siteTitle(site.model), [site])
  const junction = site && (site.model.junctions.find((j) => j.id === junctionId)
    ?? [...site.model.junctions].sort((a, b) => Number(b.control.v === 'signal') - Number(a.control.v === 'signal') || b.in.length - a.in.length)[0])

  const open = (data: OsmData, lat: number, lon: number) => {
    const boundary = suggestBoundary(data, projection(data.center).project(lat, lon))
    if (!boundary) return setLoad({ error: 'No junction within 800 feet of that spot. Try clicking closer to one.' })
    if (boundary.r > MAX_R) boundary.r = MAX_R
    setLoad({})
    setTestId(undefined)
    setEdits(noEdits)
    setPicked(undefined)
    setSelected(undefined)
    setJunctionId(undefined)
    setArea({ data, boundary, at: [lat, lon] })
  }
  const pick = async (lat: number, lon: number, fresh = false) => {
    loading.current?.abort()
    if (!inUS(lat, lon)) return setLoad({ error: 'That spot is outside the US, which is all this tool covers.' })
    const mine = (loading.current = new AbortController())
    setLoad({ text: 'Loading roads from OpenStreetMap' })
    try {
      const data = await loadRoads(lat, lon, { signal: mine.signal, fresh, onRetry: (n, of) => setLoad({ text: `OpenStreetMap is busy. Trying again (${n} of ${of})` }) })
      if (!mine.signal.aborted) open(data, lat, lon)
    } catch (e) {
      if (!mine.signal.aborted) setLoad({ error: (e as Error).message, retry: () => void pick(lat, lon, fresh) })
    }
  }
  const place = (p: Place) => {
    if (p.exact) void pick(p.lat, p.lon)
    setTarget({ lat: p.lat, lon: p.lon, zoom: 16 })
    setTab('map')
  }
  const openSample = async (s: Sample) => {
    loading.current?.abort()
    open(await s.load(), ...s.at)
  }
  const leave = () => {
    setArea(undefined)
    setTestId(undefined)
    setLoad({})
    if (!OFFLINE) setTab('map')
  }
  const select = (road: string | undefined) => {
    setSelected(road)
    const j = road && site?.model.junctions.find((q) => q.in.includes(road))
    if (j) setJunctionId(j.id)
  }
  const setBoundary = (b: Boundary) => {
    if (!area) return
    // Stay inside the area that was downloaded.
    const room = LOAD_RADIUS - 100 - Math.hypot(b.x, b.y)
    if (room < 20) return
    setArea({ ...area, boundary: { ...b, r: Math.max(15, Math.min(MAX_R, room, b.r)) } })
  }

  const stats = [
    { label: 'Mean delay', value: (m: Metrics) => (m.demanded ? m.meanDelay.toFixed(1) : '–'), unit: 's per vehicle' },
    { label: 'Throughput', value: (m: Metrics) => (m.finished ? Math.round(m.throughput).toLocaleString('en-US') : '–'), unit: 'vehicles per hour' },
    { label: 'Near misses', value: (m: Metrics) => String(m.nearMisses), unit: 'under 1.5 s to collision' },
  ]
  const time = metrics[0]?.time ?? 0
  const showSim = !!panes && (tab === 'sim' || !!test)

  return (
    <div className="flex min-h-dvh flex-col bg-white text-ink lg:h-dvh lg:flex-row">
      <aside className="order-2 flex shrink-0 flex-col gap-6 p-4 lg:order-1 lg:w-96 lg:overflow-y-auto">
        <h1 className="rounded-lg bg-sign p-1.5 text-2xl leading-tight font-bold text-white">
          <span className="block rounded-md border-2 border-white px-3 pt-2.5 pb-1.5">Intersection Fixer</span>
        </h1>

        {!OFFLINE && <SearchBox onPlace={place} />}
        <div aria-live="polite" className="-mt-3 empty:hidden">
          {load.text && <p className="flex items-center justify-between gap-2 text-sm"><span>{load.text}…</span><button className="h-9 rounded-md px-2 underline" onClick={() => { loading.current?.abort(); setLoad({}) }}>Cancel</button></p>}
          {load.error && <p className="text-sm text-[#a3271c]">{load.error} {load.retry && <button className="underline" onClick={load.retry}>Try again</button>}</p>}
        </div>

        {!area && !test && (
          <>
            {OFFLINE
              ? <p>This preview cannot reach map services, so search and the map are off. These real places are saved with their OpenStreetMap data.</p>
              : <p>Click any US junction on the map to read its layout from OpenStreetMap.</p>}
            <section>
              <h2 className="mb-1 text-sm font-semibold">Saved places</h2>
              <ul>{samples.map((s) => <li key={s.id}><button className={item} onClick={() => void openSample(s)}>{s.name}<span className="block text-sm text-ink/75">{s.what}</span></button></li>)}</ul>
            </section>
            <section>
              <h2 className="mb-1 text-sm font-semibold">Made-up test sites</h2>
              <ul>{sites.map((s) => <li key={s.id}><button className={item} onClick={() => setTestId(s.id)}>{s.name}</button></li>)}</ul>
            </section>
          </>
        )}

        {(area || test) && (
          <section className="flex flex-col gap-1">
            <button className="-ml-1 self-start rounded-md px-1 py-1 text-sm text-sign underline" onClick={leave}>All places</button>
            <h2 className="text-xl leading-snug font-bold">{test?.name ?? title ?? 'This site'}</h2>
            {test && <p className="text-sm text-ink/75">{test.about} Made up for testing.</p>}
            {built.error && <p className="text-sm text-[#a3271c]">{built.error} Try a different boundary.</p>}
          </section>
        )}

        {showSim && (
          <Redesigns study={study} checking={carry.status === 'checking'} shown={design?.id} real={!test} onStart={() => { setShown(undefined); start() }} onStop={stop}
            onShow={setShown} />
        )}

        {showSim && (
          <section className="flex flex-col gap-4">
            <h2 className="text-lg font-bold">Traffic</h2>
            <label className="block text-sm">
              <span className="flex items-center justify-between"><span className="font-semibold">Volume <Tag src="assumed" /></span><span className="tabular-nums">{Math.round(total).toLocaleString('en-US')} veh/h</span></span>
              <input type="range" min={25} max={200} step={5} value={demand} onChange={(e) => setPicked(+e.target.value)} className="mt-2 w-full accent-sign" />
              {site && <span className="block text-ink/75">Guessed from road class and lanes. OpenStreetMap has no traffic counts.</span>}
              {carry.status === 'done' && demand < 100 && <span className="mt-1 block">{carry.jams ? `Set to ${demand}% of the guess, and today’s layout still jams in the model.` : `Set to ${demand}% of the guess. More than that jams today’s layout in the model.`}</span>}
            </label>
            <label className="block text-sm">
              <span className="flex items-center justify-between"><span className="font-semibold">Turning traffic <Tag src="assumed" /></span><span className="tabular-nums">{turning}% of the guess</span></span>
              <input type="range" min={0} max={300} step={10} value={turning} onChange={(e) => setTurning(+e.target.value)} className="mt-2 w-full accent-sign" />
              {study.status !== 'idle' && <span className="text-ink/75">Changing volume or turning clears the comparison.</span>}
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
          </section>
        )}

        {site && trust && area && (OFFLINE || !showSim) && (
          <>
            <section>
              <p><strong className={`font-semibold ${{ High: 'text-sign', Medium: 'text-[#8a5a00]', Low: 'text-[#a3271c]' }[trust.level]}`}>{trust.level} confidence</strong> in this layout</p>
              <ul className="mt-1 list-disc pl-5 text-sm text-ink/75 marker:text-ink/40">{[...trust.reasons, ...new Set(site.model.notes)].map((r) => <li key={r}>{r}</li>)}</ul>
            </section>
            <label className="block text-sm">
              <span className="flex justify-between"><span className="font-semibold">Site boundary</span><span className="tabular-nums">{Math.round((area.boundary.r * FT) / 10) * 10} ft radius</span></span>
              <input type="range" min={15} max={MAX_R} step={5} value={area.boundary.r} onChange={(e) => setBoundary({ ...area.boundary, r: +e.target.value })} className="mt-2 w-full accent-sign" />
              {!OFFLINE && <span className="text-ink/75">Drag the green dot on the map to move it.</span>}
            </label>
            {!OFFLINE && <button onClick={() => setTab('sim')} className={`h-11 rounded-md bg-sign px-4 font-semibold text-white hover:bg-sign-dark ${focus}`}>Simulate and redesign</button>}
            {junction && (
              <section className="flex flex-col gap-3">
                <div className="flex items-baseline justify-between">
                  <h2 className="text-lg font-bold">Check the layout</h2>
                  {countEdits(edits) > 0 && <button className="text-sm text-sign underline" onClick={() => setEdits(noEdits)}>Undo all edits</button>}
                </div>
                {site.model.junctions.length > 1 && (
                  <label className="text-sm"><span className="mb-1 block font-semibold">Junction ({site.model.junctions.length} in this site)</span>
                    <select value={junction.id} onChange={(e) => { setJunctionId(e.target.value); setSelected(undefined) }} className={`h-10 w-full rounded-md border border-ink/25 bg-white px-2 text-base ${focus}`}>
                      {site.model.junctions.map((j, i) => <option key={j.id} value={j.id}>{i + 1}. {junctionLabel(j, site)}</option>)}
                    </select>
                  </label>
                )}
                <JunctionEditor site={site} junction={junction} selected={selected} edits={edits} onSelect={select} onEdit={setEdits} />
              </section>
            )}
          </>
        )}

        <footer className="text-sm text-ink/75 lg:mt-auto">
          <p><strong className="font-semibold text-ink">Simulated concept, not engineering advice.</strong> Cars only; no right turn on red.</p>
          <p className="mt-1">
            Map data © <a className="underline" href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>
            {area?.data.fetched && <>, downloaded {area.data.fetched}. {!OFFLINE && <button className="underline" onClick={() => void pick(...area.at, true)}>Download again</button>}</>}
          </p>
        </footer>
      </aside>

      <main className="order-1 flex min-w-0 flex-1 flex-col lg:order-2">
        {site && !OFFLINE && !test && (
          <div role="tablist" aria-label="View" className="flex gap-1 border-b border-ink/15 px-3 pt-2">
            {([['map', 'Map'], ['sim', 'Simulation']] as const).map(([id, name]) => (
              <button key={id} role="tab" aria-selected={tab === id} onClick={() => setTab(id)} className={`h-10 border-b-3 px-4 ${tab === id ? 'border-sign font-semibold' : 'border-transparent hover:bg-black/4'} ${focus}`}>{name}</button>
            ))}
          </div>
        )}
        <div className="relative h-[56dvh] min-h-72 lg:h-auto lg:flex-1">
          {MapView && (
            <div className={`absolute inset-0 ${showSim ? 'invisible' : ''}`}>
              <Suspense fallback={<p className="p-4">Loading map…</p>}>
                <MapView site={site} center={area?.data.center} boundary={area?.boundary} selected={selected} target={target} onPick={(lat, lon) => void pick(lat, lon)} onSelect={select} onMove={setBoundary} />
              </Suspense>
            </div>
          )}
          {showSim && (
            <div className="absolute inset-0">
              <SimCanvas panes={panes} playing={playing} speed={speed} conflicts={conflicts} until={RUN} onMetrics={setMetrics} viewKey={test?.id ?? `${area?.at}`} />
            </div>
          )}
          {OFFLINE && !showSim && <div className="grid h-full place-items-center bg-[#dfe4d8] p-6 text-center">Choose a place to see its layout and traffic.</div>}
        </div>
        {showSim && (
          <div className="flex flex-wrap items-center gap-x-8 gap-y-3 border-t border-ink/15 px-4 py-3">
            <div className="flex items-center gap-2">
              <button onClick={() => setPlaying(!playing)} disabled={time >= RUN - 0.05} className={`h-10 w-20 rounded-md bg-sign font-semibold text-white hover:bg-sign-dark disabled:opacity-50 ${focus}`}>{playing ? 'Pause' : 'Play'}</button>
              <button onClick={() => setRun(run + 1)} className={`h-10 rounded-md border border-ink/25 px-3 hover:bg-black/4 ${focus}`}>Restart</button>
              <select aria-label="Playback speed" value={speed} onChange={(e) => setSpeed(+e.target.value)} className={`h-10 rounded-md border border-ink/25 bg-white px-2 ${focus}`}>
                {[1, 2, 4, 8, 16].map((s) => <option key={s} value={s}>{s}×</option>)}
              </select>
              <span className="w-14 text-right tabular-nums" aria-label="Simulated time">{clock(time)}</span>
            </div>
            <table className="text-left tabular-nums">
              <caption className="sr-only">Results of the run on screen</caption>
              <thead><tr className="text-sm text-ink/75">
                {panes.length > 1 && <th className="pr-4 font-normal">This run</th>}
                {stats.map((s) => <th key={s.label} scope="col" className="pr-6 font-normal">{s.label}<span className="hidden xl:inline">, {s.unit}</span></th>)}
              </tr></thead>
              <tbody>{panes.map((p, i) => (
                <tr key={p.id}>
                  {panes.length > 1 && <th scope="row" className="pr-4 text-sm font-semibold">{i ? 'After' : 'Before'}</th>}
                  {stats.map((s) => <td key={s.label} className={`font-semibold ${panes.length > 1 ? 'text-base' : 'text-xl'}`}>{metrics[i] ? s.value(metrics[i]) : '–'}</td>)}
                </tr>
              ))}</tbody>
            </table>
            <ul className="flex flex-wrap gap-x-4 gap-y-1.5 text-sm">
              {[[COLORS.moving, 'Moving'], [COLORS.slow, 'Under 11 mph'], [COLORS.stopped, 'Stopped'], ...(conflicts ? [['#ff5fa2', 'Crossing'], ['#8fd3ff', 'Merging']] : [])].map(([color, name]) => (
                <li key={name} className="flex items-center gap-1.5"><span className="h-3 w-5 rounded-sm border border-ink/40" style={{ background: color }} />{name}</li>
              ))}
            </ul>
          </div>
        )}
        {!showSim && site && (
          <ul className="flex flex-wrap gap-x-5 gap-y-1.5 border-t border-ink/15 px-4 py-3 text-sm">
            {[['#4a5258', 'Lanes from the map'], ['#d9822b', 'Lanes assumed'], ['#2f6fd0', 'Edited'], ['#ffc02e', 'Selected approach']].map(([c, n]) => (
              <li key={n} className="flex items-center gap-1.5"><span className="h-1.5 w-6 rounded-sm" style={{ background: c }} />{n}</li>
            ))}
          </ul>
        )}
      </main>
    </div>
  )
}
