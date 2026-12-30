import { GraphBuilder, LANE_WIDTH as W, cut } from '../core/build'
import { CLEARANCE, LEVEL_GAP } from '../core/conflicts'
import { Path, dist, rad, wrap, type Vec } from '../core/geometry'
import type { Lane, Connector, ControlRule, LaneGraph } from '../core/graph'
import { assumePhases } from '../core/phases'
import { retime } from '../redesign/timing'
import { buildNetwork, levels, reachable, type Network } from '../core/network'
import type { DemandSpec } from '../sim/demand'
import type { OsmData } from './roads'
import { isLink } from './roads'
import { extractSite, turnAngle, type Boundary, type SiteJunction, type SiteModel, type SiteRoad } from './site'

export interface BuiltSite {
  model: SiteModel
  net: Network
  graph: LaneGraph
  demand: DemandSpec
  /** Problems with the geometry that the simulation cannot represent properly. */
  issues: string[]
  /** Lane ids and connector ids by road, for highlighting. */
  laneRoad: Map<string, string>
}

/** How far from a junction its roads are checked against each other. Freeway ramps part very gradually. */
const NEAR = 130
const NEAR_FREEWAY = 300
const shiftPoint = (p: { x: number; y: number; h: number }, right: number): Vec => ({ x: p.x + Math.sin(p.h) * right, y: p.y - Math.cos(p.h) * right })

/** Centreline moved sideways, with corners mitred so parallel lanes stay parallel. */
function offsetLine(pts: Vec[], right: number): Vec[] {
  if (!right) return pts
  return pts.map((p, i) => {
    const a = pts[Math.max(0, i - 1)]
    const b = pts[Math.min(pts.length - 1, i + 1)]
    const h1 = Math.atan2(p.y - a.y, p.x - a.x)
    const h2 = Math.atan2(b.y - p.y, b.x - p.x)
    const [u, v] = [i === 0 ? h2 : h1, i === pts.length - 1 ? h1 : h2]
    const bend = wrap(v - u) / 2
    return shiftPoint({ ...p, h: u + bend }, right / Math.max(0.6, Math.cos(bend)))
  })
}

interface Laid { road: SiteRoad; path: Path; z: (s: number) => number; right: number[]; accelRight?: number }

const total = (r: SiteRoad) => r.lanes.length + (r.accel ? 1 : 0)

function lay(roads: SiteRoad[]): Map<string, Laid> {
  // Two carriageways mapped closer together than their lanes are wide get nudged apart.
  const shift = new Map<string, number>()
  const lines = new Map(roads.map((r) => [r.id, new Path(r.pts)]))
  const one = roads.filter((r) => r.oneway && !r.ring)
  for (let i = 0; i < one.length; i++) {
    for (let k = i + 1; k < one.length; k++) {
      const [a, b] = [one[i], one[k]]
      const [pa, pb] = [lines.get(a.id)!, lines.get(b.id)!]
      const gaps: number[] = []
      for (let s = 2; s < pa.length; s += 8) {
        const p = pa.at(s)
        const q = pb.project(p)
        if (q.d < 30 && q.s > 1 && q.s < pb.length - 1 && Math.abs(Math.abs(wrap(p.h - pb.at(q.s).h)) - Math.PI) < 0.35) gaps.push(q.d)
      }
      if (gaps.length < 3) continue
      const need = ((total(a) + total(b)) * W) / 2 + 0.2 - gaps.sort((x, y) => x - y)[Math.floor(gaps.length / 5)]
      if (need > 0) for (const r of [a, b]) shift.set(r.id, Math.max(shift.get(r.id) ?? 0, need / 2))
    }
  }
  const place = (road: SiteRoad): Laid => {
    const path = new Path(road.pts)
    const n = road.lanes.length
    const start = road.oneway ? (-(n - 1) / 2) * W + (shift.get(road.id) ?? 0) : W / 2 + (road.centre ? W / 2 : 0)
    return {
      road, path, z: levels({ level: [0, 0], levels: road.z }, path),
      right: road.lanes.map((_, i) => start + i * W), accelRight: road.accel ? start + n * W : undefined,
    }
  }
  const spanned = widenBridges(roads.map(place)).map(place)
  // Twice, since a road that moved may now touch a third.
  return new Map(spreadApart(spreadApart(spanned).map(place)).map((road) => [road.id, place(road)]))
}

/**
 * Legs run on past the site, where two of them may meet or lie on top of each other. The smaller road's
 * outer end is cut back until they are clear, m by road.
 */
function openEnds(all: Laid[]): Map<string, number> {
  const out = new Map<string, number>()
  const lines = new Map(all.map((l) => [l, l.right.map((right) => new Path(offsetLine(l.road.pts, right)))]))
  const size = (r: SiteRoad) => (isLink(r.cls) ? 0 : r.cls === 'motorway' ? 100 : 10) + r.lanes.length
  for (const l of all) {
    const { road, path } = l
    if (road.from && road.to) continue
    let cutBack = 0
    for (const o of all) {
      if (o === l || (!(o.road.from && o.road.to) && (size(o.road) < size(road) || (size(o.road) === size(road) && o.road.id > road.id)))) continue
      for (const a of lines.get(l)!) for (const b of lines.get(o)!) {
        for (let t = 0; t < path.length * 0.6; t += 2) {
          const s = road.from ? path.length - t : t
          const q = b.project(a.at((a.length * s) / path.length))
          if (q.d < CLEARANCE && Math.abs(o.z((q.s / b.length) * o.path.length) - l.z(s)) < LEVEL_GAP) cutBack = Math.max(cutBack, t + 4)
        }
      }
    }
    if (cutBack && path.length - cutBack > 40) out.set(road.id, cutBack)
  }
  return out
}

/** The same road with a point at least every few metres, moved sideways and with its levels changed. */
function reshape(l: Laid, aside: (s: number) => number, z: (s: number) => number = l.z): SiteRoad {
  const n = Math.max(2, Math.ceil(l.path.length / 4))
  const at = Array.from({ length: n + 1 }, (_, i) => (l.path.length * i) / n)
  return { ...l.road, pts: at.map((s) => shiftPoint(l.path.at(s), aside(s))), z: at.map(z) }
}

const BRIDGE_NEAR = 30 // m, how far past its mapped end a bridge may still be the reason two roads cross

/** Bridges are often mapped a little short, so the outer lanes of the road below would meet the road above. */
function widenBridges(all: Laid[]): SiteRoad[] {
  const spans = new Map<Laid, { from: number; to: number; z: number }[]>()
  const half = (l: Laid) => Math.max(...l.right.map(Math.abs), Math.abs(l.accelRight ?? 0)) + W
  /** The nearest stretch of a road on another level than the one it has at `s`. */
  const change = (l: Laid, s: number) => {
    for (let d = 2; d <= BRIDGE_NEAR + 10; d += 2) {
      for (const at of [s - d, s + d]) if (at > 0 && at < l.path.length && Math.abs(l.z(at) - l.z(s)) >= LEVEL_GAP) return { d, z: Math.round(l.z(at)) }
    }
    return undefined
  }
  for (let i = 0; i < all.length; i++) {
    for (let k = i + 1; k < all.length; k++) {
      const [a, b] = [all[i], all[k]]
      if ([a.road.from, a.road.to].some((j) => j && (j === b.road.from || j === b.road.to))) continue
      for (let s = 0; s < a.path.length; s += 3) {
        const p = a.path.at(s)
        const q = b.path.project(p)
        if (q.d > 3 || q.s < 1 || q.s > b.path.length - 1) continue
        const angle = Math.abs(Math.sin(p.h - b.path.at(q.s).h))
        if (angle < 0.35) continue
        const [ca, cb] = [change(a, s), change(b, q.s)]
        const level = Math.abs(a.z(s) - b.z(q.s)) < LEVEL_GAP
        // On one level where they cross, or on two there but not across the whole width.
        const use = level ? (ca && (!cb || ca.d <= cb.d) ? { l: a, o: b, s, z: ca.z } : cb && { l: b, o: a, s: q.s, z: cb.z })
          : Math.abs(a.z(s)) >= Math.abs(b.z(q.s)) ? { l: a, o: b, s, z: Math.round(a.z(s)) } : { l: b, o: a, s: q.s, z: Math.round(b.z(q.s)) }
        if (!use) continue
        const reach = (half(use.o) + half(use.l) * Math.sqrt(1 - angle ** 2)) / angle + 3
        spans.set(use.l, [...(spans.get(use.l) ?? []), { from: use.s - reach, to: use.s + reach, z: use.z }])
      }
    }
  }
  return all.map((l) => {
    const mine = spans.get(l)
    return mine ? reshape(l, () => 0, (s) => mine.find((q) => s >= q.from && s <= q.to)?.z ?? l.z(s)) : l.road
  })
}

const ASIDE_MAX = 14 // m
const EASE = 0.08 // m sideways per m along
const BESIDE = W + 0.15 // between the nearest lanes of two roads side by side
const BACK_MAX = 70 // m, how far a stop line may stand from the junction to keep a turn clear of its lane

/**
 * Where roads part, join or run side by side, the map draws their centre lines closer than their lanes are wide.
 * Move them apart just there. Opposite directions share the move; otherwise the smaller road makes it.
 */
function spreadApart(all: Laid[]): SiteRoad[] {
  const STEP = 4
  const moves = new Map(all.map((l) => [l, new Array<number>(Math.ceil(l.path.length / STEP) + 1).fill(0)]))
  const edges = (l: Laid) => {
    const r = l.accelRight === undefined ? l.right : [...l.right, l.accelRight]
    return [Math.min(...r), Math.max(...r)]
  }
  const size = (r: SiteRoad) => (isLink(r.cls) ? 0 : r.cls === 'motorway' ? 100 : 10) + r.lanes.length
  for (const a of all) {
    for (const b of all) {
      if (a === b || a.road.ring || b.road.ring) continue
      const leads = (!!a.road.to && a.road.to === b.road.from) || (!!a.road.from && a.road.from === b.road.to)
      const [a0, a1] = edges(a)
      const [b0, b1] = edges(b)
      const seen: { i: number; side: number; same: boolean }[] = []
      for (let i = 0; i * STEP <= a.path.length; i++) {
        const p = a.path.at(i * STEP)
        const q = b.path.project(p)
        if (q.d > 40 || q.s < 0.5 || q.s > b.path.length - 0.5 || Math.abs(a.z(i * STEP) - b.z(q.s)) >= LEVEL_GAP) continue
        const o = b.path.at(q.s)
        const turn = Math.abs(wrap(o.h - p.h))
        if (turn > 0.45 && turn < Math.PI - 0.45) continue
        seen.push({ i, side: (o.x - p.x) * Math.sin(p.h) - (o.y - p.y) * Math.cos(p.h), same: turn < 1 })
      }
      if (seen.length < 3) continue
      // Which side the other road is on shows best where the two are furthest apart.
      const far = seen.reduce((m, q) => (Math.abs(q.side) > Math.abs(m.side) ? q : m))
      const { same } = far
      if (same && leads) continue // one runs into the other
      if (same && (size(a.road) > size(b.road) || (size(a.road) === size(b.road) && a.road.id < b.road.id))) continue
      // Oncoming lanes are on the left, unless the map clearly shows a street that swaps sides.
      const onRight = same ? far.side > 0 : far.side > 4
      const list = moves.get(a)!
      for (const q of seen) {
        const [lo, hi] = same ? [q.side + b0, q.side + b1] : [q.side - b1, q.side - b0]
        const need = onRight ? a1 + BESIDE - lo : hi + BESIDE - a0
        if (need <= 0.05) continue
        const by = Math.min(ASIDE_MAX, same ? need : need / 2) * (onRight ? -1 : 1)
        if (Math.abs(by) > Math.abs(list[q.i])) list[q.i] = by
      }
    }
  }
  return all.map((l) => {
    const list = moves.get(l)!
    if (!list.some(Boolean)) return l.road
    // Ease in and out gently, or drivers would brake for a kink that is not there.
    const eased = list.map((_, i) => list.reduce((best, v, k) => {
      const left = Math.abs(v) - EASE * STEP * Math.abs(i - k)
      return left > Math.abs(best) ? Math.sign(v) * left : best
    }, 0))
    return reshape(l, (s) => {
      const f = Math.min(eased.length - 1, s / STEP)
      const i = Math.floor(f)
      return eased[i] + ((eased[i + 1] ?? eased[i]) - eased[i]) * (f - i)
    })
  })
}

type End = 'start' | 'end'
const WEAVE = 40 // m; on a road shorter than this, cars side by side cannot trade lanes
interface Attempt { graph: LaneGraph; laneRoad: Map<string, string>; issues: string[]; join?: number[] }

function attempt(model: SiteModel): Attempt {
  const issues: string[] = []
  const laid = lay([...model.roads.values()])
  const open = openEnds([...laid.values()])
  const trims = new Map<string, number>()
  const key = (road: string, end: End) => `${road}|${end}`
  const trim = (road: string, end: End) => trims.get(key(road, end)) ?? 0

  for (const j of model.junctions) {
    const ends: { l: Laid; end: End }[] = [
      ...j.in.map((id) => ({ l: laid.get(id)!, end: 'end' as const })),
      ...j.out.map((id) => ({ l: laid.get(id)!, end: 'start' as const })),
    ]
    for (const e of ends) trims.set(key(e.l.road.id, e.end), e.l.road.ring ? 1 : 2)
    const fast = ends.some((e) => e.l.road.cls === 'motorway')
    const [reach, pitch] = fast ? [NEAR_FREEWAY, 2] : [NEAR, 1]
    // Sample each lane near the junction by distance from it.
    const samples = ends.map(({ l, end }) => {
      const len = l.path.length
      const pts: { x: number; y: number; t: number; z: number }[] = []
      const rights = end === 'start' && l.accelRight !== undefined ? [...l.right, l.accelRight] : l.right
      for (const right of rights) {
        const line = new Path(offsetLine(l.road.pts, right))
        for (let t = 0; t <= Math.min(reach, len - 1); t += pitch) {
          const f = end === 'end' ? 1 - t / len : t / len
          pts.push({ ...line.at(line.length * f), t, z: l.z(len * f) })
        }
      }
      return pts
    })
    for (let a = 0; a < ends.length; a++) {
      for (let b = a + 1; b < ends.length; b++) {
        const [ka, kb] = [ends[a], ends[b]].map((e) => key(e.l.road.id, e.end))
        const hits: [number, number][] = []
        // A ramp with a lane of its own to join must come alongside the freeway, not lean into it.
        const joins = ends[a].end === 'end' && ends[b].end === 'end' && isLink(ends[a].l.road.cls) !== isLink(ends[b].l.road.cls)
          && j.out.some((id) => model.roads.get(id)!.accel)
        const clear = joins ? W + 0.1 : CLEARANCE
        for (const p of samples[a]) for (const q of samples[b]) {
          if (Math.abs(p.x - q.x) < clear && Math.abs(p.y - q.y) < clear && dist(p, q) < clear && Math.abs(p.z - q.z) < LEVEL_GAP) hits.push([p.t, q.t])
        }
        // Smallest equal step back that clears every hit on one side or the other.
        const [ta, tb] = [trims.get(ka)!, trims.get(kb)!]
        const step = hits.reduce((m, [s, t]) => Math.max(m, Math.min(s - ta, t - tb) + 1), 0)
        if (step <= reach - 10) {
          trims.set(ka, ta + step)
          trims.set(kb, tb + step)
        } else {
          issues.push(`${ends[a].l.road.name} and ${ends[b].l.road.name} are mapped on top of each other.`)
        }
      }
    }
  }

  // Step stop lines back while that helps. Turns that still do not fit are left out, and listed.
  let best: { r: ReturnType<typeof connect>; trims: Map<string, number> } | undefined
  for (let round = 0; round < 16; round++) {
    const r = connect(model, laid, trim)
    if (r.join) return { ...r, issues }
    if (!best || r.stray.length < best.r.stray.length) best = { r, trims: new Map(trims) }
    if (!r.stray.length) break
    for (const k of new Set(r.stray.flatMap((s) => s.ends))) trims.set(k, (trims.get(k) ?? 0) + 1)
  }
  // Still not clear: move just the lanes that are in the way, as far as they need.
  for (let round = 0; round < 8 && best!.r.stray.length; round++) {
    if (!round) {
      trims.clear()
      best!.trims.forEach((v, k) => trims.set(k, v))
    }
    const from = round ? connect(model, laid, trim) : best!.r
    if (from.join) break
    if (from.stray.length < best!.r.stray.length) best = { r: from, trims: new Map(trims) }
    let moved = false
    for (const { back } of from.stray) {
      if (!back) continue
      const { length } = laid.get(back.end.split('|')[0])!.path
      if (back.to > Math.min(BACK_MAX, length * 0.6) || back.to <= (trims.get(back.end) ?? 0)) continue
      trims.set(back.end, back.to)
      moved = true
    }
    if (!moved) break
  }
  const { r, trims: kept } = best!
  for (const j of model.junctions) if (j.control.v === 'signal') addSignal(r.graph, model, j, r.laneRoad)
  if (r.stray.length) {
    const { graph } = r
    const road = (lane: string) => model.roads.get(r.laneRoad.get(lane)!)!
    for (const id of new Set(r.stray.map((s) => s.conn))) {
      const c = graph.connectors.find((q) => q.id === id)!
      const others = graph.connectors.some((q) => q !== c && q.from === c.from) && graph.connectors.some((q) => q !== c && q.to === c.to)
      const text = `the turn from ${road(c.from).name} to ${road(c.to).name}`
      if (others) {
        graph.connectors.splice(graph.connectors.indexOf(c), 1)
        for (const s of graph.signals) for (const p of s.phases) {
          p.go = p.go.filter((q) => q !== id)
          p.permissive = p.permissive?.filter((q) => q !== id)
        }
        issuesOnce(`Left out ${text}: it does not fit the mapped lanes.`)
      } else issuesOnce(`Kept ${text}, though it clips a neighbouring lane.`)
    }
    for (const s of graph.signals) s.phases = s.phases.filter((p) => p.go.length || p.permissive?.length)
  }
  trims.clear()
  kept.forEach((v, k) => trims.set(k, v))
  return { graph: r.graph, laneRoad: r.laneRoad, issues }

  function connect(model: SiteModel, laid: Map<string, Laid>, trim: (road: string, end: End) => number) {
    const b = new GraphBuilder()
    const laneRoad = new Map<string, string>()
    const names = new Map<string, string[]>()
    const accels = new Map<string, string>()
    const empty = { graph: b.graph, laneRoad, stray: [] as { conn: string; ends: string[]; back?: { end: string; to: number } }[] }
    for (const l of laid.values()) {
      const { road } = l
      const len = l.path.length
      let t0 = road.from ? trim(road.id, 'start') : (open.get(road.id) ?? 0)
      let t1 = road.to ? trim(road.id, 'end') : (open.get(road.id) ?? 0)
      const least = road.ring ? 4 : 8
      if (t0 + t1 > len - least) {
        const j = model.junctions.find((q) => q.id === road.from)
        const k = model.junctions.find((q) => q.id === road.to)
        if (j && k && j !== k && !road.ring) return { ...empty, join: [...j.nodes, ...k.nodes] }
        const f = Math.max(0.1, len - least) / (t0 + t1)
        ;[t0, t1] = [t0 * Math.min(1, f), t1 * Math.min(1, f)]
        if (len <= least) [t0, t1] = [len * 0.2, len * 0.2]
        if (f < 0.5) issuesOnce(`${road.name} is too short here to fit its stop lines.`)
      }
      const make = (id: string, right: number, s0: number, s1: number) => {
        const c = cut(offsetLine(road.pts, right), road.z, 0, new Path(offsetLine(road.pts, right)).length)
        const line = new Path(c.pts)
        const k = line.length / len
        const piece = cut(c.pts, c.z, s0 * k, s1 * k)
        b.lane(id, piece.pts, road.speed.v, [piece.z[0], piece.z[piece.z.length - 1]]).levels = piece.z
        laneRoad.set(id, road.id)
        return id
      }
      const ids = road.lanes.map((lane, i) => {
        const begin = lane.pocket ? Math.max(t0, len - t1 - Math.max(40, lane.pocket)) : t0
        return make(`${road.id}#${i}`, l.right[i], begin, len - t1)
      })
      const list = [...ids]
      if (l.accelRight !== undefined) {
        const stop = Math.min(len - t1, Math.max(t0 + 60, road.accel!))
        accels.set(road.id, make(`${road.id}#a`, l.accelRight, t0, stop))
        list.push(accels.get(road.id)!)
      }
      b.beside(...list)
      names.set(road.id, ids)
      const full = ids.filter((_, i) => !road.lanes[i].pocket)
      if (!road.from) b.graph.entries[road.leg!] = [...(b.graph.entries[road.leg!] ?? []), ...full]
      if (!road.to) b.graph.exits[road.leg!] = [...(b.graph.exits[road.leg!] ?? []), ...ids]
    }

    const lanePts = new Map(b.graph.lanes.map((l) => [l.id, new Path(l.pts)]))
    for (const j of model.junctions) {
      for (const from of j.in) {
        const road = laid.get(from)!.road
        for (const to of new Set(road.lanes.flatMap((l) => l.to))) {
          const dest = laid.get(to)!.road
          const using = road.lanes.flatMap((l, i) => (l.to.includes(to) ? [i] : []))
          if (!using.length) continue
          const turn = turnAngle(road, dest)
          const every = [...names.get(to)!, ...(accels.has(to) ? [accels.get(to)!] : [])].filter((_, i) => !dest.lanes[i]?.pocket)
          const outs = mergeLanes(road, dest, j, every)
          let first = turn > rad(35) ? 0 : Math.max(0, outs.length - using.length)
          if (Math.abs(turn) <= rad(35)) {
            // Straight on: line lanes up with whichever exit lanes are nearest sideways.
            let best = Infinity
            // Where roads merge, sideways is measured from the road they join; ramps come in at an angle.
            const merges = j.in.filter((i) => laid.get(i)!.road.lanes.some((l) => l.to.includes(to))).length > 1
            for (let o = 0; o <= Math.max(0, outs.length - using.length); o++) {
              const miss = using.reduce((t, lane, k) => {
                const p = lanePts.get(names.get(from)![lane])!
                const e = p.at(p.length)
                const s = lanePts.get(outs[Math.min(outs.length - 1, o + k)])!.at(0)
                const h = merges ? s.h : e.h
                return t + Math.abs(-Math.sin(h) * (s.x - e.x) + Math.cos(h) * (s.y - e.y))
              }, 0)
              if (miss < best - 0.01) [best, first] = [miss, o]
            }
          }
          using.forEach((lane, k) => {
            const rule = road.rule.v
            const control: ControlRule =
              j.control.v === 'signal' ? { kind: 'signal', signal: j.id }
                : rule === 'free' && turn > rad(35) && j.in.length > 1 && !road.ring ? { kind: 'yield' } : { kind: rule }
            b.connect(names.get(from)![lane], outs[Math.min(outs.length - 1, first + k)], control)
          })
        }
      }
    }

    // Traffic that has to swap sides cannot do it on a very short road, so its two ends act as one junction.
    for (const l of laid.values()) {
      const { road } = l
      const [j, k] = [road.from, road.to].map((id) => model.junctions.find((q) => q.id === id))
      if (!j || !k || j === k || road.ring || l.path.length > WEAVE || !names.has(road.id)) continue
      const used = names.get(road.id)!.map((id, i) => ({ to: road.lanes[i].to, fed: b.graph.connectors.some((c) => c.to === id) })).filter((q) => q.fed)
      const beyond = (p: string[], q: string[]) => p.some((d) => !q.includes(d))
      if (used.some((p) => used.some((q) => beyond(p.to, q.to) && beyond(q.to, p.to)))) return { ...empty, join: [...j.nodes, ...k.nodes] }
    }

    // A ramp with a freeway lane to itself swings in beside the through lanes, never into them, and has nobody to give way to.
    const byId = new Map(b.graph.lanes.map((l) => [l.id, l]))
    const link = (c: Connector) => isLink(model.roads.get(laneRoad.get(c.from)!)!.cls)
    for (const c of b.graph.connectors) {
      const dest = model.roads.get(laneRoad.get(c.to)!)!
      if (dest.cls !== 'motorway' || !link(c) || b.graph.connectors.some((q) => q !== c && q.to === c.to)) continue
      const { left, right } = byId.get(c.to)!
      const main = b.graph.connectors.find((q) => (q.to === left || q.to === right) && !link(q))
      if (!main) continue
      if (c.control.kind === 'yield') c.control = { kind: 'free' }
      const line = new Path(main.pts)
      const beside = main.to === left ? W : -W
      c.pts = c.pts.map((p, i) => {
        const at = line.at(line.project(p).s)
        const off = (p.x - at.x) * Math.sin(at.h) - (p.y - at.y) * Math.cos(at.h)
        return i === 0 || i === c.pts.length - 1 || Math.abs(off) > W ? p : shiftPoint(at, beside)
      })
    }

    /**
     * Where stop lines stand far back, the way through follows the mapped roads, drifting from one lane to the
     * other. The usual curve would cut the corner and miss any bridge in between.
     */
    const follow = (from: string, to: string) => {
      const [A, B] = [from, to].map((id) => laid.get(laneRoad.get(id)!)!)
      const [p, q] = [from, to].map((id) => lanePts.get(id)!)
      const [e, s] = [p.at(p.length), q.at(0)]
      if (Math.abs(turnAngle(A.road, B.road)) > rad(50)) return undefined
      const a0 = A.path.project(e).s
      const b1 = B.path.project(s).s
      const way = model.junctions.find((q) => q.id === A.road.to)?.via?.[`${A.road.id}|${B.road.id}`]
      const mid = way && way.pts.length > 1 ? { path: new Path(way.pts), z: way.z } : undefined
      const [ta, tm, tb] = [A.path.length - a0, mid?.path.length ?? 0, b1]
      if (ta + tm + tb < 20 || (!mid && dist(A.path.at(A.path.length), B.path.at(0)) > 15)) return undefined
      const midZ = mid && levels({ level: [0, 0], levels: mid.z }, mid.path)
      const total = ta + tm + tb
      const n = Math.max(4, Math.ceil(total / 3))
      const centre = (u: number) => (u <= ta ? A.path.at(a0 + u) : u < ta + tm ? mid!.path.at(u - ta) : B.path.at(u - ta - tm))
      const pts: Vec[] = []
      const z: number[] = []
      const side = (at: { x: number; y: number; h: number }, o: Vec) => (o.x - at.x) * Math.sin(at.h) - (o.y - at.y) * Math.cos(at.h)
      const [r0, r1] = [side(centre(0), e), side(B.path.at(b1), s)]
      for (let i = 0; i <= n; i++) {
        const u = (total * i) / n
        // Average the line over a few car lengths, so a mapped corner becomes a bend.
        const w = Math.min(9, u, total - u)
        const [c0, c1, c2] = [centre(u - w), centre(u), centre(u + w)]
        const point = { x: (c0.x + c1.x + c2.x) / 3, y: (c0.y + c1.y + c2.y) / 3 }
        const h = w > 0.5 ? Math.atan2(c2.y - c0.y, c2.x - c0.x) : c1.h
        const f = i / n
        pts.push(shiftPoint({ ...point, h }, r0 + (r1 - r0) * f * f * (3 - 2 * f)))
        z.push(u <= ta ? A.z(a0 + u) : u < ta + tm ? midZ!(u - ta) : B.z(u - ta - tm))
      }
      pts[0] = { x: e.x, y: e.y }
      pts[n] = { x: s.x, y: s.y }
      return { pts, levels: z, level: z[0] }
    }

    // Turning paths must stay clear of lanes they do not belong to.
    const stray: { conn: string; ends: string[]; back?: { end: string; to: number } }[] = []
    for (const j of model.junctions) {
      const own = [...j.in.map((id) => ({ id, end: 'end' as End })), ...j.out.map((id) => ({ id, end: 'start' as End }))]
      // Lanes of other junctions count too: a long path can cross a road that has nothing to do with this one.
      const near = b.graph.lanes.map((lane) => ({ ends: own.filter((o) => o.id === laneRoad.get(lane.id)).map((o) => key(o.id, o.end)), lane, path: lanePts.get(lane.id)! }))
      const box = (p: Vec[]) => [Math.min(...p.map((q) => q.x)), Math.min(...p.map((q) => q.y)), Math.max(...p.map((q) => q.x)), Math.max(...p.map((q) => q.y))]
      const boxes = near.map((n) => box(n.path.pts))
      const inbound = new Set(j.in)
      const mine = b.graph.connectors.filter((c) => inbound.has(laneRoad.get(c.from)!))
      for (const c of mine) {
        const road = laneRoad.get(c.from)!
        /** Places where a path runs into lanes it does not belong to. */
        const clips = (pts: Vec[], z: (s: number) => number) => {
          const path = new Path(pts)
          const w = box(pts)
          return near.filter((n, i) => {
            const q = boxes[i]
            if (w[0] > q[2] + 3 || q[0] > w[2] + 3 || w[1] > q[3] + 3 || q[1] > w[3] + 3) return false
            if (n.lane.id === c.from || n.lane.id === c.to) return false
            for (let s = 0; s <= path.length; s += 1) {
              const q = n.path.project(path.at(s))
              if (q.d < CLEARANCE - 0.3 && Math.abs(levels(n.lane, n.path)(q.s) - z(s)) < LEVEL_GAP) return true
            }
            return false
          })
        }
        let hits = clips(c.pts, () => c.level)
        if (hits.length) {
          const real = follow(c.from, c.to)
          const left = real && clips(real.pts, levels({ level: [0, 0], levels: real.levels }, new Path(real.pts)))
          if (left && left.length < hits.length) {
            Object.assign(c, real)
            hits = left
          }
        }
        // A turn that would have to start behind its own stop line needs that line further back.
        const [e, s] = [lanePts.get(c.from)!, lanePts.get(c.to)!].map((q, i) => q.at(i ? 0 : q.length))
        const ahead = (s.x - e.x) * Math.cos(e.h) + (s.y - e.y) * Math.sin(e.h)
        const bend = Math.abs(wrap(s.h - e.h))
        if (ahead < 2 && bend > rad(45) && bend < rad(135)) stray.push({ conn: c.id, ends: [key(road, 'end')] })
        const line = new Path(c.pts)
        for (const n of hits) {
          // How far the clipped lane itself would have to stop short, or start late, to stay out of the way.
          const met: number[] = []
          for (let s = 0; s <= line.length; s += 1) {
            const q = n.path.project(line.at(s))
            if (q.d < CLEARANCE - 0.3) met.push(q.s)
          }
          const id = laneRoad.get(n.lane.id)!
          const { from, to } = model.roads.get(id)!
          // For a lane of another junction, the end nearest to where they meet.
          const late = met.length > 0 && met[0] > n.path.length / 2
          const end = n.ends[0] ?? (late ? to && key(id, 'end') : from && key(id, 'start'))
          const now = trim(id, end?.endsWith('end') ? 'end' : 'start')
          const back = end && met.length ? { end, to: now + 1.5 + (end.endsWith('end') ? n.path.length - Math.min(...met) : Math.max(...met)) } : undefined
          stray.push({ conn: c.id, ends: [...new Set([...n.ends, key(road, 'end'), key(laneRoad.get(c.to)!, 'start')])], back })
        }
      }
      abreast(mine, laneRoad, b.graph.lanes)
    }
    return { graph: b.graph, laneRoad, stray, join: undefined as number[] | undefined }
  }

  /** Lanes that make the same move together keep their distance all the way, instead of cutting each other off. */
  function abreast(conns: Connector[], laneRoad: Map<string, string>, lanes: Lane[]) {
    /** How much of a path lies over lanes other than its own two. m */
    const over = (c: Connector, pts: Vec[], z: (s: number) => number) => {
      const path = new Path(pts)
      let sum = 0
      for (const l of lanes) {
        if (l.id === c.from || l.id === c.to) continue
        const line = new Path(l.pts)
        const height = levels(l, line)
        for (let s = 0; s <= path.length; s += 1) {
          const q = line.project(path.at(s))
          if (q.d < CLEARANCE - 0.3 && Math.abs(height(q.s) - z(s)) < LEVEL_GAP) sum++
        }
      }
      return sum
    }
    // An added merge lane, "#a", is the outermost.
    const index = (lane: string) => (lane.endsWith('#a') ? 99 : Number(lane.split('#')[1]) || 0)
    const moves = new Map<string, Connector[]>()
    for (const c of conns) {
      const move = `${laneRoad.get(c.from)}|${laneRoad.get(c.to)}`
      moves.set(move, [...(moves.get(move) ?? []), c])
    }
    const gap = (p: Path, q: Path) => {
      let least = Infinity
      for (let s = 0; s <= q.length; s += 0.5) least = Math.min(least, p.project(q.at(s)).d)
      return least
    }
    for (const list of moves.values()) {
      if (list.length < 2) continue
      const first = new Path(list[0].pts)
      const right = wrap(first.at(first.length).h - first.at(0).h) < 0
      // From the inside of the bend outwards, each lane is drawn beside the last.
      list.sort((a, b) => (index(a.from) - index(b.from) || index(a.to) - index(b.to)) * (right ? -1 : 1))
      list.forEach((c, i) => {
        const inner = list.slice(0, i).reverse().find((q) => q.from !== c.from && q.to !== c.to)
        if (!inner) return
        const [p, q] = [new Path(inner.pts), new Path(c.pts)]
        const was = gap(p, q)
        if (was >= CLEARANCE) return
        const local = (at: { x: number; y: number; h: number }, o: Vec) => {
          const [dx, dy] = [o.x - at.x, o.y - at.y]
          return [dx * Math.cos(at.h) + dy * Math.sin(at.h), dy * Math.cos(at.h) - dx * Math.sin(at.h)]
        }
        const [a, z] = [local(p.at(0), q.at(0)), local(p.at(p.length), q.at(q.length))]
        const n = Math.max(8, Math.ceil(p.length))
        const pts = Array.from({ length: n + 1 }, (_, k) => {
          const f = k / n
          const at = p.at(p.length * f)
          const [along, side] = [a[0] + (z[0] - a[0]) * f, a[1] + (z[1] - a[1]) * f]
          return { x: at.x + along * Math.cos(at.h) - side * Math.sin(at.h), y: at.y + along * Math.sin(at.h) + side * Math.cos(at.h) }
        })
        if (gap(p, new Path(pts)) <= was + 0.1) return
        const high = (q: Connector, path: Path) => (q.levels ? levels({ level: [q.level, q.level], levels: q.levels }, path) : () => q.level)
        const level = high(inner, p)
        if (over(c, pts, level) > over(c, c.pts, high(c, q))) return
        if (inner.levels || c.levels) {
          c.levels = pts.map((_, k) => level((p.length * k) / n))
        }
        c.pts = pts
      })
    }
  }

  /** Where a ramp joins a freeway it takes the outer lanes, and through traffic stays out of any lane added for it. */
  function mergeLanes(road: SiteRoad, dest: SiteRoad, j: SiteJunction, outs: string[]): string[] {
    if (dest.cls !== 'motorway') return outs
    const into = j.in.map((id) => model.roads.get(id)!).filter((r) => r.lanes.some((l) => l.to.includes(dest.id)))
    const ramps = into.filter((r) => isLink(r.cls))
    const main = into.filter((r) => !isLink(r.cls))
    if (ramps.length !== 1 || !main.length) return outs
    const using = (r: SiteRoad) => r.lanes.filter((l) => l.to.includes(dest.id)).length
    const n = using(ramps[0])
    const back = (r: SiteRoad) => {
      const { path } = laid.get(r.id)!
      return path.at(Math.max(0, path.length - 40))
    }
    const [a, b] = [back(main[0]), back(ramps[0])]
    const right = !!dest.accel || (b.x - a.x) * Math.sin(a.h) - (b.y - a.y) * Math.cos(a.h) > 0
    if (road.id === ramps[0].id) return right ? outs.slice(-n) : outs.slice(0, n)
    const added = Math.max(dest.accel ? 1 : 0, Math.min(n, outs.length - main.reduce((t, r) => t + using(r), 0)))
    return added <= 0 ? outs : right ? outs.slice(0, -added) : outs.slice(added)
  }

  function issuesOnce(s: string) {
    if (!issues.includes(s)) issues.push(s)
  }
}

/** OpenStreetMap has no signal timing, so phases are assumed. */
function addSignal(g: LaneGraph, model: SiteModel, j: SiteJunction, laneRoad: Map<string, string>) {
  const road = (lane: string) => model.roads.get(laneRoad.get(lane)!)!
  const conns = g.connectors.filter((c) => j.in.includes(laneRoad.get(c.from)!))
  const phases = assumePhases(conns, {
    road: (lane) => laneRoad.get(lane)!,
    turn: (c) => turnAngle(road(c.from), road(c.to)),
    heading: (id) => {
      const path = new Path(model.roads.get(id)!.pts)
      return path.at(Math.max(0, path.length - 10)).h
    },
    lanes: (id) => model.roads.get(id)!.lanes.length,
    speed: Math.max(...j.in.map((id) => model.roads.get(id)!.speed.v)),
  })
  if (phases.length) g.signals.push({ id: j.id, phases, offset: 0 })
}

/** Assumed hourly volumes per lane, by road class. OpenStreetMap carries no traffic counts. */
const VOLUME: Record<string, number> = {
  motorway: 850, trunk: 380, primary: 300, secondary: 240, tertiary: 160, unclassified: 60, residential: 60, living_street: 20,
}
const volume = (r: SiteRoad) =>
  isLink(r.cls) ? 220 * r.lanes.length : (VOLUME[r.cls] ?? 60) * r.lanes.filter((l) => !l.pocket).length

function assumeDemand(model: SiteModel, net: Network): DemandSpec {
  const spec: DemandSpec = { volumes: {}, turns: {} }
  const roads = [...model.roads.values()]
  for (const leg of Object.keys(net.entries)) {
    const mine = roads.filter((r) => r.leg === leg && !r.from)
    const to = reachable(net, leg).filter((d) => d !== leg)
    if (!to.length) continue
    spec.volumes[leg] = Math.round(mine.reduce((t, r) => t + volume(r), 0) / 10) * 10
    spec.turns[leg] = Object.fromEntries(to.map((d) => {
      const out = roads.filter((r) => r.leg === d && !r.to)
      const straight = mine.some((a) => out.some((b) => a.name === b.name && a.name !== 'Ramp'))
      return [d, Math.max(1, out.reduce((t, r) => t + volume(r), 0) * (straight ? (mine[0].cls === 'motorway' ? 6 : 3) : 1))]
    }))
  }
  return spec
}

/** Give motorway entrances without a mapped acceleration lane an assumed one. */
function addAccelLanes(model: SiteModel) {
  for (const j of model.junctions) {
    for (const id of j.out) {
      const out = model.roads.get(id)!
      if (out.cls !== 'motorway' || out.accel) continue
      const into = j.in.filter((i) => j.moves[i].includes(id)).map((i) => model.roads.get(i)!)
      const ramps = into.filter((r) => isLink(r.cls))
      const main = into.filter((r) => !isLink(r.cls)).reduce((t, r) => t + r.lanes.length, 0)
      const length = new Path(out.pts).length
      if (ramps.length && main + ramps.length > out.lanes.length && length > 150) {
        out.accel = Math.min(250, length - 40)
        out.accelSrc = 'assumed'
      }
    }
  }
}

export function assemble(model: SiteModel): BuiltSite | { join: number[] } {
  const r = attempt(model)
  if (r.join) return { join: r.join }
  const demand = assumeDemand(model, buildNetwork(r.graph))
  // Real signals are set for the traffic they get, so the assumed ones are set for the assumed traffic.
  const graph = retime(r.graph, demand)
  return { model, net: buildNetwork(graph), graph, demand, issues: r.issues, laneRoad: r.laneRoad }
}

/** Boundary to simulated site. Junctions too close together to have a road between them are merged. */
export function importSite(data: OsmData, boundary: Boundary, edit: (m: SiteModel) => SiteModel = (m) => m): BuiltSite {
  const joins: number[][] = []
  for (let i = 0; i < 40; i++) {
    const model = extractSite(data, boundary, joins)
    if (!model.junctions.length) throw new Error('No junction inside this boundary.')
    addAccelLanes(model)
    const built = assemble(edit(model))
    if (!('join' in built)) return built
    joins.push(built.join)
  }
  throw new Error('This layout could not be separated into junctions.')
}
