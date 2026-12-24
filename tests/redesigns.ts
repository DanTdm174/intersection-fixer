import { describe, expect, test } from 'vitest'
import { lightAt, type LaneGraph } from '../src/core/graph'
import { buildNetwork } from '../src/core/network'
import { landOf, redesigns } from '../src/redesign'
import { assignFlows, type Context } from '../src/redesign/layout'
import { makeArrivals } from '../src/sim/demand'
import { Sim } from '../src/sim/sim'
import { sites } from '../src/sites'
import { overlaps } from './helpers'
import { extract, place } from './real'

export function madeUp(id: string): Context {
  const s = sites.find((q) => q.id === id)!
  return { graph: s.graph, net: buildNetwork(s.graph), demand: s.demand }
}
export function real(file: string, lat: number, lon: number): Context {
  const s = place(file, lat, lon)
  return { graph: s.graph, net: s.net, demand: s.demand, land: landOf(extract(file)) }
}

export function safe(graph: LaneGraph, demand: Context['demand'], seed = 1, until = 420) {
  const net = buildNetwork(graph)
  expect(assignFlows(net, demand).lost).toEqual([])
  const sim = new Sim(net, makeArrivals(demand, seed, until))
  const reds: string[] = []
  sim.onCross = (v, c) => { if (c.signal && lightAt(c.signal, c.id, sim.time).light === 'red') reds.push(`#${v.id} ${c.id}`) }
  const hits: string[] = []
  while (sim.vehicles.length || sim.time < until) {
    sim.step()
    if (Math.round(sim.time * 10) % 3 === 0) hits.push(...overlaps(sim))
    if (sim.time > 2400) break
  }
  expect(hits).toEqual([])
  expect(reds).toEqual([])
  expect(sim.faults).toEqual([])
  const m = sim.metrics()
  expect(m.finished).toBe(m.demanded)
}

/** Every redesign offered here is safe, clears its traffic and leaves the site's edges alone. */
export function checkRedesigns(name: string, get: () => Context, expected: string[]) {
  describe(name, () => {
    const c = get()
    const before = JSON.stringify(c.graph)
    const { designs, refused } = redesigns(c)
    test('offers what fits and says why the rest does not', () => {
      expect(designs.map((d) => d.id)).toEqual(expected)
      expect(designs.length + refused.length).toBe(13)
      for (const r of refused) expect(r.why.length).toBeGreaterThan(10)
      expect(JSON.stringify(c.graph)).toBe(before)
    })
    test.each(designs.map((d) => [d.id, d] as const))('%s: same trips, no overlap, no red-light running, no lock-up', (_, d) => {
      expect(Object.keys(d.graph.entries)).toEqual(Object.keys(c.graph.entries))
      expect(Object.keys(d.graph.exits)).toEqual(Object.keys(c.graph.exits))
      for (const seed of [1, 2]) safe(d.graph, c.demand, seed)
    })
  })
}
