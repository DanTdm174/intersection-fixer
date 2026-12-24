import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { findConflicts } from '../src/core/conflicts'
import { Path, boxesOverlap } from '../src/core/geometry'
import { lightAt, type Signal } from '../src/core/graph'
import { buildJunction } from '../src/core/build'
import { buildNetwork, reachable } from '../src/core/network'
import { sites } from '../src/sites'
import { makeArrivals } from '../src/sim/demand'
import { idm, speedToStop } from '../src/sim/driving'
import { Sim } from '../src/sim/sim'

const line = (id: string, a: [number, number], b: [number, number], level = 0, from = id, to = id) => ({
  id, from, to, level, path: new Path([{ x: a[0], y: a[1] }, { x: b[0], y: b[1] }]),
})

describe('conflict points', () => {
  const we = line('we', [-20, 0], [20, 0])
  test('crossing paths conflict once, where they cross', () => {
    const [c, ...rest] = findConflicts([we, line('sn', [5, -20], [5, 20])])
    expect(rest).toEqual([])
    expect(c.kind).toBe('cross')
    expect(c.point.x).toBeCloseTo(5, 0)
    expect(c.point.y).toBeCloseTo(0, 0)
  })
  test('the same paths on different levels never conflict', () => {
    expect(findConflicts([we, line('sn', [5, -20], [5, 20], 1)])).toEqual([])
  })
  test('parallel lanes do not conflict; shared ends merge and diverge', () => {
    expect(findConflicts([we, line('par', [-20, 3.6], [20, 3.6])])).toEqual([])
    expect(findConflicts([line('a', [0, 0], [30, 0], 0, 'p', 'x'), line('b', [0, 20], [30, 0], 0, 'q', 'x')])[0].kind).toBe('merge')
    expect(findConflicts([line('a', [0, 0], [30, 0], 0, 'p', 'x'), line('b', [0, 0], [30, 20], 0, 'p', 'y')])[0].kind).toBe('diverge')
  })
  test('nothing on the freeway conflicts with the bridge above it', () => {
    const net = buildNetwork(sites.find((s) => s.id === 'diamond')!.graph)
    expect(net.conflicts.length).toBeGreaterThan(0)
    for (const k of net.conflicts) expect(net.conns.get(k.a)!.zAt(0)).toEqual(net.conns.get(k.b)!.zAt(0))
    // The freeway physically passes under the bridge lanes.
    const under = net.lanes.get('w.fwy0')!
    const over = net.lanes.get('w.link0')!
    const { s, d } = under.path.project(over.path.at(over.path.length / 2 - 10))
    expect(d).toBeLessThan(3)
    expect(under.zAt(s)).not.toEqual(over.zAt(over.path.length / 2))
  })
})

test('signals: overlaps stay green, others go green, yellow, red', () => {
  const sig: Signal = {
    id: 's', offset: 0,
    phases: [
      { go: ['a', 'b'], green: 10, yellow: 3, allRed: 1 },
      { go: ['b'], green: 10, yellow: 3, allRed: 1 },
    ],
  }
  expect([5, 11, 13.5, 20].map((t) => lightAt(sig, 'a', t).light)).toEqual(['green', 'yellow', 'red', 'red'])
  expect([5, 11, 13.5, 20].map((t) => lightAt(sig, 'b', t).light)).toEqual(['green', 'green', 'green', 'green'])
})

test('no signal ever gives two crossing movements a protected green together', () => {
  for (const { graph } of sites) {
    const net = buildNetwork(graph)
    for (const s of graph.signals) for (const p of s.phases) {
      for (const k of net.conflicts) {
        if (k.kind !== 'diverge') expect(p.go.includes(k.a) && p.go.includes(k.b), `${k.a} with ${k.b}`).toBe(false)
      }
    }
  }
})

test('driving: IDM closes up to its standstill gap and stops before a fixed point', () => {
  const d = { speedFactor: 1, headway: 1.3, accel: 1.7, brake: 2, gap: 2 }
  expect(idm(0, 15, Infinity, 0, d)).toBeCloseTo(1.7)
  expect(idm(0, 15, 2, 0, d)).toBeCloseTo(0)
  expect(idm(15, 15, 10, 0, d)).toBeLessThan(-5)
  let [v, x] = [15, 0]
  for (let i = 0; i < 400; i++) { v = Math.min(v, speedToStop(v, 60 - x)); x += v * 0.1 }
  expect(x).toBeLessThanOrEqual(60)
  expect(x).toBeGreaterThan(59)
})

test('rectangle overlap', () => {
  const car = { x: 0, y: 0, h: 0, len: 4.6, wid: 1.9 }
  expect(boxesOverlap(car, { ...car, x: 4.5 })).toBe(true)
  expect(boxesOverlap(car, { ...car, x: 4.7 })).toBe(false)
  expect(boxesOverlap(car, { ...car, x: 3.2, h: Math.PI / 2 })).toBe(true)
  expect(boxesOverlap(car, { ...car, y: 2 })).toBe(false)
})

test('demand depends on legs and seed only, and matches the requested volumes', () => {
  const { demand } = sites[1]
  expect(makeArrivals(demand, 3, 600)).toEqual(makeArrivals(demand, 3, 600))
  const hours = 20
  const all = makeArrivals(demand, 3, 3600 * hours)
  for (const [leg, vph] of Object.entries(demand.volumes)) {
    expect(all.filter((a) => a.origin === leg).length / hours / vph).toBeCloseTo(1, 1)
  }
})

test('every demanded trip has a route', () => {
  for (const s of sites) {
    const net = buildNetwork(s.graph)
    for (const [from, to] of Object.entries(s.demand.turns)) {
      expect(reachable(net, from)).toEqual(expect.arrayContaining(Object.keys(to)))
    }
  }
})

test('a shape no fixture uses still runs: seven legs, one of them one-way, all-way stop', () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
  const angles = [0, 47, 95, 150, 205, 262, 310]
  const graph = buildJunction({
    legs: ids.map((id, i) => ({
      id, angle: angles[i], length: 200, speed: 13, out: 1,
      in: id === 'g' ? [] : [{ to: ids.filter((q) => q !== id) }],
    })),
    control: () => ({ kind: 'stop' }),
  })
  const demand = {
    volumes: Object.fromEntries(ids.slice(0, 6).map((id) => [id, 50])),
    turns: Object.fromEntries(ids.slice(0, 6).map((id) => [id, Object.fromEntries(ids.filter((q) => q !== id).map((q) => [q, 1]))])),
  }
  const sim = new Sim(buildNetwork(graph), makeArrivals(demand, 1, 600))
  const m = sim.run(1200)
  expect(m.demanded).toBeGreaterThan(20)
  expect(m.finished).toBe(m.demanded)
  expect(sim.faults).toEqual([])
})

test('the simulator imports no renderer or site, and never mentions one', () => {
  for (const f of readdirSync('src/sim')) {
    const code = readFileSync(`src/sim/${f}`, 'utf8')
    expect(code, f).not.toMatch(/from '.*(react|render|sites)/)
    expect(code, f).not.toMatch(/\b(document|window|canvas|legCount|roundabout|diamond|interchange)\b/i)
    expect(code, f).not.toMatch(/(entries|exits|legs)\)?\.length/)
  }
})
