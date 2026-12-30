import { Path } from './geometry'
import { findConflicts, type Conflict } from './conflicts'
import type { ControlRule, Lane, LaneGraph, Signal } from './graph'

/** A lane graph prepared for simulation: indexed segments, conflicts, adjacency and routes. */
export interface Link {
  side: 'left' | 'right'
  lane: LaneSeg
  /** Stretch of this lane that runs alongside the neighbour. */
  range: [number, number]
}
export interface LaneSeg {
  /** The short closed loop this lane is part of, if traffic can circle back to it without ever giving way. */
  loop?: LaneSeg[]
  kind: 'lane'
  i: number
  id: string
  path: Path
  zAt: (s: number) => number
  speed: number
  desired: number
  width: number
  out: ConnSeg[]
  sides: Link[]
}
export interface Crossing { other: ConnSeg; mine: [number, number]; theirs: [number, number] }
export interface ConnSeg {
  kind: 'conn'
  i: number
  id: string
  path: Path
  zAt: (s: number) => number
  speed: number
  from: LaneSeg
  to: LaneSeg
  control: ControlRule
  signal?: Signal
  crossings: Crossing[]
  /** Same-origin connectors, and how far along they still share pavement. */
  siblings: { other: ConnSeg; until: number }[]
}
export type Seg = LaneSeg | ConnSeg

/** What a driver bound for some exit does at the end of a lane. */
export type Plan =
  | { do: 'exit'; cost: number }
  | { do: 'take'; conn: ConnSeg; cost: number }
  | { do: 'change'; link: Link; cost: number }

export interface Network {
  graph: LaneGraph
  segs: Seg[]
  lanes: Map<string, LaneSeg>
  conns: Map<string, ConnSeg>
  conflicts: Conflict[]
  /** plans[exit leg][lane index] */
  plans: Record<string, (Plan | undefined)[]>
  entries: Record<string, LaneSeg[]>
}

const CHANGE_COST = 100
/** Two cars cannot swap places on a road shorter than this, m, so drivers get into lane earlier if they can. */
const SHORT = 45
const SHORT_COST = 250
/** Extra cost of a turn that may have to wait, in the same units as distance at full speed. */
const WAIT_COST = { free: 0, yield: 40, stop: 120, signal: 120 }
/** The tail of a car turning off is not clear until a little after its path is, m. */
const SWING = 1.5
/** Lanes must run side by side at least this far, m, for a car to change between them. */
const MIN_SHARED = 21

function alongside(a: LaneSeg, b: LaneSeg): [number, number] | undefined {
  let range: [number, number] | undefined
  for (let s = 0; s <= a.path.length; s += Math.min(2, a.path.length / 4)) {
    const { s: t, d } = b.path.project(a.path.at(s))
    const beside = d > 2.5 && d < 4.8 && t > 0.01 && t < b.path.length - 0.01
    if (beside) range = range ? [range[0], s] : [s, s]
    else if (range) break
  }
  return range
}

/** Bridge level as a function of distance along a lane. */
export function levels(l: Pick<Lane, 'level' | 'levels'>, path: Path): (s: number) => number {
  const { level: [a, b], levels: z } = l
  if (!z) return a === b ? () => a : (s) => a + ((b - a) * Math.max(0, Math.min(path.length, s))) / path.length
  return (s) => {
    let i = 0
    while (i < z.length - 1 && path.cum[i + 1] <= s) i++
    return z[i]
  }
}

export function buildNetwork(graph: LaneGraph): Network {
  const segs: Seg[] = []
  const lanes = new Map<string, LaneSeg>()
  const conns = new Map<string, ConnSeg>()
  const lane = (id: string) => {
    const l = lanes.get(id)
    if (!l) throw new Error(`Unknown lane "${id}"`)
    return l
  }
  for (const l of graph.lanes) {
    const path = new Path(l.pts)
    const seg: LaneSeg = {
      kind: 'lane', i: segs.length, id: l.id, path, zAt: levels(l, path),
      speed: l.speed, desired: l.desired ?? l.speed, width: l.width, out: [], sides: [],
    }
    segs.push(seg)
    lanes.set(l.id, seg)
  }
  for (const l of graph.lanes) {
    for (const side of ['left', 'right'] as const) {
      const other = l[side]
      if (!other) continue
      const range = alongside(lane(l.id), lane(other))
      if (range && range[1] - range[0] > MIN_SHARED) lane(l.id).sides.push({ side, lane: lane(other), range })
    }
  }
  for (const c of graph.connectors) {
    const { control } = c
    const signal = control.kind === 'signal' ? graph.signals.find((s) => s.id === control.signal) : undefined
    if (control.kind === 'signal' && !signal) throw new Error(`Unknown signal on "${c.id}"`)
    const seg: ConnSeg = {
      kind: 'conn', i: segs.length, id: c.id, path: new Path(c.pts), zAt: () => c.level,
      speed: c.speed, from: lane(c.from), to: lane(c.to), control, signal, crossings: [], siblings: [],
    }
    if (c.levels) seg.zAt = levels({ level: [c.level, c.level], levels: c.levels }, seg.path)
    segs.push(seg)
    conns.set(c.id, seg)
    seg.from.out.push(seg)
  }

  const place = rows(graph.lanes)
  const conflicts = findConflicts(
    [...conns.values()].map((c) => ({
      id: c.id, path: c.path, from: c.from.id, to: c.to.id, level: c.zAt(0), zAt: c.zAt, rows: [place.get(c.from.id)!, place.get(c.to.id)!] as const,
    })),
  )
  for (const k of conflicts) {
    const a = conns.get(k.a)!
    const b = conns.get(k.b)!
    if (k.kind === 'diverge') {
      a.siblings.push({ other: b, until: k.bRange[1] + SWING })
      b.siblings.push({ other: a, until: k.aRange[1] + SWING })
    } else {
      a.crossings.push({ other: b, mine: k.aRange, theirs: k.bRange })
      b.crossings.push({ other: a, mine: k.bRange, theirs: k.aRange })
    }
  }

  // Routes compare time, not distance: a slow ramp that cuts a corner is no short cut.
  const top = Math.max(...graph.lanes.map((l) => l.speed))
  const drive = (c: ConnSeg) =>
    ((c.path.length + c.to.path.length) * top) / c.to.speed + WAIT_COST[c.control.kind]
  const plans: Network['plans'] = {}
  for (const [leg, ids] of Object.entries(graph.exits)) {
    const plan: (Plan | undefined)[] = new Array(segs.length).fill(undefined)
    for (const id of ids) plan[lane(id).i] = { do: 'exit', cost: 0 }
    const better = (l: LaneSeg, p: Plan) => {
      const old = plan[l.i]
      if (old && old.cost <= p.cost + 1e-9) return false
      plan[l.i] = p
      return true
    }
    // Crossing several lanes takes road; where there is not enough, nobody plans to.
    const fits = (link: Link, next: Plan) => {
      let need = 0
      for (let p: Plan | undefined = next; p?.do === 'change' && need < 200; p = plan[p.link.lane.i]) need += 16
      return !need || link.range[1] - link.range[0] >= need + 24
    }
    for (let changed = true; changed; ) {
      changed = false
      for (const l of lanes.values()) {
        for (const conn of l.out) {
          const next = plan[conn.to.i]
          if (next && better(l, { do: 'take', conn, cost: next.cost + drive(conn) })) changed = true
        }
        for (const link of l.sides) {
          const next = plan[link.lane.i]
          if (next && fits(link, next) && better(l, { do: 'change', link, cost: next.cost + CHANGE_COST + (link.range[1] - link.range[0] < SHORT ? SHORT_COST : 0) })) changed = true
        }
      }
    }
    plans[leg] = plan
  }
  const entries: Network['entries'] = {}
  for (const [leg, ids] of Object.entries(graph.entries)) entries[leg] = ids.map(lane)
  for (const l of lanes.values()) l.loop = loopOf(l)
  return { graph, segs, lanes, conns, conflicts, plans, entries }
}

/** Lanes that lie side by side share a row; `n` counts from its left. */
function rows(lanes: Lane[]) {
  const byId = new Map(lanes.map((l) => [l.id, l]))
  return new Map(lanes.map((l) => {
    let [first, n] = [l, 0]
    for (const seen = new Set([l.id]); first.left && byId.has(first.left) && !seen.has(first.left); n++) {
      first = byId.get(first.left)!
      seen.add(first.id)
    }
    return [l.id, { row: first.id, n }]
  }))
}

const LOOP = 400 // m

function loopOf(start: LaneSeg): LaneSeg[] | undefined {
  const seen = new Set([start])
  const todo = [{ path: [start], length: start.path.length }]
  for (let q = todo.shift(); q; q = todo.shift()) {
    for (const c of q.path[q.path.length - 1].out) {
      if (c.control.kind !== 'free') continue
      if (c.to === start) return q.path
      const length = q.length + c.path.length + c.to.path.length
      if (length > LOOP || seen.has(c.to)) continue
      seen.add(c.to)
      todo.push({ path: [...q.path, c.to], length })
    }
  }
  return undefined
}

/** Destinations a leg can actually reach. */
export const reachable = (net: Network, origin: string) =>
  Object.keys(net.plans).filter((d) => net.entries[origin]?.some((l) => net.plans[d][l.i]))
