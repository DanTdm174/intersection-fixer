import { strayOverlaps } from '../core/build'
import { Path, dist, wrap, type Vec } from '../core/geometry'
import type { Connector, Lane, LaneGraph } from '../core/graph'
import { buildNetwork, type Network } from '../core/network'
import type { DemandSpec } from '../sim/demand'

/** Ground that is known to be taken. Without it, whether a design fits cannot be checked. */
export interface Land { buildings: Vec[][]; at: Vec; r: number }

export interface Context {
  graph: LaneGraph
  net: Network
  demand: DemandSpec
  land?: Land
}

/** Lanes running side by side in one direction, left to right. */
export interface Road { id: string; lanes: Lane[] }

/** Connectors that meet in one place, with the roads they join. Found from the graph alone. */
export interface Junction { conns: Connector[]; in: Road[]; out: Road[]; at: Vec; flow: number; signal?: string }

export const turnOf = (c: Connector) => {
  const p = new Path(c.pts)
  return wrap(p.at(p.length).h - p.at(0).h)
}
export const endPose = (l: Lane) => {
  const p = new Path(l.pts)
  return p.at(p.length)
}
export const startPose = (l: Lane) => new Path(l.pts).at(0)

/**
 * Lanes grouped into roads. With `at`, only lanes that also start (or end) level with each other count, so
 * a ramp is told apart from the freeway it runs beside.
 */
export function roadsOf(g: LaneGraph, at?: 'start' | 'end'): Map<string, Road> {
  const tip = (l: Lane) => l.pts[at === 'start' ? 0 : l.pts.length - 1]
  const level = (l: Lane) => {
    const near = (id?: string) => (id && at && dist(tip(l), tip(all.get(id) ?? l)) > 14 ? undefined : id)
    return at ? { ...l, left: near(l.left), right: near(l.right) } : l
  }
  const all = new Map(g.lanes.map((l) => [l.id, l]))
  const byId = new Map(g.lanes.map((l) => [l.id, level(l)]))
  const out = new Map<string, Road>()
  for (const l of byId.values()) {
    if (out.has(l.id)) continue
    let first = l
    for (const seen = new Set([l.id]); first.left && byId.has(first.left) && !seen.has(first.left); ) seen.add((first = byId.get(first.left)!).id)
    const lanes: Lane[] = []
    for (let q: Lane | undefined = first; q && !lanes.includes(q); q = q.right ? byId.get(q.right) : undefined) lanes.push(q)
    if (!lanes.includes(l)) lanes.push(l)
    const road = { id: first.id, lanes: lanes.map((q) => all.get(q.id)!) }
    for (const q of lanes) out.set(q.id, road)
  }
  return out
}

/** Vehicles per hour on each connector, and mean distance driven per vehicle, if everyone follows their plan. */
export function assignFlows(net: Network, demand: DemandSpec) {
  const flow = new Map<string, number>()
  let metres = 0
  let seconds = 0
  let vehicles = 0
  const lost: [string, string][] = []
  for (const [origin, volume] of Object.entries(demand.volumes)) {
    const turns = Object.entries(demand.turns[origin] ?? {}).filter(([, w]) => w > 0)
    const total = turns.reduce((t, [, w]) => t + w, 0)
    if (!volume || !total) continue
    for (const [dest, w] of turns) {
      const plan = net.plans[dest]
      const cost = (i: number) => plan?.[i]?.cost ?? Infinity
      const lanes = net.entries[origin] ?? []
      const best = Math.min(...lanes.map((l) => cost(l.i)))
      if (!Number.isFinite(best)) {
        lost.push([origin, dest])
        continue
      }
      const use = lanes.filter((l) => cost(l.i) <= best + 50)
      const each = (volume * w) / total / use.length
      for (const start of use) {
        let lane = start
        let changed = false
        vehicles += each
        for (let n = 0; n < 200; n++) {
          if (!changed) {
            metres += each * lane.path.length
            seconds += (each * lane.path.length) / lane.desired
          }
          const p = plan[lane.i]!
          if (p.do === 'exit') break
          changed = p.do === 'change'
          if (p.do === 'change') lane = p.link.lane
          else {
            flow.set(p.conn.id, (flow.get(p.conn.id) ?? 0) + each)
            metres += each * p.conn.path.length
            seconds += (each * p.conn.path.length) / lane.desired
            lane = p.conn.to
          }
        }
      }
    }
  }
  return { flow, metres: vehicles ? metres / vehicles : 0, seconds: vehicles ? seconds / vehicles : 0, lost }
}

export function junctionsOf(g: LaneGraph, net: Network, demand: DemandSpec): Junction[] {
  const into = roadsOf(g, 'end')
  const outOf = roadsOf(g, 'start')
  const parent = new Map(g.connectors.map((c) => [c.id, c.id]))
  const root = (id: string): string => (parent.get(id) === id ? id : root(parent.get(id)!))
  const seen = new Map<string, string>()
  const tie = (key: string, id: string) => {
    if (seen.has(key)) parent.set(root(id), root(seen.get(key)!))
    else seen.set(key, id)
  }
  for (const c of g.connectors) {
    tie(`in ${into.get(c.from)!.id}`, c.id)
    tie(`out ${outOf.get(c.to)!.id}`, c.id)
    if (c.control.kind === 'signal') tie(`signal ${c.control.signal}`, c.id)
  }
  for (const k of net.conflicts) parent.set(root(k.a), root(k.b))
  const { flow } = assignFlows(net, demand)
  const groups = new Map<string, Connector[]>()
  for (const c of g.connectors) groups.set(root(c.id), [...(groups.get(root(c.id)) ?? []), c])
  return [...groups.values()].map((conns) => {
    const ins = [...new Set(conns.map((c) => into.get(c.from)!))]
    const out = [...new Set(conns.map((c) => outOf.get(c.to)!))]
    // Each road counts once, however many lanes it has.
    const mean = (pts: Vec[]) => ({ x: pts.reduce((t, p) => t + p.x, 0) / pts.length, y: pts.reduce((t, p) => t + p.y, 0) / pts.length })
    const at = mean([
      ...ins.map((r) => mean(r.lanes.filter((l) => conns.some((c) => c.from === l.id)).map(endPose))),
      ...out.map((r) => mean(r.lanes.filter((l) => conns.some((c) => c.to === l.id)).map(startPose))),
    ])
    const s = conns.find((c) => c.control.kind === 'signal')?.control
    return { conns, in: ins, out, at, flow: conns.reduce((t, c) => t + (flow.get(c.id) ?? 0), 0), signal: s?.kind === 'signal' ? s.signal : undefined }
  })
}

/** Directions, seen from the middle, in which roads lead away. The two sides of one street count once. */
export function legCount(j: Junction): number {
  const angles = [
    ...j.in.map((r) => endPose(r.lanes[0]).h + Math.PI),
    ...j.out.map((r) => startPose(r.lanes[0]).h),
  ]
  const legs: number[] = []
  for (const a of angles) if (!legs.some((b) => Math.abs(wrap(a - b)) < 0.35)) legs.push(a)
  return legs.length
}

/** One direction out of a junction: the road in from there, the road out to there, or both. */
export interface Leg { angle: number; in?: Road; out?: Road; name: string }

export function legsOf(g: LaneGraph, j: Junction): Leg[] {
  const legs: Leg[] = []
  const add = (angle: number, side: 'in' | 'out', r: Road) => {
    // The two sides of one street belong together even where one of them bends away.
    const own = legName(g, r)
    const same = legs.find((l) => own && !l[side] && l.name === own && Math.abs(wrap(l.angle - angle)) < 1)
    const near = same ?? legs.filter((l) => !l[side]).sort((a, b) => Math.abs(wrap(a.angle - angle)) - Math.abs(wrap(b.angle - angle)))[0]
    if (near && (near === same || Math.abs(wrap(near.angle - angle)) < 0.35)) {
      near[side] = r
      near.name = legName(g, r) ?? near.name
    } else legs.push({ angle, [side]: r, name: legName(g, r) ?? 'the road to the next junction' })
  }
  for (const r of j.in) add(wrap(endPose(r.lanes[0]).h + Math.PI), 'in', r)
  for (const r of j.out) add(startPose(r.lanes[0]).h, 'out', r)
  return legs.sort((a, b) => a.angle - b.angle)
}

/** The busiest place where at least three legs cross on one level. */
export function mainJunction(js: Junction[]): Junction | undefined {
  return js
    .filter((j) => legCount(j) >= 3 && new Set(j.conns.map((c) => Math.round(c.level))).size === 1 && Math.max(...j.in.flatMap((r) => r.lanes).map((l) => l.speed)) < 25)
    .filter((j) => j.conns.some((a) => j.conns.some((b) => a.from !== b.from && a.to !== b.to)))
    .sort((a, b) => b.flow - a.flow)[0]
}

export const legName = (g: LaneGraph, r: Road): string | undefined =>
  Object.entries({ ...g.exits, ...g.entries }).find(([, ids]) => r.lanes.some((l) => ids.includes(l.id)))?.[0]

/** Overlaps near a point, as "a|b" keys. */
export function straysNear(g: LaneGraph, at: Vec, r: number): Set<string> {
  const near = (pts: Vec[]) => new Path(pts).project(at).d < r
  const lanes = g.lanes.filter((l) => near(l.pts))
  const ids = new Set(lanes.map((l) => l.id))
  const connectors = g.connectors.filter((c) => near(c.pts) && ids.has(c.from) && ids.has(c.to))
  return new Set(strayOverlaps({ ...g, lanes, connectors }).map(([a, b]) => `${a}|${b}`))
}

const inside = (p: Vec, poly: Vec[]) => {
  let odd = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [a, b] = [poly[i], poly[j]]
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) odd = !odd
  }
  return odd
}
/** Distance from a point to the nearest mapped building; 0 inside one. */
export const toBuilding = (p: Vec, land: Land) =>
  land.buildings.reduce((m, poly) => (inside(p, poly) ? 0 : Math.min(m, new Path(poly).project(p).d)), Infinity)

/** Whether every building within `r` of a point would have been downloaded. */
export const surveyed = (at: Vec, r: number, land?: Land) => !!land && land.buildings.length > 0 && dist(at, land.at) + r <= land.r

/** Every trip in the demand can still be made. */
export const allServed = (g: LaneGraph, demand: DemandSpec) => {
  const net = buildNetwork(g)
  return assignFlows(net, demand).lost.length === 0
}

/** Changes one kind of traffic only: trips that leave in a different direction from the one they arrived in. */
export function scaleTurns(net: Network, demand: DemandSpec, k: number): DemandSpec {
  if (k === 1) return demand
  const turns = Object.fromEntries(Object.entries(demand.turns).map(([origin, split]) => {
    const start = net.entries[origin]?.[0]
    if (!start) return [origin, split]
    const h = start.path.at(0).h
    return [origin, Object.fromEntries(Object.entries(split).map(([dest, w]) => {
      const id = net.graph.exits[dest]?.[0]
      const out = id ? net.lanes.get(id)! : undefined
      const turning = out && Math.abs(wrap(out.path.at(out.path.length).h - h)) > 0.6
      return [dest, turning ? w * k : w]
    }))]
  }))
  return { ...demand, turns }
}
