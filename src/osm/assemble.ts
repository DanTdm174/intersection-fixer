import { GraphBuilder, LANE_WIDTH as W } from '../core/build'
import { CLEARANCE, LEVEL_GAP, findConflicts } from '../core/conflicts'
import { Path, dist, rad, wrap, type Vec } from '../core/geometry'
import type { ControlRule, LaneGraph, Phase } from '../core/graph'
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

/** Part of a polyline between two distances, keeping the level of each stretch. */
function cut(pts: Vec[], z: number[], from: number, to: number): { pts: Vec[]; z: number[] } {
  const path = new Path(pts)
  const lv = levels({ level: [0, 0], levels: z }, path)
  const out: Vec[] = [path.at(from)]
  const zs = [lv(from)]
  path.cum.forEach((s, i) => {
    if (s > from + 0.05 && s < to - 0.05) {
      out.push(pts[i])
      zs.push(z[i])
    }
  })
  const { x, y } = path.at(to)
  out.push({ x, y })
  zs.push(lv(Math.max(from, to - 0.01)))
  return { pts: out.map(({ x, y }) => ({ x, y })), z: zs }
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
  return new Map(roads.map((road) => {
    const path = lines.get(road.id)!
    const n = road.lanes.length
    const start = road.oneway ? (-(n - 1) / 2) * W + (shift.get(road.id) ?? 0) : W / 2 + (road.centre ? W / 2 : 0)
    return [road.id, {
      road, path, z: levels({ level: [0, 0], levels: road.z }, path),
      right: road.lanes.map((_, i) => start + i * W), accelRight: road.accel ? start + n * W : undefined,
    }]
  }))
}

type End = 'start' | 'end'
interface Attempt { graph: LaneGraph; laneRoad: Map<string, string>; issues: string[]; join?: number[] }

function attempt(model: SiteModel): Attempt {
  const issues: string[] = []
  const laid = lay([...model.roads.values()])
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
        for (const p of samples[a]) for (const q of samples[b]) {
          if (Math.abs(p.x - q.x) < CLEARANCE && Math.abs(p.y - q.y) < CLEARANCE && dist(p, q) < CLEARANCE && Math.abs(p.z - q.z) < LEVEL_GAP) hits.push([p.t, q.t])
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
    const empty = { graph: b.graph, laneRoad, stray: [] as { conn: string; ends: string[] }[] }
    for (const l of laid.values()) {
      const { road } = l
      const len = l.path.length
      let t0 = road.from ? trim(road.id, 'start') : 0
      let t1 = road.to ? trim(road.id, 'end') : 0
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
          const outs = [...names.get(to)!, ...(accels.has(to) ? [accels.get(to)!] : [])].filter((_, i) => !dest.lanes[i]?.pocket)
          let first = turn > rad(35) ? 0 : Math.max(0, outs.length - using.length)
          if (Math.abs(turn) <= rad(35)) {
            // Straight on: line lanes up with whichever exit lanes are nearest sideways.
            let best = Infinity
            for (let o = 0; o <= Math.max(0, outs.length - using.length); o++) {
              const miss = using.reduce((t, lane, k) => {
                const p = lanePts.get(names.get(from)![lane])!
                const e = p.at(p.length)
                const s = lanePts.get(outs[Math.min(outs.length - 1, o + k)])!.at(0)
                return t + Math.abs(-Math.sin(e.h) * (s.x - e.x) + Math.cos(e.h) * (s.y - e.y))
              }, 0)
              if (miss < best - 0.01) [best, first] = [miss, o]
            }
          }
          using.forEach((lane, k) => {
            const rule = road.rule.v
            const control: ControlRule =
              j.control.v === 'signal' ? { kind: 'signal', signal: j.id }
                : rule === 'free' && turn > rad(35) && j.in.length > 1 ? { kind: 'yield' } : { kind: rule }
            b.connect(names.get(from)![lane], outs[Math.min(outs.length - 1, first + k)], control)
          })
        }
      }
    }

    // Turning paths must stay clear of lanes they do not belong to.
    const stray: { conn: string; ends: string[] }[] = []
    for (const j of model.junctions) {
      const own = [...j.in.map((id) => ({ id, end: 'end' as End })), ...j.out.map((id) => ({ id, end: 'start' as End }))]
      const near = own.flatMap((o) => b.graph.lanes.filter((l) => laneRoad.get(l.id) === o.id).map((l) => ({ ...o, lane: l, path: lanePts.get(l.id)! })))
      const box = (p: Vec[]) => [Math.min(...p.map((q) => q.x)), Math.min(...p.map((q) => q.y)), Math.max(...p.map((q) => q.x)), Math.max(...p.map((q) => q.y))]
      const boxes = near.map((n) => box(n.path.pts))
      const inbound = new Set(j.in)
      for (const c of b.graph.connectors) {
        const road = laneRoad.get(c.from)!
        if (!inbound.has(road)) continue
        const path = new Path(c.pts)
        const w = box(c.pts)
        for (const [i, n] of near.entries()) {
          const q = boxes[i]
          if (w[0] > q[2] + 3 || q[0] > w[2] + 3 || w[1] > q[3] + 3 || q[1] > w[3] + 3) continue
          if (n.lane.id === c.from || n.lane.id === c.to) continue
          const line = n.path
          let hit = false
          for (let s = 0; s <= path.length && !hit; s += 1) {
            const q = line.project(path.at(s))
            hit = q.d < CLEARANCE - 0.3 && Math.abs(levels(n.lane, line)(q.s) - c.level) < LEVEL_GAP
          }
          if (hit) stray.push({ conn: c.id, ends: [...new Set([key(n.id, n.end), key(road, 'end'), key(laneRoad.get(c.to)!, 'start')])] })
        }
      }
    }
    return { graph: b.graph, laneRoad, stray, join: undefined as number[] | undefined }
  }

  function issuesOnce(s: string) {
    if (!issues.includes(s)) issues.push(s)
  }
}

/**
 * OpenStreetMap has no signal timing, so phases are assumed: opposite approaches run together,
 * marked left-turn lanes get an arrow first, and other left turns yield.
 */
function addSignal(g: LaneGraph, model: SiteModel, j: SiteJunction, laneRoad: Map<string, string>) {
  const inbound = new Set(j.in)
  const conns = g.connectors.filter((c) => inbound.has(laneRoad.get(c.from)!))
  const info = new Map(conns.map((c) => {
    const from = model.roads.get(laneRoad.get(c.from)!)!
    return [c.id, { from: from.id, lane: c.from, turn: turnAngle(from, model.roads.get(laneRoad.get(c.to)!)!) }]
  }))
  const clash = new Set<string>()
  for (const k of findConflicts(conns.map((c) => ({ id: c.id, path: new Path(c.pts), from: c.from, to: c.to, level: c.level })))) {
    if (k.kind !== 'diverge') clash.add(`${k.a}|${k.b}`).add(`${k.b}|${k.a}`)
  }
  const heads = new Map(j.in.map((id) => {
    const p = model.roads.get(id)!.pts
    const path = new Path(p)
    return [id, path.at(Math.max(0, path.length - 10)).h]
  }))
  const left = [...j.in]
  const groups: string[][] = []
  while (left.length) {
    const a = left.shift()!
    // Approaches on the same heading (such as a slip lane) or facing each other share a phase.
    const same = left.filter((b) => Math.abs(wrap(heads.get(b)! - heads.get(a)!)) < rad(20))
    const facing = left.filter((b) => Math.abs(Math.abs(wrap(heads.get(b)! - heads.get(a)!)) - Math.PI) < rad(35))
    const group = [a, ...same, ...facing]
    for (const b of group.slice(1)) left.splice(left.indexOf(b), 1)
    groups.push(group)
  }
  const fast = Math.max(...j.in.map((id) => model.roads.get(id)!.speed.v))
  const change = { yellow: Math.min(5, Math.max(3.5, Math.round((fast / 5 + 1.2) * 2) / 2)), allRed: 2 }
  const phases: Phase[] = []
  const lanesOf = (road: string) => model.roads.get(road)!.lanes.length
  const split = (ids: string[]): { go: string[]; permissive: string[] } | undefined => {
    // Higher turn angle yields. Two straight movements that cross cannot share a phase at all.
    const permissive = new Set<string>()
    const sharp = (id: string) => Math.abs(info.get(id)!.turn) + (info.get(id)!.turn > 0 ? 0.3 : 0)
    for (const a of ids) for (const b of ids) {
      // Neighbouring lanes of one approach sort themselves out first come, first served.
      if (a >= b || info.get(a)!.from === info.get(b)!.from || !clash.has(`${a}|${b}`) || permissive.has(a) || permissive.has(b)) continue
      if (sharp(a) < rad(38) && sharp(b) < rad(38)) return undefined
      permissive.add(sharp(a) >= sharp(b) ? a : b)
    }
    return { go: ids.filter((i) => !permissive.has(i)), permissive: [...permissive] }
  }
  for (const group of groups) {
    const ids = (roads: string[]) => conns.filter((c) => roads.includes(info.get(c.id)!.from)).map((c) => c.id)
    const add = (roads: string[]) => {
      const all = ids(roads)
      if (!all.length) return true
      const s = split(all)
      if (!s) return false
      const arrows = s.permissive.filter((id) => {
        const { lane, turn } = info.get(id)!
        return turn > rad(35) && conns.filter((c) => c.from === lane).every((c) => info.get(c.id)!.turn > rad(35))
      })
      const apart = arrows.every((a) => arrows.every((b) => !clash.has(`${a}|${b}`)))
      if (arrows.length && apart) phases.push({ go: arrows, green: 10, ...change })
      const width = Math.max(...roads.map(lanesOf))
      phases.push({ go: s.go, permissive: s.permissive, green: Math.min(34, 12 + 7 * width), ...change })
      return true
    }
    if (!add(group)) for (const road of group) add([road])
  }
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
  const net = buildNetwork(r.graph)
  return { model, net, graph: r.graph, demand: assumeDemand(model, net), issues: r.issues, laneRoad: r.laneRoad }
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
