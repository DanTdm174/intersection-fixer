import { LANE_WIDTH as W, connectPath } from '../core/build'
import { Path, dist, rad, wrap } from '../core/geometry'
import type { ControlRule, Lane, LaneGraph } from '../core/graph'
import { buildNetwork } from '../core/network'
import { resignal, trim, type Result } from './changes'
import {
  allServed, assignFlows, endPose, junctionsOf, startPose, straysNear, surveyed, type Context, type Junction, type Road,
} from './layout'
import { retime } from './timing'
import { circle } from './roundabout'
import { beside, dropDead, feet, hitsBuilding, landNote, laneOf, split, stretch } from './shape'

/** One end of a diamond: where a pair of ramps meets the cross street. */
interface Terminal { j: Junction; approach: Road; exit: Road; off?: Road; on?: Road }
interface Diamond { a: Terminal; b: Terminal; /** Roads between the two ends. */ ab: Road; ba: Road; length: number }

const FREEWAY = 24 // m/s; lanes at least this fast are treated as freeway lanes
const same = (a: Road, b: Road) => a.lanes.some((l) => b.lanes.some((q) => q.id === l.id))

const MEDIAN = 32 // m; a link shorter than this only crosses the median of a divided street

/**
 * A divided street meets each ramp at two small junctions with a short link across the median. This makes
 * each pair one junction, by drawing every turn through the link as a single path.
 */
function joinHalves(ctx: Context): Context {
  let { graph, net } = ctx
  for (let guard = 0; guard < 8; guard++) {
    const js = junctionsOf(graph, net, ctx.demand)
    const link = graph.lanes.find((l) => {
      if (new Path(l.pts).length > MEDIAN || l.left || l.right) return false
      const [up, down] = [js.find((j) => j.conns.some((c) => c.to === l.id)), js.find((j) => j.conns.some((c) => c.from === l.id))]
      return up && down && up !== down && up.out.length > 1 && down.out.length > 1 && up.in.length > 1 && down.in.length > 1
    })
    if (!link) break
    const g = structuredClone(graph)
    const [before, after] = [g.connectors.filter((c) => c.to === link.id), g.connectors.filter((c) => c.from === link.id)]
    const gone = new Set([...before, ...after].map((c) => c.id))
    g.connectors = g.connectors.filter((c) => !gone.has(c.id))
    for (const s of g.signals) for (const p of s.phases) {
      p.go = p.go.filter((id) => !gone.has(id))
      p.permissive = p.permissive?.filter((id) => !gone.has(id))
    }
    for (const a of before) for (const b of after) {
      g.connectors.push({ id: `${a.from}>${b.to}`, from: a.from, to: b.to, ...connectPath(laneOf(g, a.from), laneOf(g, b.to)), control: { kind: 'yield' } })
    }
    g.lanes = g.lanes.filter((l) => l.id !== link.id)
    graph = g
    net = buildNetwork(g)
  }
  return { ...ctx, graph, net }
}

/** Finds two ramp ends joined by a cross street, from connections and headings alone. */
export function diamondOf(ctx: Context): Diamond | { no: string } {
  const js = junctionsOf(ctx.graph, ctx.net, ctx.demand)
  let why = 'It needs an ordinary diamond interchange: two ramp ends joined by a street that keeps right. None was found here.'
  for (const a of js) for (const b of js) {
    if (a === b || a.at.x + a.at.y * 1e-3 > b.at.x + b.at.y * 1e-3) continue
    const ab = a.out.find((r) => b.in.some((q) => same(r, q)))
    const ba = b.out.find((r) => a.in.some((q) => same(r, q)))
    if (!ab || !ba) continue
    const end = (j: Junction, leave: Road, arrive: Road): Terminal | undefined => {
      const straight = (r: Road, h: number, at: 'in' | 'out') => Math.abs(wrap((at === 'in' ? endPose(r.lanes[0]) : startPose(r.lanes[0])).h - h)) < rad(40)
      const ins = j.in.filter((r) => !same(r, arrive))
      const outs = j.out.filter((r) => !same(r, leave))
      const approach = ins.find((r) => straight(r, startPose(leave.lanes[0]).h, 'in'))
      const exit = outs.find((r) => straight(r, endPose(arrive.lanes[0]).h, 'out'))
      const [offs, ons] = [ins.filter((r) => r !== approach), outs.filter((r) => r !== exit)]
      if (!approach || !exit || offs.length > 1 || ons.length > 1 || !(offs.length + ons.length)) return undefined
      return { j, approach, exit, off: offs[0], on: ons[0] }
    }
    const [ta, tb] = [end(a, ab, ba), end(b, ba, ab)]
    if (!ta || !tb) continue
    const ramps = [ta.off, ta.on, tb.off, tb.on].filter((r) => r !== undefined)
    if (ramps.length < 3 || !ramps.some((r) => leadsToFreeway(ctx.graph, r))) continue
    const length = dist(a.at, b.at)
    if (length < 70 || length > 450) {
      why = `The two ramp ends are ${feet(length)} ft apart, outside the 230 to 1,480 ft this works for.`
      continue
    }
    return { a: ta, b: tb, ab, ba, length }
  }
  return { no: why }
}

/** Whether a road meets a freeway, up or down stream, within a few connections. */
function leadsToFreeway(g: LaneGraph, r: Road): boolean {
  const seen = new Set<string>()
  let edge = r.lanes.map((l) => l.id)
  for (let hop = 0; hop < 3; hop++) {
    const next: string[] = []
    for (const id of edge) {
      if (seen.has(id)) continue
      seen.add(id)
      const l = laneOf(g, id)
      if (l.speed >= FREEWAY || [l.left, l.right].some((q) => q && laneOf(g, q).speed >= FREEWAY)) return true
      for (const c of g.connectors) if (c.from === id || c.to === id) next.push(c.from === id ? c.to : c.from)
    }
    edge = next.filter((id) => r.lanes.some((l) => g.connectors.some((c) => (c.from === l.id && c.to === id) || (c.to === l.id && c.from === id))) || hop > 0)
  }
  return false
}

const CROSS = 46 // length over which the two directions swap sides, m

/** Swaps the two directions of the cross street between the ramps, so left turns onto the ramps cross nobody. */
export function divergingDiamond(given: Context): Result {
  const ctx = joinHalves(given)
  const { graph, demand, land } = ctx
  const d = diamondOf(ctx)
  if ('no' in d) return d
  const g = structuredClone(graph)
  const conns = new Set([...d.a.j.conns, ...d.b.j.conns].map((c) => c.id))
  const full = (r: Road, j: Junction) => r.lanes.filter((l) => j.conns.some((c) => c.to === l.id))
  // Each direction takes over the pavement of the other, driven the other way.
  const mirror = (from: Lane[], to: Lane[], tag: string): Lane[] => [...from].reverse().map((l, i, all) => {
    const z = (l.levels ? [...l.levels] : l.pts.map((_, k) => l.level[0] + ((l.level[1] - l.level[0]) * k) / (l.pts.length - 1))).reverse()
    const id = (k: number) => (all[k] ? `${tag}${k}` : undefined)
    return { ...structuredClone(l), id: id(i)!, pts: [...l.pts].reverse(), levels: z, level: [z[0], z[z.length - 1]], speed: Math.min(l.speed, to[0].speed), left: id(i - 1), right: id(i + 1) }
  })
  const [ab, ba] = [full(d.ab, d.a.j), full(d.ba, d.b.j)]
  if (!ab.length || !ba.length) return { no: 'The street between the ramps has no full-length lanes.' }
  const newAb = mirror(ba, ab, 'swap-a')
  const newBa = mirror(ab, ba, 'swap-b')
  const middle = [...d.ab.lanes, ...d.ba.lanes]
  // Turn pockets start part-way along, so they only show up at the end they lead to.
  for (const [t, r] of [[d.b, d.ab], [d.a, d.ba]] as const) middle.push(...t.j.in.filter((q) => same(q, r)).flatMap((q) => q.lanes))
  const removed = new Set(middle.map((l) => l.id))
  g.lanes = g.lanes.filter((l) => !removed.has(l.id)).concat(newAb, newBa)
  const old = g.connectors.filter((c) => conns.has(c.id))
  g.connectors = g.connectors.filter((c) => !conns.has(c.id))
  if (g.connectors.some((c) => removed.has(c.from) || removed.has(c.to))) return { no: 'Another street joins between the ramps.' }

  // Room to cross over: stop lines and lane starts move back from each ramp end.
  const ends: [Terminal, Lane[], Lane[]][] = [[d.a, newAb, newBa], [d.b, newBa, newAb]]
  for (const [t, leave, arrive] of ends) {
    const pull = (lanes: Lane[], end: 'start' | 'end', to: number) => {
      for (const q of lanes) {
        const l = g.lanes.find((x) => x.id === q.id)!
        const p = new Path(l.pts)
        const tip = end === 'end' ? p.at(p.length) : p.at(0)
        const cut = Math.max(0, to - dist(tip, t.j.at))
        if (p.length - cut < 25) return false
        trim(l, end === 'start' ? cut : 0, end === 'end' ? cut : 0)
      }
      return true
    }
    const into = t.approach.lanes.filter((l) => old.some((c) => c.from === l.id))
    if (!pull(into, 'end', CROSS / 2) || !pull(leave, 'start', CROSS / 2) || !pull(arrive, 'end', CROSS / 2) || !pull(t.exit.lanes, 'start', CROSS / 2)) {
      return { no: 'The street between the ramps is too short to cross over twice.' }
    }
  }

  const join = (from: string, to: string, control: ControlRule) => {
    const id = `${from}>${to}`
    if (!g.connectors.some((c) => c.id === id)) g.connectors.push({ id, from, to, ...connectPath(laneOf(g, from), laneOf(g, to)), control })
  }
  const signals: string[] = []
  for (const [t, leave, arrive] of ends) {
    // Halves of a divided street may have had a signal each; both are replaced.
    const signal = `swap ${Math.round(t.j.at.x)},${Math.round(t.j.at.y)}`
    signals.push(signal)
    g.signals.push({ id: signal, phases: [], offset: 0 })
    const lit: ControlRule = { kind: 'signal', signal }
    const mine = old.filter((c) => t.j.conns.some((q) => q.id === c.id))
    // Through lanes that crossed the old junction keep going, side by side.
    const through = t.approach.lanes.filter((l) => mine.some((c) => c.from === l.id && ab.concat(ba).some((q) => q.id === c.to)))
    through.forEach((l, i) => join(l.id, leave[Math.min(i, leave.length - 1)].id, lit))
    const exits = t.exit.lanes.filter((l) => mine.some((c) => c.to === l.id))
    arrive.forEach((l, i) => join(l.id, exits[Math.min(i, exits.length - 1)].id, lit))
    for (const c of mine) {
      if (t.on?.lanes.some((l) => l.id === c.to)) {
        // Right turns onto the ramp go before the crossing. Left turns leave from the left lane, crossing nobody.
        if (t.approach.lanes.some((l) => l.id === c.from)) join(c.from, c.to, { kind: 'free' })
        else join(arrive[0].id, c.to, { kind: 'yield' })
      }
      if (t.off?.lanes.some((l) => l.id === c.from)) {
        if (t.exit.lanes.some((l) => l.id === c.to)) join(c.from, c.to, lit)
        else join(c.from, leave[0].id, lit)
      }
    }
  }
  g.signals = withoutIdle(g).signals
  dropDead(g, [...d.a.approach.lanes, ...d.b.approach.lanes].map((l) => l.id))
  if (!allServed(g, demand)) return { no: 'Some drivers would have no route.' }
  for (const t of [d.a, d.b]) {
    const before = straysNear(graph, t.j.at, 60)
    if ([...straysNear(g, t.j.at, 60)].some((k) => !before.has(k))) return { no: 'The lanes that swap sides would run into a ramp.' }
  }
  if (hitsBuilding(g, graph, land)) return { no: 'A mapped building is in the way.' }
  let done: LaneGraph = g
  for (const s of signals) done = resignal(done, s, demand).graph
  return {
    graph: done,
    notes: [
      'The two directions swap sides between the ramps, so left turns onto the freeway cross nobody.',
      'Each end needs only two main signal phases.',
      landNote(d.a.j.at, d.length + 40, land),
    ],
  }
}

/** A roundabout at each ramp end. */
export function rampRoundabouts(given: Context): Result {
  const ctx = joinHalves(given)
  const d = diamondOf(ctx)
  if ('no' in d) return d
  let graph = ctx.graph
  const sizes: number[] = []
  for (const { at } of [d.a.j, d.b.j]) {
    const net = buildNetwork(graph)
    const j = junctionsOf(graph, net, ctx.demand).sort((a, b) => dist(a.at, at) - dist(b.at, at))[0]
    let why = ''
    let done = false
    for (const lanes of [2, 1] as const) {
      const r = circle({ ...ctx, graph, net }, j, lanes)
      if ('no' in r) {
        why ||= r.no
        continue
      }
      graph = r.graph
      sizes.push(r.across)
      done = true
      break
    }
    if (!done) return { no: why }
  }
  return {
    graph: retime(withoutIdle(graph), ctx.demand),
    notes: [
      `Roundabouts ${sizes.join(' and ')} ft across replace the two ramp junctions. Entering traffic yields.`,
      surveyed(d.a.j.at, d.length + 40, ctx.land) ? 'Clear of mapped buildings. Property lines are not in the map data.' : 'Buildings were not checked for the whole interchange.',
    ],
  }
}

/** Signals that no longer control anything are taken down. */
function withoutIdle(g: LaneGraph): LaneGraph {
  const used = new Set(g.connectors.flatMap((c) => (c.control.kind === 'signal' ? [c.control.signal] : [])))
  return { ...g, signals: g.signals.filter((s) => used.has(s.id)) }
}

/** Lanes that end beside a freeway lane, so their traffic has to merge. */
function mergeLanes(g: LaneGraph): { merge: Lane; into: Lane; start: number; length: number }[] {
  const exits = new Set(Object.values(g.exits).flat())
  return g.lanes.flatMap((merge) => {
    const into = merge.left ? laneOf(g, merge.left) : undefined
    if (!into || into.speed < FREEWAY || exits.has(merge.id) || g.connectors.some((c) => c.from === merge.id)) return []
    const line = new Path(into.pts)
    const path = new Path(merge.pts)
    // Where the lane first runs right beside the freeway.
    let start = path.length
    while (start > 2) {
      const { d, s } = line.project(path.at(start - 2))
      if (d > 4.8 || s < 0.5) break
      start -= 2
    }
    return path.length - start > 20 ? [{ merge, into, start, length: path.length - start }] : []
  })
}

const GOOD_MERGE = 365 // 1,200 ft, about what design guides ask for at freeway speed
/** Makes merge lanes longer, or carries them on to the next exit so weaving traffic has a lane of its own. */
export function longerMerges(ctx: Context): Result {
  const { graph, demand } = ctx
  const lanes = mergeLanes(graph)
  if (!lanes.length) return { no: 'No ramp merges onto a freeway here.' }
  const g = structuredClone(graph)
  const notes: string[] = []
  let why = `Every merge lane is already about ${feet(GOOD_MERGE, 100)} ft or longer.`
  for (const { merge, into, length } of lanes) {
    const line = new Path(into.pts)
    const tip = line.project(new Path(merge.pts).at(new Path(merge.pts).length)).s
    const l = laneOf(g, merge.id)
    const z = l.levels ?? l.pts.map((_, k) => l.level[0] + ((l.level[1] - l.level[0]) * k) / (l.pts.length - 1))
    const carry = (to: number) => {
      const s = stretch(into, tip, to)
      const p = new Path(s.pts)
      const steps = Array.from({ length: Math.ceil(p.length / 10) }, (_, i, n = Math.ceil(p.length / 10)) => (p.length * (i + 1)) / n)
      l.pts.push(...steps.map((q) => beside(p, q, W)))
      l.levels = [...z, ...steps.map(() => s.levels!.at(-1)!)]
      l.level = [l.levels[0], l.levels.at(-1)!]
    }
    // An exit lane further along the same freeway lane: join the two.
    const exit = graph.lanes.filter((q) => q.id !== merge.id && q.left === into.id && !graph.connectors.some((c) => c.to === q.id))
      .map((q) => ({ q, s: line.project(q.pts[0]).s })).filter((e) => e.s > tip + 8 && e.s < tip + 400 && line.project(e.q.pts[0]).d < 4.8).sort((a, b) => a.s - b.s)[0]
    if (exit) {
      carry(exit.s - 6)
      g.connectors.push({ id: `${merge.id}>${exit.q.id}`, from: merge.id, to: exit.q.id, ...connectPath(l, laneOf(g, exit.q.id)), control: { kind: 'free' } })
      notes.push(`One merge lane carries on ${feet(exit.s - tip)} ft to the next exit, so entering and leaving traffic get a lane to weave in.`)
      continue
    }
    if (length >= GOOD_MERGE - 15) continue
    const to = Math.min(line.length - 40, tip + GOOD_MERGE - length)
    if (to - tip < 40) {
      why = 'A longer merge lane would reach past the edge of this site.'
      continue
    }
    carry(to)
    notes.push(`One merge lane grows from ${feet(length)} to ${feet(length + to - tip)} ft.`)
  }
  if (!notes.length) return { no: why }
  if (!allServed(g, demand)) return { no: 'Some drivers would have no route.' }
  const at = lanes[0].merge.pts.at(-1)!
  const before = straysNear(graph, at, 2000)
  if ([...straysNear(g, at, 2000)].some((k) => !before.has(k))) return { no: 'A longer merge lane would run into another road.' }
  if (hitsBuilding(g, graph, ctx.land)) return { no: 'A mapped building is in the way.' }
  return { graph: g, notes: [...notes, landNote(at, 250, ctx.land), 'Bridges and slopes beside the freeway are not in the check.'] }
}

const FULL = 1900 // vehicles per hour a freeway lane carries when merging works well
const BUSY = 1250 // per lane, above which breakdowns at merges become likely
const BEFORE_MERGE = 95 // run-up from the meter to the merge, m
const METER_SPEED = 5 // drivers roll up to a meter expecting to stop, m/s
const STORAGE = 90 // queue room behind it, m

/** Signals that let ramp traffic onto the freeway a car at a time. */
export function rampMeters(ctx: Context): Result {
  const { graph, net, demand } = ctx
  const lanes = mergeLanes(graph)
  if (!lanes.length) return { no: 'No ramp merges onto a freeway here.' }
  const { flow } = assignFlows(net, demand)
  const g = structuredClone(graph)
  const notes: string[] = []
  let why = ''
  for (const { merge, into, start } of lanes) {
    const feeder = graph.connectors.filter((c) => c.to === merge.id)
    // The ramp is the lane itself where it runs on beside the freeway, or whatever feeds it.
    const own = start > BEFORE_MERGE + STORAGE
    const ramp = own ? merge : feeder.length === 1 ? laneOf(graph, feeder[0].from) : undefined
    const ahead = own ? start : 0
    if (!ramp) {
      why ||= 'Several lanes feed the merge.'
      continue
    }
    const length = own ? start : new Path(ramp.pts).length
    const line = ahead ? ahead - BEFORE_MERGE : length - Math.max(20, BEFORE_MERGE - new Path(feeder[0].pts).length)
    if (line < STORAGE) {
      why ||= 'The ramp is too short to hold a queue behind a meter.'
      continue
    }
    const rampFlow = graph.connectors.filter((c) => c.to === ramp.id).reduce((t, c) => t + (flow.get(c.id) ?? 0), 0)
    const main = mainFlow(ctx, into)
    const perLane = (main.flow + rampFlow) / main.lanes
    if (perLane < BUSY) {
      why ||= `The freeway carries about ${(Math.round(perLane / 50) * 50).toLocaleString('en-US')} vehicles per hour per lane after the merge. Below ${BUSY.toLocaleString('en-US')}, a meter only adds delay.`
      continue
    }
    const rate = Math.max(240, Math.min(900, FULL * main.lanes - main.flow))
    const cycle = Math.round((3600 / rate) * 2) / 2
    const target = laneOf(g, ramp.id)
    if (target.right || (!own && target.left)) {
      why ||= 'The ramp has more than one lane.'
      continue
    }
    split(g, [ramp.id], () => [line, line + 4])
    const up = laneOf(g, ramp.id)
    if (own) up.left = undefined
    if (own && laneOf(g, into.id).right === ramp.id) laneOf(g, into.id).right = `${ramp.id}~`
    const c = g.connectors.find((q) => q.from === ramp.id && q.to === `${ramp.id}~`)!
    const id = `meter ${ramp.id}`
    c.control = { kind: 'signal', signal: id }
    c.speed = Math.min(c.speed, METER_SPEED)
    g.signals.push({ id, offset: 0, phases: [{ go: [c.id], green: 1.5, yellow: 1, allRed: Math.max(1, cycle - 2.5) }] })
    notes.push(`One ramp gets a signal that lets a car go every ${cycle} s, about ${Math.round(3600 / cycle / 10) * 10} an hour.`)
  }
  if (!notes.length) return { no: why }
  if (!allServed(g, demand)) return { no: 'Some drivers would have no route.' }
  return { graph: g, notes: [...notes, 'Uses the ramp as it is, with no new pavement.'] }
}

/** Traffic and number of through lanes on the freeway just before a merge. */
function mainFlow({ graph, net, demand }: Context, into: Lane): { flow: number; lanes: number } {
  const all: Lane[] = [into]
  while (all[0].left) all.unshift(laneOf(graph, all[0].left))
  const { flow } = assignFlows(net, demand)
  let total = 0
  for (const l of all) {
    const fed = graph.connectors.filter((c) => c.to === l.id)
    total += fed.reduce((t, c) => t + (flow.get(c.id) ?? 0), 0)
  }
  // At the edge of the site nothing feeds the lanes but their own arrivals.
  for (const [leg, ids] of Object.entries(graph.entries)) if (all.some((l) => ids.includes(l.id))) total += demand.volumes[leg] ?? 0
  return { flow: total, lanes: all.length }
}
