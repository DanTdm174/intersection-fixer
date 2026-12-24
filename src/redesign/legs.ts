import { LANE_WIDTH as W, connectPath } from '../core/build'
import { Path, curve, dist, rad, wrap, type Vec } from '../core/geometry'
import type { ControlRule, Lane, LaneGraph } from '../core/graph'
import { rejoin, resignal, trim, type Result } from './changes'
import { allServed, junctionsOf, legsOf, mainJunction, straysNear, type Context, type Leg } from './layout'
import { beside, dropDead, feet, hitsBuilding, landNote, laneOf, shift, split, stretch } from './shape'

const deg = (a: number) => Math.round((a * 180) / Math.PI)
const near = (g: LaneGraph, legs: Leg[]) => new Set(legs.flatMap((l) => [...(l.in?.lanes ?? []), ...(l.out?.lanes ?? [])]).map((l) => l.id).filter((id) => laneOf(g, id)))

const SKEWED = rad(65)
const MOST = rad(32) // most a leg is turned
const BEND = 110 // distance over which a leg swings to its new angle, m

/** Turns skewed legs so that they meet the junction closer to square. */
export function realign(ctx: Context): Result {
  const { graph, net, demand, land } = ctx
  const j = mainJunction(junctionsOf(graph, net, demand))
  if (!j) return { no: 'There is no junction of three or more legs on one level here.' }
  const legs = legsOf(graph, j)
  const angle = legs.map((l) => l.angle)
  const gap = (i: number, side: 1 | -1) => {
    const k = (i + side + legs.length) % legs.length
    const d = (angle[k] - angle[i]) * side
    return ((d % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)
  }
  const tightest = () => Math.min(...legs.map((_, i) => gap(i, 1)))
  const before = tightest()
  if (before >= SKEWED) return { no: `The legs already meet at ${deg(before)}° or more.` }
  const flow = (l: Leg) => (demand.volumes[l.name] ?? 0) + (l.in?.lanes.length ?? 0)
  // Move the quiet legs and leave the main road straight.
  const order = legs.map((_, i) => i).sort((a, b) => flow(legs[a]) - flow(legs[b])).slice(0, Math.max(1, legs.length - 2))
  for (let round = 0; round < 6; round++) for (const i of order) {
    const [left, right] = [gap(i, 1), gap(i, -1)]
    if (Math.min(left, right) >= rad(88)) continue
    const want = Math.max(-MOST, Math.min(MOST, angle[i] + (left - right) / 2 - legs[i].angle))
    angle[i] = legs[i].angle + want
  }
  const after = tightest()
  if (after < before + rad(8)) return { no: `The tightest angle is ${deg(before)}°, and there is no room between the legs to open it up.` }

  const g = structuredClone(graph)
  const moved = legs.map((l, i) => ({ l, by: angle[i] - l.angle })).filter((m) => Math.abs(m.by) > rad(4))
  for (const { l, by } of moved) for (const side of ['in', 'out'] as const) {
    const lanes = l[side]?.lanes ?? []
    if (!lanes.length) continue
    // Swing the road's own line, then hang each lane off it, so lanes keep their width.
    const longest = lanes.reduce((a, b) => (new Path(b.pts).length > new Path(a.pts).length ? b : a))
    const line = new Path(longest.pts)
    if (line.length < BEND * 0.8) return { no: `${l.name} is too short to realign.` }
    const swing = (p: Vec): Vec => {
      const r = dist(p, j.at)
      const f = Math.max(0, Math.min(1, (BEND - r) / (BEND - 25)))
      const a = by * f * f * (3 - 2 * f)
      const [x, y] = [p.x - j.at.x, p.y - j.at.y]
      return { x: j.at.x + x * Math.cos(a) - y * Math.sin(a), y: j.at.y + x * Math.sin(a) + y * Math.cos(a) }
    }
    const steps = Array.from({ length: Math.ceil(line.length / 3) + 1 }, (_, i, all = Math.ceil(line.length / 3)) => (line.length * i) / all)
    const bent = new Path(steps.map((s) => swing(line.at(s))))
    for (const old of lanes) {
      const lane = laneOf(g, old.id)
      shift(lane, () => 0) // even spacing of points
      lane.pts = lane.pts.map((p) => {
        const { s } = line.project(p)
        const c = line.at(s)
        const right = (p.x - c.x) * Math.sin(c.h) - (p.y - c.y) * Math.cos(c.h)
        // Same place along the bent line; its length hardly changes.
        let k = 0
        while (k < steps.length - 2 && steps[k + 1] < s) k++
        const t = (s - steps[k]) / (steps[k + 1] - steps[k])
        return beside(bent, bent.cum[k] + (bent.cum[k + 1] - bent.cum[k]) * t, right)
      })
    }
  }
  const allowed = straysNear(graph, j.at, BEND + 20)
  const clean = (q: LaneGraph) => [...straysNear(q, j.at, BEND + 20)].every((k) => allowed.has(k))
  const all = near(g, legs)
  rejoin(g, all)
  let found: LaneGraph | undefined
  for (let back = 0; back < 16 && !found; back++) {
    if (clean(g)) found = g
    else {
      for (const { l } of moved) {
        for (const q of l.in?.lanes ?? []) trim(laneOf(g, q.id), 0, 1)
        for (const q of l.out?.lanes ?? []) trim(laneOf(g, q.id), 1, 0)
      }
      rejoin(g, all)
    }
  }
  if (!found) return { no: 'The realigned legs would run into another road.' }
  let fitted: LaneGraph = found
  // Squarer legs clear each other sooner, so stop lines can move up and cars cross faster.
  for (let up = 0; up < 20; up++) {
    const next: LaneGraph = structuredClone(fitted)
    const extend = (l: Lane, end: 'start' | 'end') => {
      const p = new Path(l.pts)
      const a = p.at(end === 'end' ? p.length : 0)
      const k = end === 'end' ? 1 : -1
      const q = { x: a.x + Math.cos(a.h) * k, y: a.y + Math.sin(a.h) * k }
      if (end === 'end') { l.pts.push(q); l.levels?.push(l.levels[l.levels.length - 1]) } else { l.pts.unshift(q); l.levels?.unshift(l.levels[0]) }
    }
    for (const leg of legs) {
      for (const q of leg.in?.lanes ?? []) if (j.conns.some((c) => c.from === q.id)) extend(laneOf(next, q.id), 'end')
      for (const q of leg.out?.lanes ?? []) if (j.conns.some((c) => c.to === q.id)) extend(laneOf(next, q.id), 'start')
    }
    if ([...all].some((id) => dist(laneOf(next, id).pts[0], j.at) < 9 || dist(laneOf(next, id).pts.at(-1)!, j.at) < 9)) break
    rejoin(next, all)
    if (!clean(next)) break
    fitted = next
  }
  if (hitsBuilding(fitted, graph, land)) return { no: 'A mapped building is where the realigned road would go.' }
  if (!allServed(fitted, demand)) return { no: 'Some drivers would have no route.' }
  return {
    graph: j.signal ? resignal(fitted, j.signal, demand).graph : fitted,
    notes: [
      `${moved.map((m) => `${m.l.name} turns ${Math.abs(deg(m.by))}°`).join(', ')}. The tightest angle goes from ${deg(before)}° to ${deg(after)}°.`,
      ...(j.signal ? ['The signal gets new green times.'] : []),
      landNote(j.at, BEND, land),
    ],
  }
}

const AWAY = [105, 125, 90] // where the moved leg joins its neighbour, m from the junction
const FROM = 170 // where it leaves its old line

/** With five legs or more, moves the quietest one to its own junction on a neighbouring leg. */
export function moveLeg(ctx: Context): Result {
  const { graph, net, demand, land } = ctx
  const j = mainJunction(junctionsOf(graph, net, demand))
  const legs = j ? legsOf(graph, j) : []
  if (!j || legs.length < 5) return { no: 'It needs five legs or more.' }
  const flow = (l: Leg) => (demand.volumes[l.name] ?? Infinity) + Object.values(demand.turns).reduce((t, d) => t + (d[l.name] ?? 0), 0) / 1000
  const weak = legs.map((_, i) => i).filter((i) => legs[i].in && legs[i].out).sort((a, b) => flow(legs[a]) - flow(legs[b]))
  let why = 'no leg could be moved'
  for (const i of weak.slice(0, 2)) {
    const leg = legs[i]
    const sides = [1, -1].map((k) => legs[(i + k + legs.length) % legs.length]).sort((a, b) => flow(a) - flow(b))
    for (const host of sides) for (const away of AWAY) {
      const r = attach(ctx, leg, host, away)
      if ('no' in r) {
        why = r.no
        continue
      }
      const g = j.signal && r.graph.connectors.some((c) => c.control.kind === 'signal' && c.control.signal === j.signal) ? resignal(r.graph, j.signal, demand).graph : r.graph
      return {
        graph: g,
        notes: [
          `${leg.name}, the quietest leg, leaves the junction and joins ${host.name} at a stop sign ${feet(away)} ft away.`,
          ...(j.signal ? ['The signal gets fewer movements and new green times.'] : []),
          landNote(j.at, FROM, land),
        ],
      }
    }
  }
  return { no: `It does not fit: ${why}.` }
}

function attach(ctx: Context, leg: Leg, host: Leg, away: number): { graph: LaneGraph } | { no: string } {
  const { graph, demand, land } = ctx
  const j = mainJunction(junctionsOf(graph, ctx.net, demand))!
  if (!host.in || !host.out) return { no: `${host.name} is one-way` }
  const g = structuredClone(graph)
  const mine = near(g, [leg])
  const gone = new Set(g.connectors.filter((c) => j.conns.some((q) => q.id === c.id) && (mine.has(c.from) || mine.has(c.to))).map((c) => c.id))
  g.connectors = g.connectors.filter((c) => !gone.has(c.id))
  for (const s of g.signals) {
    s.phases = s.phases.map((p) => ({ ...p, go: p.go.filter((id) => !gone.has(id)), permissive: p.permissive?.filter((id) => !gone.has(id)) })).filter((p) => p.go.length || p.permissive?.length)
  }
  dropDead(g, leg.in!.lanes.map((l) => l.id))

  // Only the lanes that reach as far out as the new junction can be joined there.
  const reach = (l: Lane) => dist(l.pts[0], j.at) > away + 45 || dist(l.pts.at(-1)!, j.at) > away + 45
  const into = host.in.lanes.map((l) => l.id).filter((id) => laneOf(g, id) && reach(laneOf(g, id)))
  const out = host.out.lanes.map((l) => l.id).filter((id) => laneOf(g, id) && reach(laneOf(g, id)))
  if (!into.length || !out.length) return { no: `${host.name} is too short` }
  for (const l of host.in.lanes) if (!into.includes(l.id) && laneOf(g, l.id)) {
    const p = laneOf(g, l.id)
    if (dist(p.pts[0], j.at) > away - 15) return { no: `a turn lane on ${host.name} is in the way` }
  }
  const ref = new Path(laneOf(g, out[0]).pts)
  let s = 0
  while (s < ref.length && dist(ref.at(s), j.at) < away) s++
  const here = ref.at(s)
  const half = 7 + Math.max(leg.in!.lanes.length + leg.out!.lanes.length, 2) * W * 0.5
  const inFar = into // upstream parts keep their id
  const inNear = split(g, into, (_, p) => { const k = p.project(here).s; return [k - half, k + half] })
  const outNear = out
  const outFar = split(g, out, (_, p) => { const k = p.project(here).s; return [k - half, k + half] })
  for (const l of g.lanes) for (const side of ['left', 'right'] as const) {
    if (l[side] && into.includes(l[side]) && !into.includes(l.id)) l[side] = inNear[into.indexOf(l[side])]
  }
  for (const id of into) for (const side of ['left', 'right'] as const) {
    const l = laneOf(g, id)
    if (l[side] && !into.includes(l[side])) l[side] = undefined
  }

  // The moved leg swings from its old line to meet the host square on.
  const side = Math.sign(wrap(leg.angle - host.angle)) || 1
  const mouth = here.h + (side * Math.PI) / 2 // direction out of the host towards the moved leg
  const lanes = { in: leg.in!.lanes.filter((l) => laneOf(g, l.id)), out: leg.out!.lanes.filter((l) => laneOf(g, l.id)) }
  const edge = side > 0 ? new Path(laneOf(g, into[into.length - 1]).pts) : new Path(laneOf(g, out[out.length - 1]).pts)
  const foot = edge.at(edge.length > 1 ? edge.project(here).s : 0)
  const setback = 11
  const base = { x: foot.x + Math.cos(mouth) * setback, y: foot.y + Math.sin(mouth) * setback }
  const inPath = new Path(lanes.in[0].pts)
  let from = 0
  while (from < inPath.length && dist(inPath.at(from), j.at) > FROM) from++
  if (from > inPath.length - 5 || from < 25) return { no: `${leg.name} is too short to move` }
  const a = inPath.at(from)
  // The leg's middle line runs half a lane to the left of its first inbound lane.
  const mid = { ...beside(inPath, from, -W / 2), h: a.h }
  const core = new Path(curve(mid, { ...base, h: mouth + Math.PI }, 3))
  if (core.minRadius() < 14) return { no: `the bend from ${leg.name} to ${host.name} would be too sharp` }
  lanes.in.forEach((l, k) => {
    const q = laneOf(g, l.id)
    const start = stretch(l, 0, Math.max(1, new Path(l.pts).project(a).s - 6))
    q.pts = [...start.pts, ...core.cum.slice(1).map((d) => beside(core, d, W * (k + 0.5)))]
    q.levels = undefined
    q.level = [l.level[1], l.level[1]]
  })
  lanes.out.forEach((l, k) => {
    const q = laneOf(g, l.id)
    const p = new Path(l.pts)
    const rest = stretch(l, Math.min(p.length - 1, p.project(a).s + 6), p.length)
    q.pts = [...[...core.cum].reverse().slice(0, -1).map((d) => beside(core, d, -W * (k + 0.5))), ...rest.pts]
    q.levels = undefined
    q.level = [l.level[0], l.level[0]]
  })
  const join = (x: string, y: string, control: ControlRule) => {
    g.connectors.push({ id: `${x}>${y}`, from: x, to: y, ...connectPath(laneOf(g, x), laneOf(g, y)), control })
  }
  const [stop, giveWay, free] = [{ kind: 'stop' }, { kind: 'yield' }, { kind: 'free' }] as ControlRule[]
  const [first, kerb] = [(l: Lane[]) => l[0].id, (l: Lane[]) => l[l.length - 1].id]
  if (side > 0) {
    // Moved leg lies on the inbound side: turning right leads to the junction, left leads away from it.
    join(kerb(lanes.in), inNear[inNear.length - 1], stop)
    join(first(lanes.in), outFar[0], stop)
    join(inFar[inFar.length - 1], kerb(lanes.out), free)
    join(outNear[0], first(lanes.out), giveWay)
  } else {
    join(kerb(lanes.in), outFar[outFar.length - 1], stop)
    join(first(lanes.in), inNear[0], stop)
    join(outNear[outNear.length - 1], kerb(lanes.out), free)
    join(inFar[0], first(lanes.out), giveWay)
  }
  if (!allServed(g, demand)) return { no: 'some drivers would have no route' }
  const old = straysNear(graph, j.at, FROM + 20)
  const bad = [...straysNear(g, j.at, FROM + 20)].filter((k) => !old.has(k))
  if (bad.length) return { no: `the new road to ${host.name} would run into another one` }
  if (hitsBuilding(g, graph, land)) return { no: 'a mapped building is where the new road would go' }
  return { graph: g }
}
