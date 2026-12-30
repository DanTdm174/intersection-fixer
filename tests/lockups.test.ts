import { describe, expect, test } from 'vitest'
import { findConflicts } from '../src/core/conflicts'
import { Path } from '../src/core/geometry'
import { buildNetwork } from '../src/core/network'
import { importSite } from '../src/osm/assemble'
import { projection, readRoads, type OsmData, type OsmElement } from '../src/osm/roads'
import { extractSite, suggestBoundary } from '../src/osm/site'
import { retime } from '../src/redesign/timing'
import { LEVELS, carries, carriesAt } from '../src/sim/carry'
import { place } from './real'

const { unproject } = projection([40, -90])
const node = (id: number, x: number, y: number): OsmElement => {
  const [lat, lon] = unproject({ x, y })
  return { type: 'node', id, lat, lon, tags: {} }
}
const way = (id: number, nodes: number[], tags: Record<string, string>): OsmElement => ({ type: 'way', id, nodes, tags })

/** Eight points on a circle with a street arriving at four of them. The map does not say it is a circle. */
function circle(clockwise = false): OsmData {
  const at = (r: number, k: number) => [r * Math.cos((k * Math.PI) / 4), r * Math.sin((k * Math.PI) / 4)] as const
  const ring = [...Array(8).keys(), 0].map((k) => k + 1)
  return {
    center: [40, -90],
    elements: [
      ...[...Array(8).keys()].map((k) => node(k + 1, ...at(18, k))),
      ...[0, 2, 4, 6].map((k) => node(20 + k, ...at(200, k))),
      way(1, clockwise ? ring.reverse() : ring, { highway: 'tertiary', oneway: 'yes' }),
      ...[0, 2, 4, 6].map((k) => way(30 + k, [20 + k, k + 1], { highway: 'tertiary', name: `Street ${k}` })),
    ],
  }
}

describe('traffic circles the map does not tag', () => {
  test('a small anticlockwise circuit is one; a clockwise one is not', () => {
    expect(readRoads(circle()).arcs.filter((a) => a.ring).length).toBeGreaterThan(0)
    expect(readRoads(circle(true)).arcs.filter((a) => a.ring)).toEqual([])
  })
  test('cars going round never give way', () => {
    const d = circle()
    const { net, model, laneRoad } = importSite(d, suggestBoundary(d, { x: 18, y: 0 })!)
    const round = [...net.conns.values()].filter((c) => model.roads.get(laneRoad.get(c.from.id)!)!.ring)
    expect(round.length).toBeGreaterThan(0)
    expect([...new Set(round.map((c) => c.control.kind))]).toEqual(['free'])
  })
})

test('a freeway ramp gives way to the street it meets', () => {
  const d: OsmData = {
    center: [40, -90],
    elements: [
      node(1, 0, 0), node(2, 200, 0), node(3, -200, 0), node(4, 0, -200),
      way(1, [3, 1, 2], { highway: 'secondary', name: 'Main Street' }),
      way(2, [4, 1], { highway: 'motorway_link', oneway: 'yes' }),
    ],
  }
  const boundary = suggestBoundary(d, { x: 0, y: 0 })!
  const model = extractSite(d, boundary)
  const { net, laneRoad } = importSite(d, boundary)
  const rules = (ramp: boolean) => new Set([...net.conns.values()]
    .filter((c) => (model.roads.get(laneRoad.get(c.from.id)!)!.cls === 'motorway_link') === ramp).map((c) => c.control.kind))
  expect(rules(true).has('free')).toBe(false)
  expect(rules(true).size).toBeGreaterThan(0)
  expect(rules(false).has('stop')).toBe(false)
})

describe('neighbouring lanes making the same move', () => {
  const line = (id: string, y: number, n: number, to = n) => ({
    id, path: new Path([{ x: 0, y }, { x: 40, y }]), from: `a${n}`, to: `b${to}`, level: 0, rows: [{ row: 'a', n }, { row: 'b', n: to }] as const,
  })
  test('move together when they keep clear of each other', () => {
    expect(findConflicts([line('p', 0, 1), line('q', 2.5, 0)])).toEqual([])
  })
  test('take turns when they pinch, or swap places', () => {
    expect(findConflicts([line('p', 0, 1), line('q', 1.5, 0)])).toHaveLength(1)
    expect(findConflicts([line('p', 0, 1, 0), line('q', 2.5, 0, 1)])).toHaveLength(1)
  })
})

describe('how much traffic to assume', () => {
  test('the highest level today’s layout can carry', () => {
    const { net, demand } = place('springfield', 37.25, -93.3103)
    const usual = carries(net, demand)
    expect(LEVELS).toContain(usual)
    // Several times the traffic cannot fit.
    expect(carriesAt(net, demand, 400)).toBe(false)
  }, 60000)
  test('assumed signals are set for the assumed traffic', () => {
    const { graph, demand } = place('springfield', 37.25, -93.3103)
    expect(graph.signals.length).toBeGreaterThan(0)
    expect(retime(graph, demand).signals).toEqual(graph.signals)
    expect(buildNetwork(graph).lanes.size).toBe(graph.lanes.length)
  })
})
