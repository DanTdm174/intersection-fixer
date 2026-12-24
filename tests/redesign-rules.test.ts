import { expect, test } from 'vitest'
import { buildNetwork } from '../src/core/network'
import { importSite } from '../src/osm/assemble'
import type { OsmData } from '../src/osm/roads'
import { turnBan } from '../src/redesign/changes'
import { scaleTurns, type Context } from '../src/redesign/layout'
import { roundabout } from '../src/redesign/roundabout'
import { runOnce, summary, verdict, type RunResult } from '../src/sim/batch'
import { makeArrivals } from '../src/sim/demand'
import { place } from './real'
import { madeUp, safe } from './redesigns'

const why = (r: object) => ('no' in r ? String(r.no) : 'built')
const square = (x: number, y: number, h = 8) => [{ x: x - h, y: y - h }, { x: x + h, y: y - h }, { x: x + h, y: y + h }, { x: x - h, y: y + h }]

test('a roundabout needs clear ground', () => {
  const c = madeUp('four-leg')
  const land = (x: number, y: number) => ({ buildings: [square(x, y)], at: { x: 0, y: 0 }, r: 160 })
  expect(why(roundabout({ ...c, land: land(24, 24) }, 1))).toMatch(/building is in the way/)
  const free = roundabout({ ...c, land: land(90, 90) }, 1)
  expect(why(free)).toBe('built')
  expect('notes' in free && free.notes.join(' ')).toMatch(/Clear of mapped buildings/)
})

test('missing building data is never reported as clear', () => {
  const r = roundabout(madeUp('four-leg'), 1)
  expect('notes' in r && r.notes.join(' ')).toMatch(/not checked/)
})

test('everyone entering a roundabout yields and nobody inside does', () => {
  const r = roundabout(madeUp('five-leg'), 2)
  if ('no' in r) throw new Error(r.no)
  expect(r.graph.signals).toEqual([])
  for (const c of r.graph.connectors) expect(c.control.kind).toBe(c.from.startsWith('ring') ? 'free' : 'yield')
})

/** Four streets round one block, 160 m a side, with streets leading out of every corner. */
function block(): Context {
  const at = [-240, -80, 80, 240]
  const [lat, lon] = [40, -90]
  const id = (i: number, k: number) => 10 * i + k + 1
  const ok = (i: number, k: number) => [1, 2].includes(i) || [1, 2].includes(k)
  const elements: OsmData['elements'] = []
  for (let i = 0; i < 4; i++) for (let k = 0; k < 4; k++) {
    if (!ok(i, k)) continue
    elements.push({ type: 'node', id: id(i, k), lat: lat + at[k] / 111320, lon: lon + at[i] / (111320 * Math.cos((lat * Math.PI) / 180)) })
  }
  for (const m of [1, 2]) {
    elements.push({ type: 'way', id: 100 + m, nodes: [0, 1, 2, 3].map((i) => id(i, m)), tags: { highway: 'secondary', name: `Street ${m}` } })
    elements.push({ type: 'way', id: 200 + m, nodes: [0, 1, 2, 3].map((k) => id(m, k)), tags: { highway: 'secondary', name: `Avenue ${m}` } })
  }
  const s = importSite({ center: [lat, lon], elements }, { x: 0, y: 0, r: 150 })
  return { graph: s.graph, net: s.net, demand: s.demand }
}

test('left turns are banned only where another way round exists', () => {
  expect(why(turnBan(madeUp('four-leg')))).toMatch(/no route/)
  const c = block()
  const r = turnBan(c)
  if ('no' in r) throw new Error(r.no)
  expect(r.graph.connectors.length).toBeLessThan(c.graph.connectors.length)
  safe(r.graph, c.demand)
})

test('following a car round is not a near miss', () => {
  const c = madeUp('four-leg')
  const r = roundabout(c, 1)
  if ('no' in r) throw new Error(r.no)
  // About 400 cars. Counting everyone who enters behind another car gave around 100.
  expect(runOnce(buildNetwork(r.graph), c.demand, 1).near).toBeLessThan(20)
})

test('comparisons use identical traffic and repeat exactly', () => {
  const c = madeUp('four-leg')
  const r = roundabout(c, 1)
  if ('no' in r) throw new Error(r.no)
  // Arrivals never look at the layout, so the schedule is one list shared by all designs.
  expect(makeArrivals(c.demand, 5, 600)).toEqual(makeArrivals(c.demand, 5, 600))
  const net = buildNetwork(r.graph)
  expect(runOnce(net, c.demand, 3)).toEqual(runOnce(buildNetwork(structuredClone(r.graph)), c.demand, 3))
})

test('a verdict needs a difference clear of the noise, and says when a design is worse', () => {
  const runs = (d: number[]): RunResult[] => d.map((delay, i) => ({ seed: i + 1, delay, throughput: 0, near: 0, clashes: 0, frozen: 0 }))
  const base = runs([20, 24, 22, 21, 23])
  expect(verdict(base, runs([30, 33, 32, 32, 33])).verdict).toBe('worse')
  expect(verdict(base, runs([12, 15, 13, 13, 14])).verdict).toBe('better')
  expect(verdict(base, runs([10, 39, 12, 35, 20])).verdict).toBe('same')
  expect(verdict(base, runs([20.5, 24.5, 22.5, 21.5, 23.5])).verdict).toBe('same')
  expect(summary([1, 2, 6])).toEqual({ mean: 3, low: 1, high: 6 })
})

test('the turning slider changes turns and leaves volumes alone', () => {
  const c = madeUp('four-leg')
  const d = scaleTurns(c.net, c.demand, 2)
  expect(d.volumes).toEqual(c.demand.volumes)
  expect(d.turns.East).toEqual({ West: 74, North: 26, South: 26 })
})

test.each([['grinnell', 41.6965, -92.73], ['springfield', 37.25, -93.3103]] as const)('%s: ramps join their own lane and through traffic stays on the freeway', (file, lat, lon) => {
  const { net, model, laneRoad, demand } = place(file, lat, lon)
  const cls = (lane: string) => model.roads.get(laneRoad.get(lane)!)!.cls
  const joins = [...net.conns.values()].filter((c) => cls(c.from.id) === 'motorway_link' && cls(c.to.id) === 'motorway')
  expect(joins.length).toBe(2)
  for (const c of joins) {
    expect(c.to.id).toMatch(/#a$/)
    expect(c.crossings).toEqual([])
  }
  const legs = Object.keys(demand.volumes).filter((l) => net.entries[l].some((e) => cls(e.id) === 'motorway'))
  for (const from of legs) for (const to of legs) {
    if (from === to || !demand.turns[from][to]) continue
    for (let lane = net.entries[from][0], n = 0; n < 20; n++) {
      expect(cls(lane.id)).toBe('motorway')
      const p = net.plans[to][lane.i]!
      if (p.do === 'exit') break
      lane = p.do === 'take' ? p.conn.to : p.link.lane
    }
  }
})
