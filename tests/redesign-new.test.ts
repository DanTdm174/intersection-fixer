import { expect, test } from 'vitest'
import { Path, dist, wrap } from '../src/core/geometry'
import type { LaneGraph } from '../src/core/graph'
import { buildNetwork } from '../src/core/network'
import { retiming, type Result } from '../src/redesign/changes'
import { divergingDiamond, longerMerges, rampMeters, rampRoundabouts } from '../src/redesign/interchange'
import { junctionsOf, legsOf, mainJunction, type Context } from '../src/redesign/layout'
import { moveLeg, realign } from '../src/redesign/legs'
import { medianUturn, restrictedCrossing } from '../src/redesign/uturns'
import { runOnce } from '../src/sim/batch'
import { makeArrivals } from '../src/sim/demand'
import { Sim } from '../src/sim/sim'
import { madeUp, real } from './redesigns'

const why = (r: Result) => ('no' in r ? r.no : 'built')
const built = (r: Result) => {
  if ('no' in r) throw new Error(r.no)
  return r.graph
}
const main = (c: Context, g: LaneGraph) => mainJunction(junctionsOf(g, buildNetwork(g), c.demand))!
const phases = (g: LaneGraph) => g.signals.map((s) => s.phases.length)
const length = (g: LaneGraph, id: string) => new Path(g.lanes.find((l) => l.id === id)!.pts).length
const square = (x: number, y: number, h = 10) => [{ x: x - h, y: y - h }, { x: x + h, y: y - h }, { x: x + h, y: y + h }, { x: x - h, y: y + h }]
/** Largest heading change over a connector, so 0 is straight on and 180 a U-turn. */
const swing = (g: LaneGraph, id: string) => {
  const p = new Path(g.connectors.find((c) => c.id === id)!.pts)
  const d = Math.abs(p.at(0).h - p.at(p.length).h) % (2 * Math.PI)
  return (Math.min(d, 2 * Math.PI - d) * 180) / Math.PI
}
const busier = (c: Context, k: number): Context => ({ ...c, demand: { ...c.demand, volumes: Object.fromEntries(Object.entries(c.demand.volumes).map(([l, v]) => [l, v * k])) } })

test('median U-turns: no left turns at the junction, and U-turns yield', () => {
  const c = madeUp('four-leg')
  const g = built(medianUturn(c))
  const turns = g.connectors.filter((q) => swing(g, q.id) > 150)
  expect(turns.length).toBe(2)
  for (const t of turns) expect(t.control.kind).toBe('yield')
  expect(Math.max(...phases(g))).toBe(2)
  // Traffic keeps right, so a left turn is a large swing counter-clockwise.
  for (const q of main(c, g).conns) {
    const p = new Path(q.pts)
    expect(wrap(p.at(p.length).h - p.at(0).h)).toBeLessThan(0.6)
  }
})

test('U-turn designs refuse sites without the room, the legs or the traffic for them', () => {
  expect(why(medianUturn(madeUp('three-leg')))).toMatch(/no signal/)
  expect(why(medianUturn(real('carmel', 39.978391, -86.127055)))).toMatch(/too narrow/)
  expect(why(restrictedCrossing(madeUp('five-leg')))).toMatch(/four legs/)
  expect(why(restrictedCrossing(real('vannuys', 34.18665, -118.44875)))).toMatch(/too busy/)
})

test('realigning opens the tightest angle and leaves the far ends of the roads alone', () => {
  const c = madeUp('five-leg')
  const g = built(realign(c))
  const tight = (q: LaneGraph) => {
    const a = legsOf(q, main(c, q)).map((l) => l.angle).sort((x, y) => x - y)
    return Math.min(...a.map((v, i) => (i ? v - a[i - 1] : v - a[a.length - 1] + 2 * Math.PI)))
  }
  expect(tight(g)).toBeGreaterThan(tight(c.graph) + 0.1)
  for (const ids of Object.values(c.graph.entries)) for (const id of ids) {
    expect(dist(g.lanes.find((l) => l.id === id)!.pts[0], c.graph.lanes.find((l) => l.id === id)!.pts[0])).toBeLessThan(0.5)
  }
  expect(why(realign(madeUp('four-leg')))).toMatch(/already meet/)
})

test('moving the quietest leg leaves one leg fewer at the junction and stops it at its new one', () => {
  const c = madeUp('five-leg')
  const r = moveLeg(c)
  const g = built(r)
  expect(legsOf(g, main(c, g)).length).toBe(4)
  expect('notes' in r && r.notes[0]).toMatch(/^Southwest/)
  for (const id of c.graph.entries.Southwest) for (const q of g.connectors.filter((x) => x.from === id)) expect(q.control.kind).toBe('stop')
  expect(why(moveLeg(madeUp('four-leg')))).toMatch(/five legs/)
})

test('building outlines stop a realigned or moved leg', () => {
  const c = madeUp('five-leg')
  // Buildings everywhere but on the present roads.
  const roads = [...c.graph.lanes.map((l) => l.pts), ...c.graph.connectors.map((q) => q.pts)].map((p) => new Path(p))
  const buildings = []
  for (let x = -150; x <= 150; x += 6) for (let y = -150; y <= 150; y += 6) if (roads.every((p) => p.project({ x, y }).d > 6)) buildings.push(square(x, y, 2.5))
  const land = { buildings, at: { x: 0, y: 0 }, r: 300 }
  expect(why(realign({ ...c, land }))).toMatch(/building/)
  // The last place tried may fail for another reason first, but nothing may be built through a building.
  expect(why(moveLeg({ ...c, land }))).toMatch(/does not fit/)
  expect(why(moveLeg(c))).toBe('built')
})

test('diverging diamond: left turns onto the freeway cross nobody', () => {
  const c = madeUp('diamond')
  const g = built(divergingDiamond(c))
  const net = buildNetwork(g)
  const ramps = new Set(['w.on', 'e.on'])
  const onto = [...net.conns.values()].filter((q) => ramps.has(q.to.id))
  expect(onto.length).toBeGreaterThanOrEqual(4)
  for (const q of onto) {
    const crossed = q.crossings.map((x) => x.other.to.id).filter((id) => !ramps.has(id))
    expect(crossed).toEqual([])
  }
  expect(phases(g)).toEqual([2, 2])
})

test('diverging diamond pays off only with heavy left turns onto the ramps', () => {
  const c = madeUp('diamond')
  const turns = { ...c.demand.turns, West: { East: 25, 'Freeway south': 15, 'Freeway north': 60 }, East: { West: 25, 'Freeway north': 15, 'Freeway south': 60 } }
  const heavy: Context = { ...c, demand: { volumes: { ...c.demand.volumes, West: 1000, East: 1000 }, turns } }
  const delay = (g: LaneGraph, k: Context) => {
    const net = buildNetwork(g)
    return [1, 2].reduce((t, s) => t + runOnce(net, k.demand, s).delay, 0) / 2
  }
  expect(delay(built(divergingDiamond(heavy)), heavy)).toBeLessThan(delay(built(retiming(heavy)), heavy) * 0.8)
  expect(delay(built(divergingDiamond(c)), c)).toBeGreaterThan(delay(built(retiming(c)), c))
})

test('interchange designs are not offered elsewhere', () => {
  for (const make of [divergingDiamond, rampRoundabouts]) {
    expect(why(make(madeUp('four-leg')))).toMatch(/ordinary diamond/)
    // Already a diverging diamond, the first in the country.
    expect(why(make(real('springfield', 37.25, -93.3103)))).toMatch(/ordinary diamond/)
  }
  for (const make of [rampMeters, longerMerges]) expect(why(make(madeUp('four-leg')))).toMatch(/No ramp merges/)
})

test('ramp roundabouts replace both signals', () => {
  const g = built(rampRoundabouts(madeUp('diamond')))
  expect(g.signals).toEqual([])
  expect(g.islands?.length).toBe(2)
})

test('ramp meters: not on a quiet freeway, and one car per green on a busy one', () => {
  const c = madeUp('diamond')
  expect(why(rampMeters(c))).toMatch(/only adds delay/)
  const busy = busier(c, 1.5)
  const g = built(rampMeters(busy))
  const meters = g.signals.filter((s) => s.id.startsWith('meter'))
  expect(meters.length).toBeGreaterThan(0)
  const sim = new Sim(buildNetwork(g), makeArrivals(busy.demand, 1, 500))
  const greens = new Map<string, number>()
  sim.onCross = (_, q) => {
    const m = q.signal && meters.find((s) => s.id === q.signal!.id)
    if (!m) return
    const cycle = m.phases.reduce((t, p) => t + p.green + p.yellow + p.allRed, 0)
    const key = `${m.id} ${Math.floor((sim.time + 1e-6) / cycle)}`
    greens.set(key, (greens.get(key) ?? 0) + 1)
  }
  while (sim.time < 500) sim.step()
  expect(greens.size).toBeGreaterThan(20)
  expect(Math.max(...greens.values())).toBe(1)
})

test('longer merge lanes grow to at most about 1,200 ft beside the freeway', () => {
  const c = madeUp('diamond')
  const g = built(longerMerges(c))
  for (const id of ['w.on', 'e.on']) {
    expect(length(g, id)).toBeGreaterThan(length(c.graph, id) + 30)
    expect(length(g, id)).toBeLessThan(length(c.graph, id) + 366)
  }
})
