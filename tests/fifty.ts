import { expect, test } from 'vitest'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { lightAt, type LaneGraph } from '../src/core/graph'
import { buildNetwork } from '../src/core/network'
import { importSite } from '../src/osm/assemble'
import { projection, type OsmData } from '../src/osm/roads'
import { suggestBoundary } from '../src/osm/site'
import { landOf, redesigns } from '../src/redesign'
import { assignFlows } from '../src/redesign/layout'
import { makeArrivals, type DemandSpec } from '../src/sim/demand'
import { MEASURED, RUNS, WARMUP, Watch, runOnce, sound } from '../src/sim/batch'
import { Sim } from '../src/sim/sim'

/** Two draws of fifty junctions and three of thirty ramps, picked by rule, not by hand: see tests/fifty/README.md. */
export interface Pick { id: string; kind: string; city: string; lat: number; lon: number; of: number }
const SETS = ['first', 'second', 'third', 'fourth', 'fifth']
/** Ids are unique within a set only, so they carry its name: "first/ramp-miami". */
export const picks: Pick[] = SETS.flatMap((set) => (JSON.parse(readFileSync(`tests/fifty/${set}/sites.json`, 'utf8')) as Pick[]).map((p) => ({ ...p, id: `${set}/${p.id}` })))
export const load = (id: string): OsmData => JSON.parse(gunzipSync(readFileSync(`tests/fifty/${id}.json.gz`)).toString())

export const open = (p: Pick) => {
  const data = load(p.id)
  const boundary = suggestBoundary(data, projection(data.center).project(p.lat, p.lon))
  if (!boundary) throw new Error('No junction found near the click.')
  return { data, boundary, site: importSite(data, boundary) }
}

/** Broken promises when traffic runs through a layout. Empty means it works. */
export function drive(graph: LaneGraph, demand: DemandSpec, seed = 1, until = WARMUP + MEASURED): string[] {
  const net = buildNetwork(graph)
  const bad: string[] = []
  const { lost } = assignFlows(net, demand)
  if (lost.length) bad.push(`no route: ${lost.slice(0, 3).join('; ')}`)
  const sim = new Sim(net, makeArrivals(demand, seed, until))
  let reds = 0
  const watch = new Watch(sim)
  sim.onCross = (_, c) => { if (c.signal && lightAt(c.signal, c.id, sim.time).light === 'red') reds++ }
  while (sim.vehicles.length || sim.time < until) {
    sim.step()
    if (Math.round(sim.time * 10) % 10 === 0) watch.look()
    if (watch.clashes.size && watch.frozen.size) break
    if (sim.time > until + 2500) break
  }
  if (watch.clashes.size) bad.push(`overlap x${watch.clashes.size}: ${[...watch.clashes][0]}`)
  if (watch.frozen.size) bad.push(`frozen: ${watch.frozen.size} cars`)
  if (reds) bad.push(`ran red x${reds}`)
  if (sim.faults.length) bad.push(`fault: ${sim.faults[0]}`)
  const m = sim.metrics()
  if (m.finished !== m.demanded && !watch.frozen.size) bad.push(`stuck: ${m.demanded - m.finished} of ${m.demanded} cars never left`)
  return bad
}

export interface Outcome { id: string; legs: number; junctions: number; issues: string[]; failures: string[]; designs: string[]; refused: string[]; seconds: number }

export function check(p: Pick): Outcome {
  const t = performance.now()
  const o: Outcome = { id: p.id, legs: 0, junctions: 0, issues: [], failures: [], designs: [], refused: [], seconds: 0 }
  const attempt = <T>(what: string, f: () => T): T | undefined => {
    try { return f() } catch (e) { o.failures.push(`${what}: ${(e as Error).message}`) }
  }
  const s = attempt('import', () => open(p))
  if (s) {
    const { site, data } = s
    const legs = Object.keys(site.net.entries)
    o.legs = new Set([...legs, ...Object.keys(site.graph.exits)]).size
    o.junctions = site.model.junctions.length
    o.issues = [...site.model.notes, ...site.issues]
    if (!Object.keys(site.demand.volumes).length) o.failures.push('import: nobody can drive through')
    for (const l of legs) if (!site.demand.volumes[l]) o.failures.push(`import: ${l} leads nowhere`)
    for (const f of attempt('current layout', () => drive(site.graph, site.demand)) ?? []) o.failures.push(`current layout: ${f}`)
    const r = attempt('redesigns', () => redesigns({ graph: site.graph, net: site.net, demand: site.demand, land: landOf(data) }))
    for (const d of r?.designs ?? []) {
      o.designs.push(d.id)
      for (const f of attempt(d.id, () => drive(d.graph, site.demand)) ?? []) o.failures.push(`${d.id}: ${f}`)
    }
    o.refused = (r?.refused ?? []).map((q) => `${q.id}: ${q.why}`)
  }
  o.seconds = Math.round((performance.now() - t) / 100) / 10
  return o
}

/**
 * Sites that still fail, with one layout that shows it: "current" or a redesign. The app must notice on its
 * own and refuse to rank those numbers. Remove a line when its site is fixed.
 */
export const KNOWN: Record<string, string> = {
  'fifth/ramp-albuquerque-2': 'current',
  'fifth/ramp-orlando-1': 'current',
  'fifth/ramp-philadelphia-1': 'current',
  'fifth/ramp-sanjose-1': 'current',
  'fifth/ramp-sanjose-2': 'meter',
  'fifth/ramp-seattle-1': 'current',
  'fifth/ramp-washingtondc-2': 'current',
  'first/ramp-albuquerque': 'timing',
  'first/ramp-huntsville': 'current',
  'first/ramp-seattle': 'current',
  'first/ramp-tucson': 'lanes',
  'first/signal-seattle': 'current',
  'fourth/ramp-albuquerque-1': 'current',
  'fourth/ramp-albuquerque-2': 'ban',
  'fourth/ramp-huntsville-1': 'current',
  'fourth/ramp-memphis-1': 'current',
  'fourth/ramp-orlando-1': 'current',
  'fourth/ramp-philadelphia-2': 'current',
  'fourth/ramp-sanjose-1': 'timing',
  'fourth/ramp-seattle-2': 'current',
  'fourth/ramp-washingtondc-1': 'timing',
  'second/many-seattle': 'current',
  'second/ramp-seattle': 'current',
  'second/ramp-washingtondc': 'current',
  'second/ring-albuquerque': 'current',
  'third/ramp-dallas-1': 'current',
  'third/ramp-denver-1': 'current',
  'third/ramp-memphis-1': 'current',
  'third/ramp-memphis-2': 'current',
  'third/ramp-sanjose-2': 'current',
}

/**
 * The app gives no warning here. Traffic creeps without quite stopping, or stops only after the app's own 18 minutes;
 * at fifth/ramp-tucson-1 one road has no way through, so no cars come from it.
 */
const UNSEEN = ['fifth/ramp-orlando-2', 'fifth/ramp-tucson-1', 'first/ramp-miami', 'third/ramp-miami-1']

/** An eighth of the sites, so test files can run side by side. */
export function checkPart(k: number) {
  test.each(picks.filter((_, i) => i % 8 === k).map((p) => [p.id, p] as const))('%s', (id, p) => {
    const bad = KNOWN[id]
    if (UNSEEN.includes(id)) return expect(check(p).failures).not.toEqual([])
    if (!bad) return expect(check(p).failures).toEqual([])
    const { site, data } = open(p)
    const graph = bad === 'current' ? site.graph
      : redesigns({ graph: site.graph, net: site.net, demand: site.demand, land: landOf(data) }).designs.find((d) => d.id === bad)!.graph
    const net = buildNetwork(graph)
    // As many runs as the app does.
    expect(Array.from({ length: RUNS }, (_, i) => i + 1).some((seed) => !sound([runOnce(net, site.demand, seed)]))).toBe(true)
  })
}
