import { expect, test } from 'vitest'
import { lightAt } from '../src/core/graph'
import { boxesOverlap } from '../src/core/geometry'
import { buildNetwork } from '../src/core/network'
import { strayOverlaps } from '../src/core/build'
import { sites } from '../src/sites'
import { makeArrivals } from '../src/sim/demand'
import { DT } from '../src/sim/driving'
import { Sim } from '../src/sim/sim'

export const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8]
const HOUR = 3600

/** Overlapping pairs right now, on the same bridge level. */
export function overlaps(sim: Sim): string[] {
  const out: string[] = []
  const b = sim.vehicles.map((v) => ({ v, ...sim.body(v) }))
  for (let i = 0; i < b.length; i++) {
    for (let j = i + 1; j < b.length; j++) {
      if (Math.abs(b[i].x - b[j].x) > 6 || Math.abs(b[i].y - b[j].y) > 6) continue
      if (Math.abs(b[i].level - b[j].level) < 0.5 && boxesOverlap(b[i], b[j])) {
        out.push(`${sim.time.toFixed(1)} s: #${b[i].v.id} on ${b[i].v.seg.id} and #${b[j].v.id} on ${b[j].v.seg.id}`)
      }
    }
  }
  return out
}

/** The safety and flow checks every site must pass. One file per site lets them run in parallel. */
export function checkSite(id: string) {
  const site = sites.find((s) => s.id === id)!
  const net = buildNetwork(site.graph)

  test('lanes and connectors only touch where they join or a conflict is modelled', () => {
    expect(strayOverlaps(site.graph)).toEqual([])
  })

  test.each(SEEDS)('moderate demand, seed %i: no overlap, no red-light running, no deadlock', (seed) => {
    const until = 900
    const sim = new Sim(net, makeArrivals(site.demand, seed, until))
    const ranRed: string[] = []
    sim.onCross = (v, c) => {
      if (c.signal && lightAt(c.signal, c.id, sim.time).light === 'red') ranRed.push(`#${v.id} ${c.id} at ${sim.time}`)
    }
    const hit: string[] = []
    // Every car must have left within ten minutes of the last arrival.
    while (sim.time < until || (sim.vehicles.length && sim.time < until + 600)) {
      sim.step()
      hit.push(...overlaps(sim))
    }
    expect(hit).toEqual([])
    expect(ranRed).toEqual([])
    expect(sim.faults).toEqual([])
    const m = sim.metrics()
    expect(m.demanded).toBeGreaterThan(100)
    expect(m.finished).toBe(m.demanded)
  })

  test('overloaded: still no overlap or red-light running', () => {
    const sim = new Sim(net, makeArrivals(site.demand, 1, 600, 4))
    let red = 0
    sim.onCross = (_, c) => { if (c.signal && lightAt(c.signal, c.id, sim.time).light === 'red') red++ }
    const hit: string[] = []
    for (let i = 0; i < 600 / DT; i++) {
      sim.step()
      hit.push(...overlaps(sim))
    }
    expect(hit).toEqual([])
    expect(red).toBe(0)
    expect(sim.faults).toEqual([])
  })

  test('default demand really is moderate: 45-75% of measured capacity', () => {
    const demand = Object.values(site.demand.volumes).reduce((a, b) => a + b, 0)
    const full = new Sim(net, makeArrivals(site.demand, 1, 1200, 4), { warmup: 300 }).run(1200).throughput
    expect(demand / full).toBeGreaterThan(0.45)
    expect(demand / full).toBeLessThan(0.75)
  })

  test('same seed gives the same run; another seed does not', () => {
    const trace = (seed: number) => {
      const sim = new Sim(net, makeArrivals(site.demand, seed, HOUR / 12))
      sim.run(HOUR / 12)
      return JSON.stringify([sim.metrics(), sim.vehicles.map((v) => [v.id, v.seg.id, v.s, v.v])])
    }
    expect(trace(7)).toBe(trace(7))
    expect(trace(7)).not.toBe(trace(8))
  })
}
