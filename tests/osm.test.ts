import { describe, expect, test } from 'vitest'
import { importSite } from '../src/osm/assemble'
import { applyEdits, confidence, noEdits, siteTitle } from '../src/osm/edits'
import { projection, readRoads, type OsmData, type OsmElement } from '../src/osm/roads'
import { extractSite, suggestBoundary } from '../src/osm/site'
import { extract, place } from './real'

/** A small cross: node 1 in the middle, 2 east, 3 north, 4 west, 5 south, each about 200 m out. */
function cross(ew: Record<string, string>, ns: Record<string, string>, middle: Record<string, string> = {}, more: OsmElement[] = []): OsmData {
  const n = (id: number, x: number, y: number, tags = {}): OsmElement => {
    const [lat, lon] = projection([40, -90]).unproject({ x, y })
    return { type: 'node', id, lat, lon, tags }
  }
  return {
    center: [40, -90],
    elements: [
      n(1, 0, 0, middle), n(2, 200, 0), n(3, 0, 200), n(4, -200, 0), n(5, 0, -200), n(6, 0, 20, { highway: 'stop', direction: 'backward' }),
      { type: 'way', id: 10, nodes: [4, 1, 2], tags: { highway: 'primary', name: 'Main Street', ...ew } },
      { type: 'way', id: 11, nodes: [5, 1, 6, 3], tags: { highway: 'residential', name: 'Oak Street', ...ns } },
      ...more,
    ],
  }
}
const read = (d: OsmData) => extractSite(d, suggestBoundary(d, { x: 0, y: 0 })!)

describe('reading roads', () => {
  test('tagged values are used and missing ones are marked assumed', () => {
    const net = readRoads(cross({ lanes: '4', maxspeed: '45 mph' }, {}))
    const main = net.arcs.find((a) => a.name === 'Main Street')!
    const oak = net.arcs.find((a) => a.name === 'Oak Street')!
    expect(main.lanes).toEqual({ v: 2, src: 'osm' })
    expect(main.speed.v).toBeCloseTo(20.12, 1)
    expect(main.speed.src).toBe('osm')
    expect(oak.lanes).toEqual({ v: 1, src: 'assumed' })
    expect(oak.speed.src).toBe('assumed')
  })
  test('an odd two-way lane total with no split is an assumption', () => {
    const a = readRoads(cross({ lanes: '3' }, {})).arcs.find((q) => q.name === 'Main Street')!
    expect(a.lanes).toEqual({ v: 1, src: 'assumed' })
  })
  test('speeds without a unit are km/h', () => {
    expect(readRoads(cross({ maxspeed: '36' }, {})).arcs.find((q) => q.name === 'Main Street')!.speed.v).toBeCloseTo(10)
  })
  test('one-way streets run one way, including reversed ones', () => {
    const dirs = (oneway: string) => readRoads(cross({ oneway }, {})).arcs.filter((a) => a.name === 'Main Street').map((a) => `${a.from}>${a.to}`)
    expect(dirs('yes')).toEqual(['4>1', '1>2'])
    expect(dirs('-1').sort()).toEqual(['1>4', '2>1'])
  })
  test('a banned turn is not offered', () => {
    const ban: OsmElement = {
      type: 'relation', id: 90, tags: { type: 'restriction', restriction: 'no_left_turn' },
      members: [{ type: 'way', ref: 10, role: 'from' }, { type: 'node', ref: 1, role: 'via' }, { type: 'way', ref: 11, role: 'to' }],
    }
    const moves = (d: OsmData) => Object.values(read(d).junctions[0].moves).reduce((t, m) => t + m.length, 0)
    expect(moves(cross({}, {}, {}, [ban]))).toBeLessThan(moves(cross({}, {})))
  })
  test('roads on another level do not join or conflict', () => {
    const d = place('springfield', 37.25, -93.3103)
    const over = d.graph.lanes.filter((l) => l.levels?.some((z) => z > 0))
    expect(over.length).toBeGreaterThan(0)
  })
})

describe('traffic control', () => {
  test('a mapped signal is read as known', () => {
    expect(read(cross({}, {}, { highway: 'traffic_signals' })).junctions[0].control).toEqual({ v: 'signal', src: 'osm' })
  })
  test('with nothing mapped, the smaller road is assumed to stop', () => {
    const d = cross({}, {})
    d.elements = d.elements.filter((e) => e.id !== 6)
    d.elements.find((e) => e.id === 11)!.nodes = [5, 1, 3]
    const m = read(d)
    const rule = (name: string) => [...m.roads.values()].filter((r) => r.to && r.name === name).map((r) => r.rule)
    expect(rule('Oak Street').every((r) => r.v === 'stop' && r.src === 'assumed')).toBe(true)
    expect(rule('Main Street').every((r) => r.v === 'free')).toBe(true)
  })
})

describe('the site', () => {
  test('is named after its streets', () => {
    expect(siteTitle(place('vannuys', 34.18665, -118.44875).model)).toBe('Victory Boulevard & Van Nuys Boulevard')
  })
  test('has more confidence where more is mapped', () => {
    const score = (d: OsmData) => confidence(importSite(d, suggestBoundary(d, { x: 0, y: 0 })!)).score
    const tagged = { lanes: '2', maxspeed: '30 mph' }
    expect(score(cross(tagged, tagged, { highway: 'traffic_signals' }))).toBeGreaterThan(score(cross({}, {})) + 0.3)
  })
  test('takes the whole of a junction the boundary cuts through', () => {
    const data = extract('vannuys')
    const b = suggestBoundary(data, projection(data.center).project(34.18665, -118.44875))!
    expect(extractSite(data, { ...b, r: b.r * 0.6 }).junctions[0].nodes.length).toBe(extractSite(data, b).junctions[0].nodes.length)
  })
  test('a two-way leg keeps both directions even when it leads round a roundabout and back', () => {
    const { model } = place('carmel', 39.978391, -86.127055)
    const legs = [...model.roads.values()].filter((r) => r.name === 'South Range Line Road')
    expect(legs.map((r) => !!r.to).sort()).toEqual([false, true])
  })
  test('an interchange reaches out to where its ramps join the freeway', () => {
    for (const [file, lat, lon] of [['springfield', 37.25, -93.3103], ['grinnell', 41.6965, -92.73]] as const) {
      const { model } = place(file, lat, lon)
      const merges = model.junctions.filter((j) => [...j.in, ...j.out].some((id) => model.roads.get(id)!.cls === 'motorway'))
      expect(merges.length).toBe(4)
    }
  })
  test('far from any junction there is nothing to suggest', () => {
    expect(suggestBoundary(cross({}, {}), { x: 5000, y: 0 })).toBeUndefined()
  })
})

describe('corrections', () => {
  const at = ['vannuys', 34.18665, -118.44875] as const
  const before = place(...at)
  const j = before.model.junctions[0]
  const road = j.in[0]
  const lanesOf = (s: typeof before) => s.graph.lanes.filter((l) => s.laneRoad.get(l.id) === road).length

  test('an added lane reaches the simulation and is marked edited', () => {
    const lanes = before.model.roads.get(road)!.lanes
    const after = place(...at, (m) => applyEdits(m, { ...noEdits, lanes: { [road]: [...lanes, lanes[lanes.length - 1]] } }))
    expect(lanesOf(after)).toBe(lanesOf(before) + 1)
    expect(after.model.roads.get(road)!.laneSrc).toBe('edited')
  })
  test('a removed movement disappears', () => {
    const lanes = before.model.roads.get(road)!.lanes
    const gone = lanes[0].to[0]
    const kept = lanes.map((l) => ({ ...l, to: l.to.filter((t) => t !== gone) })).filter((l) => l.to.length)
    const after = place(...at, (m) => applyEdits(m, { ...noEdits, lanes: { [road]: kept } }))
    const goes = (s: typeof before) => s.graph.connectors.some((c) => s.laneRoad.get(c.from) === road && s.laneRoad.get(c.to) === gone)
    expect([goes(before), goes(after)]).toEqual([true, false])
  })
  test('a signal can be swapped for stop signs', () => {
    const after = place(...at, (m) => applyEdits(m, { ...noEdits, controls: { [j.id]: 'signs' }, rules: Object.fromEntries(j.in.map((id) => [id, 'stop' as const])) }))
    expect(after.graph.signals).toEqual([])
    expect(after.graph.connectors.every((c) => c.control.kind === 'stop')).toBe(true)
  })
  test('edits that point at a road no longer in the site are ignored', () => {
    const after = place(...at, (m) => applyEdits(m, { ...noEdits, lanes: { [road]: [{ to: ['nowhere'] }], missing: [] } }))
    expect(lanesOf(after)).toBe(lanesOf(before))
  })
})
