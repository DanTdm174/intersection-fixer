import { LANE_WIDTH as W, LATERAL_ACCEL, connectPath } from '../core/build'
import { Path, dist, type Vec } from '../core/geometry'
import type { ControlRule, Lane, LaneGraph } from '../core/graph'
import { trim, type Result } from './changes'
import { buildNetwork } from '../core/network'
import { allServed, assignFlows, junctionsOf, legCount, legName, mainJunction, straysNear, surveyed, toBuilding, type Context, type Junction, type Road } from './layout'

const TURN = 2 * Math.PI
const APPROACH = 9 // how far outside the ring its entries and exits begin, m
const EASE = 10 // arc over which cars join or leave, m
const MIN_ARC = 7 // shortest useful piece of ring between two legs, m
const DROP = 40 // where surplus lanes end before the entry, m
const FEET = 3.28084

interface Arm { road: Road; kept: Lane[]; spare: Lane[]; angle: number }

/** Replaces the main junction with a roundabout of one or two lanes, for any number and angle of legs. */
export function roundabout(ctx: Context, lanes: 1 | 2): Result {
  const { graph, net, demand, land } = ctx
  const j = mainJunction(junctionsOf(graph, net, demand))
  if (!j) return { no: 'There is no junction of three or more legs on one level here.' }
  const wide = [...j.in, ...j.out].some((r) => through(graph, r).length > 1)
  if (lanes === 2 && !wide) return { no: 'Every road here has one lane each way, so one lane round is enough.' }
  const r = circle(ctx, j, lanes)
  if ('no' in r) return r
  return {
    graph: r.graph,
    notes: [
      `${lanes === 1 ? 'One lane' : 'Two lanes'} round, ${r.across} ft across, ${legCount(j)} legs. Entering traffic yields.`,
      surveyed(j.at, r.edge, land) ? 'Clear of mapped buildings. Property lines are not in the map data.' : 'Building outlines are not available here, so the space was not checked.',
    ],
  }
}

/** The smallest circle that fits this junction. */
export function circle({ graph, demand, land }: Context, j: Junction, lanes: 1 | 2): { graph: LaneGraph; across: number; edge: number } | { no: string } {
  let why = 'its legs are too close together'
  for (let r = lanes === 1 ? 15 : 22; r <= (lanes === 1 ? 26 : 34); r++) {
    const edge = r + W / 2 + 2
    if (land && land.buildings.length && (toBuilding(j.at, land) < edge)) return { no: `It needs a circle ${across(edge)} ft across, and a mapped building is in the way.` }
    const built = build(graph, j, lanes, r)
    if (typeof built === 'string') {
      why = built
      continue
    }
    if (!allServed(built, demand)) {
      why = 'some trips would have no way through'
      continue
    }
    const over = overload(built, demand, lanes)
    if (over) return { no: `One entry would get about ${over.flow} vehicles an hour and could take about ${over.room}.` }
    return { graph: built, across: across(edge), edge }
  }
  return { no: `It does not fit: ${why}.` }
}

/** The most overloaded entry, by the Highway Capacity Manual's roundabout formulas. A little over can still clear between peaks. */
function overload(g: LaneGraph, demand: Context['demand'], lanes: 1 | 2) {
  const { flow: flows } = assignFlows(buildNetwork(g), demand)
  const flow = (id: string) => flows.get(id) ?? 0
  let worst: { flow: number; room: number } | undefined
  for (const c of g.connectors) {
    if (!c.to.startsWith('ring') || c.from.startsWith('ring')) continue
    const node = c.to.split('#')[0]
    const round = g.connectors.filter((q) => q.from.startsWith('ring') && q.to.split('#')[0] === node).reduce((t, q) => t + flow(q.id), 0)
    const room = lanes === 1 ? 1380 * Math.exp(-0.00102 * round) : 1420 * Math.exp(-0.00085 * round)
    if (flow(c.id) > room * 1.25 && (!worst || flow(c.id) / room > worst.flow / worst.room)) worst = { flow: flow(c.id), room }
  }
  const tidy = (n: number) => Math.round(n / 50) * 50
  return worst && { flow: tidy(worst.flow), room: tidy(worst.room) }
}
const across = (r: number) => Math.round((2 * r * FEET) / 5) * 5

/** Lanes that carry on from upstream, as opposed to turn pockets. */
const through = (g: LaneGraph, r: Road) => {
  const fed = new Set([...g.connectors.map((c) => c.to), ...Object.values(g.entries).flat()])
  const kept = r.lanes.filter((l) => fed.has(l.id))
  // A ramp that branches off beside a freeway lane has nothing feeding it; its longest lane carries on.
  return kept.length ? kept : [r.lanes.reduce((a, b) => (new Path(b.pts).length > new Path(a.pts).length ? b : a))]
}

function build(graph: LaneGraph, j: Junction, n: 1 | 2, r: number): LaneGraph | string {
  const g = structuredClone(graph)
  const lane = (id: string) => g.lanes.find((l) => l.id === id)!
  const c = j.at
  const gone = new Set(j.conns.map((q) => q.id))
  const reach = r + APPROACH

  // ---- cut the roads back to the ring
  const arm = (road: Road, end: 'in' | 'out'): Arm | string => {
    const full = end === 'in' ? through(g, road) : road.lanes.filter((l) => j.conns.some((q) => q.to === l.id))
    const kept = full.slice(0, n).map((l) => lane(l.id))
    const spare = road.lanes.filter((l) => !kept.some((k) => k.id === l.id)).map((l) => lane(l.id))
    const name = legName(graph, road) ?? 'a road to the next junction'
    for (const l of [...kept, ...spare]) {
      const extra = kept.includes(l) ? 0 : DROP
      if (end === 'out' && extra && !j.conns.some((q) => q.to === l.id)) continue
      const path = new Path(l.pts)
      let s = 0
      const at = (d: number) => path.at(end === 'in' ? path.length - d : d)
      while (s < path.length && dist(at(s), c) < reach) s += 0.5
      if (path.length - s - extra < 25) {
        if (extra && !full.some((f) => f.id === l.id)) continue // a pocket, removed below
        return `${name} is too short to rebuild`
      }
      if (s === 0 && dist(at(0), c) > reach + 1) {
        // A road that stops well short of the ring is carried on to it.
        const p = at(0)
        const h = end === 'in' ? p.h : p.h + Math.PI
        let more = 0
        while (more < 60 && dist({ x: p.x + Math.cos(h) * more, y: p.y + Math.sin(h) * more }, c) > reach) more += 0.5
        if (more < 60) {
          const q = { x: p.x + Math.cos(h) * more, y: p.y + Math.sin(h) * more }
          if (end === 'in') l.pts.push(q)
          else l.pts.unshift(q)
          if (l.levels) {
            if (end === 'in') l.levels.push(l.levels[l.levels.length - 1])
            else l.levels.unshift(l.levels[0])
          }
        }
      }
      trim(l, end === 'out' ? s + extra : 0, end === 'in' ? s + extra : 0)
    }
    const tip = kept.map((l) => (end === 'in' ? l.pts[l.pts.length - 1] : l.pts[0]))
    const m = { x: tip.reduce((t, p) => t + p.x, 0) / tip.length, y: tip.reduce((t, p) => t + p.y, 0) / tip.length }
    return { road, kept, spare, angle: Math.atan2(m.y - c.y, m.x - c.x) }
  }
  const arms: (Arm & { end: 'in' | 'out' })[] = []
  for (const end of ['out', 'in'] as const) {
    for (const road of j[end]) {
      const a = arm(road, end)
      if (typeof a === 'string') return a
      arms.push({ ...a, end })
    }
  }
  // Turn pockets have no job any more.
  const pockets = new Set(arms.filter((a) => a.end === 'in').flatMap((a) => a.spare.filter((l) => !through(graph, a.road).some((t) => t.id === l.id)).map((l) => l.id)))
  for (const a of arms) {
    if (a.end !== 'in') continue
    const rest = a.road.lanes.filter((l) => !pockets.has(l.id)).map((l) => lane(l.id))
    rest.forEach((l, i) => {
      l.left = rest[i - 1]?.id
      l.right = rest[i + 1]?.id
    })
  }
  g.lanes = g.lanes.filter((l) => !pockets.has(l.id))

  // ---- legs in the order traffic meets them, counter-clockwise: exits first, then entries
  arms.sort((a, b) => a.angle - b.angle)
  const begin = arms.findIndex((a, i) => a.end === 'out' && arms[(i + arms.length - 1) % arms.length].end === 'in')
  if (begin < 0) return 'it needs roads in and roads out'
  const nodes: { out: Arm[]; in: Arm[]; from: number; to: number }[] = []
  let last = -Infinity
  arms.map((_, i) => arms[(begin + i) % arms.length]).forEach((a) => {
    let angle = a.angle
    while (angle < last) angle += TURN
    // Ramps give legs that only leave or only arrive, so two of a kind can follow each other.
    const apart = (angle - last) * r > 2 * EASE + MIN_ARC
    last = angle
    let node = nodes[nodes.length - 1]
    if (!node || apart || (a.end === 'out' && node.in.length)) nodes.push((node = { out: [], in: [], from: angle, to: angle }))
    node[a.end].push(a)
    if (a.end === 'out') node.from = Math.min(node.from, angle)
    node.to = angle
  })
  const ease = EASE / r
  for (const q of nodes) {
    q.from -= q.out.length ? ease : ease / 4
    q.to += q.in.length ? ease : ease / 4
  }
  if (nodes.length < 2) return 'it needs at least two legs'
  for (let i = 0; i < nodes.length; i++) {
    const next = nodes[(i + 1) % nodes.length].from + (i === nodes.length - 1 ? TURN : 0)
    if ((next - nodes[i].to) * r < MIN_ARC) return 'its legs are too close together'
  }

  // ---- the ring
  g.connectors = g.connectors.filter((q) => !gone.has(q.id))
  if (j.signal) g.signals = g.signals.filter((s) => s.id !== j.signal)
  const level = Math.round(j.conns[0].level)
  const around = j.in.flatMap((q) => q.lanes).reduce((t, l) => Math.max(t, l.speed), 0)
  const rings = n === 1 ? [r] : [r - W - 0.6, r] // inner first
  const speed = (q: number) => Math.min(around, Math.sqrt(LATERAL_ACCEL * q))
  const arc = (q: number, a: number, b: number): Vec[] => {
    const k = Math.max(3, Math.ceil(((b - a) * q) / 1.2))
    return Array.from({ length: k + 1 }, (_, i) => ({ x: c.x + Math.cos(a + ((b - a) * i) / k) * q, y: c.y + Math.sin(a + ((b - a) * i) / k) * q }))
  }
  const name = (i: number, k: number) => `ring${Math.round(c.x)},${Math.round(c.y)}.${i % nodes.length}#${k}`
  nodes.forEach((q, i) => {
    const next = nodes[(i + 1) % nodes.length].from + (i === nodes.length - 1 ? TURN : 0)
    rings.forEach((radius, k) => g.lanes.push({
      id: name(i, k), pts: arc(radius, q.to, next), level: [level, level], speed: speed(radius), desired: around, width: W,
    }))
  })
  const join = (from: string, to: string, control: ControlRule, pts?: Vec[]) => {
    const path = connectPath(lane(from), lane(to))
    const radius = pts && rings[+from.slice(-1)]
    g.connectors.push({ id: `${from}>${to}`, from, to, ...path, level, ...(pts ? { pts, speed: speed(radius!) } : {}), control })
  }
  const FREE = { kind: 'free' } as const
  nodes.forEach((q, i) => {
    const prev = i + nodes.length - 1
    rings.forEach((radius, k) => {
      join(name(prev, k), name(i, k), FREE, arc(radius, q.from, q.to))
      for (const a of q.out) join(name(prev, k), a.kept[Math.min(k, a.kept.length - 1)].id, FREE)
    })
    // A single entry lane feeds the outer lane; two entry lanes each take their own.
    for (const a of q.in) a.kept.forEach((l, k) => join(l.id, name(i, a.kept.length === 1 ? n - 1 : k), { kind: 'yield' }))
  })
  const there = new Set(g.lanes.map((l) => l.id))
  if (g.connectors.some((q) => !there.has(q.from) || !there.has(q.to))) return 'its turn lanes also serve another junction'
  g.islands = [...(g.islands ?? []), { at: c, r: rings[0] - W / 2 - 0.4 }]

  const old = straysNear(graph, c, reach + 40)
  const bad = [...straysNear(g, c, reach + 40)].filter((k) => !old.has(k))
  return bad.length ? 'its paths would overlap the roads around it' : g
}

