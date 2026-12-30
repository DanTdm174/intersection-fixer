import { dist, wrap, type Vec } from '../core/geometry'
import { isLink, rankOf, readRoads, type Arc, type OsmData, type RoadNet, type Source, type Val } from './roads'

/** The site as the user sees and corrects it: junctions joined by roads, each with per-lane movements. */
export interface SiteLane {
  /** Roads this lane leads to. */
  to: string[]
  /** Length back from the stop line, if the lane does not run the whole way. */
  pocket?: number
}
export type Rule = 'free' | 'yield' | 'stop'
export type Control = 'signal' | 'signs'

export interface SiteRoad {
  id: string
  name: string
  /** Leg label where the road enters or leaves the site. */
  leg?: string
  cls: string
  /** Junction at each end; undefined where the road runs off the site. */
  from?: string
  to?: string
  pts: Vec[]
  z: number[] // level from each point to the next
  speed: Val<number>
  oneway: boolean
  centre: boolean
  ring: boolean
  lanes: SiteLane[]
  laneSrc: Source
  turnSrc: Source
  /** Extra lane on the right at the start that ends after this distance (acceleration lane). */
  accel?: number
  accelSrc?: Source
  rule: Val<Rule>
}

export interface SiteJunction {
  id: string
  nodes: number[]
  at: Vec
  control: Val<Control>
  in: string[]
  out: string[]
  /** Movements that are possible, by approach. */
  moves: Record<string, string[]>
  /** The mapped way through the junction, by approach and exit, where there is one. */
  via?: Record<string, { pts: Vec[]; z: number[] }>
}

export interface Boundary { x: number; y: number; r: number }
export interface SiteModel {
  boundary: Boundary
  roads: Map<string, SiteRoad>
  junctions: SiteJunction[]
  notes: string[]
}

const JOIN = 28 // junction nodes closer than this along a road act as one junction
const MIN_LEG = 90 // shortest leg worth simulating, m
const SPILL = 60 // how far past the boundary a junction may be completed, m
const MOVE_MAX = 140 // longest path through one junction
const deg = (d: number) => (d * Math.PI) / 180

export const heading = (pts: Vec[], end: 'start' | 'end', reach = 15): number => {
  const p = end === 'end' ? [...pts].reverse() : pts
  let i = 1
  while (i < p.length - 1 && dist(p[0], p[i]) < reach) i++
  return end === 'end' ? Math.atan2(p[0].y - p[i].y, p[0].x - p[i].x) : Math.atan2(p[i].y - p[0].y, p[i].x - p[0].x)
}
export const turnAngle = (a: Pick<SiteRoad, 'pts'>, b: Pick<SiteRoad, 'pts'>) => wrap(heading(b.pts, 'start') - heading(a.pts, 'end'))

/** Nodes where a driver has a choice, or where streams meet or cross. */
function decisions(net: RoadNet): Set<number> {
  const set = new Set<number>()
  // Two roads can cross with every turn banned, as where a diverging diamond swaps sides.
  for (const [id, into] of net.in) {
    if (into.length < 2) continue
    const streams = into.flatMap((a) => net.next(a).map((x) => ({ a, x, from: wrap(heading(a.pts, 'end', 5) + Math.PI), to: heading(x.pts, 'start', 5) })))
    const between = (h: number, from: number, to: number) => wrap(h - from - Math.PI) + Math.PI < wrap(to - from - Math.PI) + Math.PI
    if (streams.some((p) => streams.some((q) => p.a !== q.a && p.x !== q.x && p.a.back !== q.x && p.x.back !== q.a && between(q.from, p.from, p.to) !== between(q.to, p.from, p.to)))) set.add(id)
  }
  for (const a of net.arcs) {
    if (net.next(a).length > 1) set.add(a.to)
    if (net.prev(a).length > 1) set.add(a.from)
  }
  return set
}

/** Follow a road to the next node in `stops`, going straight on elsewhere. */
function walk(net: RoadNet, first: Arc, stops: Set<number>, max: number, dir: 1 | -1 = 1): { arcs: Arc[]; end?: number; length: number } {
  const arcs = [first]
  let length = first.length
  const seen = new Set([first.id])
  for (;;) {
    const a = arcs[arcs.length - 1]
    const node = dir > 0 ? a.to : a.from
    if (stops.has(node)) return { arcs, end: node, length }
    if (length >= max) return { arcs, length }
    const options = dir > 0 ? net.next(a) : net.prev(a)
    const bend = (b: Arc) =>
      Math.abs(wrap(dir > 0 ? heading(b.pts, 'start') - heading(a.pts, 'end') : heading(a.pts, 'start') - heading(b.pts, 'end'))) +
      (b.name === a.name ? 0 : 0.35) + (b.cls === a.cls ? 0 : 0.15)
    const best = options.length === 1 ? options[0] : [...options].sort((p, q) => bend(p) - bend(q))[0]
    if (!best || seen.has(best.id) || (options.length > 1 && bend(best) > 1.4)) return { arcs, length }
    seen.add(best.id)
    arcs.push(best)
    length += best.length
  }
}

const bigRoad = (cls: string) => cls === 'motorway' || cls === 'motorway_link'

/** Too close to be two junctions. Freeway merges stay apart, but not a ramp's crossings with the two sides of one street. */
function oneJunction(net: RoadNet, a: number, b: number, arcs: Arc[]): boolean {
  const street = (id: number) => [...(net.out.get(id) ?? []), ...(net.in.get(id) ?? [])].some((q) => !bigRoad(q.cls))
  return !arcs.some((q) => bigRoad(q.cls)) || (arcs.every((q) => q.cls !== 'motorway') && street(a) && street(b))
}

const BIG = 45 // decision points; more than one interchange has

/** Starting boundary: the junction nearest the click, its whole ring if it is a roundabout, or its whole interchange. */
export function suggestBoundary(data: OsmData, at: Vec): Boundary | undefined {
  const net = readRoads(data)
  const picks = decisions(net)
  let first: number | undefined
  let near = Infinity
  for (const id of picks) {
    const d = dist(net.nodes.get(id)!, at)
    if (d < near) [near, first] = [d, id]
  }
  if (first === undefined || near > 250) return undefined
  const touches = (id: number, test: (a: Arc) => boolean) => [...(net.out.get(id) ?? []), ...(net.in.get(id) ?? [])].some(test)
  // Where a diverging diamond swaps sides, roads cross but nobody turns; look past it for the ramps.
  const swap = (id: number) => (net.in.get(id) ?? []).every((a) => net.next(a).length < 2) && (net.out.get(id) ?? []).every((a) => net.prev(a).length < 2)
  const nearRamp = (id: number) => swap(id) || touches(id, (a) => a.cls === 'motorway_link')
  const start = first
  const grow = (limit: number) => {
  const inSite = new Set([start])
  const todo = [start]
  while (todo.length) {
    const id = todo.pop()!
    const steps = [
      ...(net.out.get(id) ?? []).map((a) => walk(net, a, picks, 600)),
      ...(net.in.get(id) ?? []).map((a) => walk(net, a, picks, 600, -1)),
    ]
    for (const { arcs, end, length } of steps) {
      if (end === undefined || inSite.has(end)) continue
      const ramp = arcs.every((a) => a.cls === 'motorway_link')
      const ring = arcs.every((a) => a.ring)
      const across = arcs.every((a) => !bigRoad(a.cls)) && length < 350 &&
        nearRamp(id) && nearRamp(end)
      const close = length < JOIN
      if (!(ramp || ring || across || close) || dist(net.nodes.get(end)!, net.nodes.get(start)!) > limit) continue
      if (close && !ramp && !ring && !across && dist(net.nodes.get(end)!, net.nodes.get(start)!) > 70) continue
      inSite.add(end)
      todo.push(end)
    }
  }
  return inSite
  }
  const circle = (limit: number): Boundary => {
    const pts = [...grow(limit)].map((id) => net.nodes.get(id)!)
    const xs = pts.map((p) => p.x)
    const ys = pts.map((p) => p.y)
    const c = { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 }
    return { ...c, r: Math.max(30, Math.max(...pts.map((p) => dist(p, c))) + 12) }
  }
  const major = [...picks].filter((id) => touches(id, (a) => !['residential', 'unclassified', 'living_street'].includes(a.cls)))
  // Along a city freeway one interchange runs into the next. Keep to the part around the click.
  let best = circle(600)
  for (const limit of [450, 330, 240]) if (major.filter((id) => dist(net.nodes.get(id)!, best) < best.r).length > BIG) best = circle(limit)
  return best
}

const COMPASS = ['east', 'northeast', 'north', 'northwest', 'west', 'southwest', 'south', 'southeast']
const compass = (h: number) => COMPASS[((Math.round(h / (Math.PI / 4)) % 8) + 8) % 8]
const at = (id: number) => `j${id}`

/** Reads junctions, roads, lanes and controls inside a boundary. `joins` forces nodes into one junction. */
export function extractSite(data: OsmData, boundary: Boundary, joins: number[][] = [], extra: number[] = []): SiteModel {
  const notes: string[] = []
  const inside = (p: Vec) => dist(p, boundary) <= boundary.r
  const all = readRoads(data)
  const interchange = all.arcs.some((a) => a.cls === 'motorway_link' && a.nodes.some((n) => inside(all.nodes.get(n)!)))
  // Around an interchange, side streets would swamp the picture; leave them out and say so.
  const minor = (cls: string) => interchange && boundary.r > 120 && ['residential', 'unclassified', 'living_street'].includes(cls)
  const dropped = new Set(all.arcs.filter((a) => minor(a.cls) && a.name && a.nodes.some((n) => inside(all.nodes.get(n)!))).map((a) => a.name))
  if (dropped.size) notes.push(`Left out minor streets: ${[...dropped].slice(0, 6).join(', ')}${dropped.size > 6 ? ` and ${dropped.size - 6} more` : ''}.`)
  const net = dropped.size ? readRoads(data, minor) : all
  const node = (id: number) => net.nodes.get(id)!
  const every = decisions(net)
  const picks = new Set([...every].filter((id) => inside(node(id))))
  for (const id of extra) if (net.nodes.has(id)) picks.add(id)
  // A boundary that cuts through a junction takes the whole junction.
  for (const id of picks) {
    for (const [first, dir] of [...(net.out.get(id) ?? []).map((a) => [a, 1] as const), ...(net.in.get(id) ?? []).map((a) => [a, -1] as const)]) {
      const w = walk(net, first, every, JOIN, dir)
      if (w.end === undefined || w.length >= JOIN || w.arcs.some((q) => q.ring) || !oneJunction(net, id, w.end, w.arcs)) continue
      if (dist(node(w.end), boundary) <= boundary.r + SPILL) picks.add(w.end)
    }
  }

  // ---- group nearby nodes into junctions
  const parent = new Map([...picks].map((id) => [id, id]))
  const root = (id: number): number => (parent.get(id) === id ? id : root(parent.get(id)!))
  const union = (a: number, b: number) => parent.set(root(a), root(b))
  for (const id of picks) {
    for (const a of net.out.get(id) ?? []) {
      const w = walk(net, a, picks, JOIN)
      if (w.end !== undefined && w.length < JOIN && !w.arcs.every((q) => q.ring) && oneJunction(net, id, w.end, w.arcs)) union(id, w.end)
    }
  }
  for (const group of joins) {
    const known = group.filter((id) => picks.has(id))
    known.forEach((id) => union(known[0], id))
  }
  const home = (id: number) => at(root(id))
  const members = new Map<string, number[]>()
  for (const id of picks) members.set(home(id), [...(members.get(home(id)) ?? []), id])

  // ---- roads between junctions, and legs that leave the site
  interface Chain { id: string; arcs: Arc[]; from?: string; to?: string; length: number; loop?: number }
  const chains: Chain[] = []
  const through = new Set<string>() // arcs inside a junction
  const reach = (a: Arc) => (a.cls === 'motorway' ? 500 : 240)
  const SEARCH = 1800 // keep looking this far for the next junction before calling a road a leg
  const near = (arcs: Arc[], max: number) => {
    let sum = 0
    return arcs.filter((a) => (sum += a.length) - a.length < max)
  }
  for (const id of picks) {
    for (const a of net.out.get(id) ?? []) {
      const w = walk(net, a, picks, SEARCH)
      // A road that only comes back round the block to where it started is a leg, not a link.
      const loops = w.end !== undefined && home(w.end) === home(id) && w.length >= 90 && !w.arcs.every((q) => q.ring)
      const to = w.end === undefined || loops ? undefined : home(w.end)
      if (to === home(id) && w.length < 90 && !w.arcs.some((q) => q.ring)) w.arcs.forEach((q) => through.add(q.id))
      else chains.push({ id: `${a.id}>`, arcs: to === undefined ? near(w.arcs, reach(a)) : w.arcs, from: home(id), to, length: w.length, loop: loops ? w.length : undefined })
    }
    for (const a of net.in.get(id) ?? []) {
      const w = walk(net, a, picks, SEARCH, -1)
      const loops = w.end !== undefined && home(w.end) === home(id) && w.length >= 90 && !w.arcs.every((q) => q.ring)
      if (w.end === undefined || loops) chains.push({ id: `>${a.id}`, arcs: near(w.arcs, reach(a)).reverse(), to: home(id), length: Math.min(w.length, reach(a)), loop: loops ? w.length : undefined })
    }
  }
  // Legs stop short of any other road they would meet beyond the boundary. If that leaves
  // no room for a queue, the place where they meet belongs to the site.
  const close = new Set<number>()
  const uses = chains.map((c) => ({ c, nodes: new Set(c.arcs.flatMap((a) => a.nodes)), arcs: new Set(c.arcs) }))
  const room = (c: Chain, max: number) => {
    let sum = 0
    for (const a of c.from ? c.arcs : [...c.arcs].reverse()) {
      sum += a.length
      const n = c.from ? a.to : a.from
      // The other direction of the same road does not count as crossing it.
      if (!picks.has(n) && uses.some((o) => o.c !== c && o.nodes.has(n) && !(a.back && o.arcs.has(a.back)))) {
        if (sum < MIN_LEG + 25 && extra.length < 60) close.add(n)
        return Math.min(max, Math.max(30, sum - 25))
      }
    }
    return max
  }
  // Both ends of a loop are the same road, so each gets less than half of it.
  const rooms = new Map(chains.filter((c) => !c.from || !c.to).map((c) => [c.id, Math.min(c.loop ? c.loop / 2 - 8 : Infinity, room(c, reach(c.from ? c.arcs[0] : c.arcs[c.arcs.length - 1])))]))
  if (close.size) return extractSite(data, boundary, joins, [...extra, ...close])
  const starts = new Map(chains.filter((c) => c.from).map((c) => [c.arcs[0].id, c]))

  // ---- possible movements
  const moves = new Map<string, Set<string>>()
  const via = new Map<string, { pts: Vec[]; z: number[] }>()
  for (const c of chains) {
    if (!c.to) continue
    const found = new Set<string>()
    const last = c.arcs[c.arcs.length - 1]
    const enter = heading(c.arcs.flatMap((a) => a.pts), 'end')
    const seen = new Set<string>()
    const go = (a: Arc, length: number, way: Arc[]) => {
      for (const b of net.next(a)) {
        const out = starts.get(b.id)
        if (out && out.from === c.to) {
          const turn = Math.abs(wrap(heading(out.arcs.flatMap((q) => q.pts), 'start') - enter))
          const same = !!last.name && last.name === b.name && !b.ring && !last.ring
          if (turn < deg(same ? 105 : 148)) {
            found.add(out.id)
            const at = `${c.id}|${out.id}`
            if (way.length && !via.has(at)) via.set(at, { pts: way.flatMap((q) => q.pts), z: way.flatMap((q) => q.pts.map(() => q.z)) })
          }
        } else if (through.has(b.id) && !seen.has(b.id) && length + b.length < MOVE_MAX) {
          seen.add(b.id)
          go(b, length + b.length, [...way, b])
        }
      }
    }
    go(last, 0, [])
    moves.set(c.id, found)
  }
  // Roads that lead nowhere, or that nothing leads to, cannot carry traffic.
  for (let again = true; again; ) {
    again = false
    const live = new Set(chains.map((c) => c.id))
    for (let i = chains.length - 1; i >= 0; i--) {
      const c = chains[i]
      const stuck = c.to && ![...moves.get(c.id)!].some((m) => live.has(m))
      const orphan = c.from && !chains.some((o) => moves.get(o.id)?.has(c.id))
      if (!stuck && !orphan) continue
      chains.splice(i, 1)
      live.delete(c.id)
      again = true
    }
  }
  const live = new Set(chains.map((c) => c.id))
  const movesOf = (id: string) => [...(moves.get(id) ?? [])].filter((m) => live.has(m))

  // ---- lanes
  const roads = new Map<string, SiteRoad>()
  for (const c of chains) {
    const last = c.arcs[c.arcs.length - 1]
    const main = c.to ? last : c.arcs[0]
    const pts: Vec[] = []
    const z: number[] = []
    for (const a of c.arcs) {
      a.pts.forEach((p, i) => {
        if (i === 0 && pts.length) return
        pts.push(p)
        if (i > 0) z.push(a.z)
      })
    }
    z.push(z[z.length - 1])
    const { lanes, accel } = laneCounts(c.arcs, !!c.to, c.length)
    roads.set(c.id, {
      id: c.id, name: main.name || (isLink(main.cls) ? 'Ramp' : 'Unnamed road'), cls: main.cls, from: c.from, to: c.to,
      ...(trimLeg(pts, z, c.from ? undefined : 'start', c.to ? undefined : 'end', rooms.get(c.id) ?? Infinity, reach(main))),
      speed: main.speed, oneway: main.oneway, centre: c.arcs.some((a) => a.centre), ring: c.arcs.every((a) => a.ring),
      lanes, laneSrc: main.lanes.src, turnSrc: main.turns ? 'osm' : 'assumed', accel, accelSrc: accel ? 'osm' : undefined,
      rule: { v: 'free', src: 'assumed' },
    })
  }
  for (const c of chains) {
    if (!c.to) continue
    const road = roads.get(c.id)!
    const dests = movesOf(c.id).map((m) => roads.get(m)!)
    assignTurns(road, dests, c.arcs[c.arcs.length - 1].turns, notes)
  }

  // ---- junctions and their control
  const junctions: SiteJunction[] = []
  for (const [id, ids] of members) {
    const into = chains.filter((c) => c.to === id)
    const out = chains.filter((c) => c.from === id)
    if (!into.length || !out.length) continue
    const pts = ids.map(node)
    const j: SiteJunction = {
      id, nodes: ids,
      at: { x: pts.reduce((t, p) => t + p.x, 0) / pts.length, y: pts.reduce((t, p) => t + p.y, 0) / pts.length },
      control: { v: 'signs', src: 'assumed' }, in: into.map((c) => c.id), out: out.map((c) => c.id),
      moves: Object.fromEntries(into.map((c) => [c.id, movesOf(c.id)])),
      via: Object.fromEntries(into.flatMap((c) => movesOf(c.id).flatMap((m) => (via.has(`${c.id}|${m}`) ? [[`${c.id}|${m}`, via.get(`${c.id}|${m}`)!]] : [])))),
    }
    const inner = net.arcs.filter((a) => through.has(a.id) && ids.includes(a.from)).flatMap((a) => a.nodes)
    readControl(net, j, into, roads, inner, notes)
    junctions.push(j)
  }
  nameLegs(roads, chains, boundary)
  return { boundary, roads, junctions, notes }
}

/** Legs are cut to a common length; dead-end stubs are extended so queues have somewhere to stand. */
function trimLeg(pts: Vec[], z: number[], open1: 'start' | undefined, open2: 'end' | undefined, max: number, usual: number): { pts: Vec[]; z: number[] } {
  if (!open1 && !open2) return { pts, z }
  let p = open1 ? [...pts].reverse() : [...pts]
  let q = open1 ? [...z.slice(0, -1).reverse(), z[0]] : [...z]
  let len = 0
  for (let i = 1; i < p.length; i++) {
    const d = dist(p[i - 1], p[i])
    if (len + d >= max) {
      const f = (max - len) / d
      p = [...p.slice(0, i), { x: p[i - 1].x + (p[i].x - p[i - 1].x) * f, y: p[i - 1].y + (p[i].y - p[i - 1].y) * f }]
      q = q.slice(0, p.length)
      len = max
      break
    }
    len += d
  }
  if (len < 90 && max === usual) {
    const h = heading(p, 'end')
    p.push({ x: p[p.length - 1].x + Math.cos(h) * (90 - len), y: p[p.length - 1].y + Math.sin(h) * (90 - len) })
    q.push(q[q.length - 1])
  }
  return open1 ? { pts: p.reverse(), z: [...q.slice(0, -1).reverse(), q[0]] } : { pts: p, z: q }
}

/** Lane count at the stop line, with turn pockets where OpenStreetMap shows fewer lanes upstream. */
function laneCounts(arcs: Arc[], hasEnd: boolean, length: number): { lanes: SiteLane[]; accel?: number } {
  const n = arcs.map((a) => a.lanes.v)
  const first = n[0]
  const last = n[n.length - 1]
  let accel: number | undefined
  if (arcs[0].cls === 'motorway' && n.some((v) => v < first)) {
    const k = n.findIndex((v) => v < first)
    accel = arcs.slice(0, k).reduce((t, a) => t + a.length, 0)
    if (!hasEnd) return { lanes: lanes(n[k]), accel }
  }
  if (!hasEnd) return { lanes: lanes(first) }
  let upstream = last
  let pocket = 0
  for (let i = arcs.length - 1; i >= 0; i--) {
    if (n[i] < last) {
      upstream = n[i]
      break
    }
    pocket += arcs[i].length
  }
  const out = lanes(last)
  if (upstream < last && pocket < length - 20 && pocket > 12) {
    // The added lanes are the marked left-turn ones first, then right-turn ones.
    const turns = arcs[arcs.length - 1].turns
    const only = (i: number, side: string) => !!turns?.[i].length && turns[i].every((t) => t.includes(side))
    let extra = last - upstream
    let [l, r] = [0, last - 1]
    while (extra > 0 && only(l, 'left')) { out[l++].pocket = pocket; extra-- }
    while (extra > 0 && r > l && only(r, 'right')) { out[r--].pocket = pocket; extra-- }
    while (extra-- > 0) out[l++].pocket = pocket
  }
  return { lanes: out, accel }
}
const lanes = (n: number): SiteLane[] => Array.from({ length: n }, () => ({ to: [] }))

const TOKENS: Record<string, number> = {
  sharp_left: 135, left: 90, slight_left: 35, merge_to_left: 0, through: 0, merge_to_right: 0, slight_right: -35, right: -90, sharp_right: -135,
}

/** Gives every lane its destinations, from lane markings where tagged and ordinary defaults otherwise. */
export function assignTurns(road: SiteRoad, dests: SiteRoad[], marks: string[][] | undefined, notes: string[] = []) {
  for (const l of road.lanes) l.to = []
  const order = dests.map((d) => ({ d, deg: (turnAngle(road, d) * 180) / Math.PI })).sort((a, b) => b.deg - a.deg)
  const n = road.lanes.length
  if (!order.length) return
  if (order.length === 1) {
    for (const l of road.lanes) l.to = [order[0].d.id]
    return
  }
  if (marks) {
    const used = [...new Set(marks.flat())].filter((t) => t in TOKENS && !t.startsWith('merge')).sort((a, b) => TOKENS[b] - TOKENS[a])
    const pick = new Map<string, string>()
    if (used.length === order.length && order.every((o, i) => Math.abs(o.deg - TOKENS[used[i]]) < 100)) order.forEach((o, i) => pick.set(o.d.id, used[i]))
    else {
      for (const o of order) {
        const best = [...used].sort((a, b) => Math.abs(o.deg - TOKENS[a]) - Math.abs(o.deg - TOKENS[b]))[0]
        // `||slight_right` marks an exit-only lane: the arrow belongs to the exit, not to the road ahead.
        // Close to the fork both can point the same way, so a ramp wins a near tie.
        const off = (p: typeof o) => Math.abs(p.deg - TOKENS[best]) - (isLink(p.d.cls) ? 12 : 0)
        if (best && marks.some((m) => !m.length) && order.some((p) => p !== o && off(p) < off(o) - 2)) continue
        if (best && Math.abs(o.deg - TOKENS[best]) < (isLink(o.d.cls) && marks.some((m) => !m.length) ? 110 : 65)) pick.set(o.d.id, best)
        else if (marks.every((m) => m.length)) notes.push(`${road.name}: lane markings do not allow the turn to ${o.d.name}.`)
      }
    }
    marks.forEach((m, i) => (road.lanes[i].to = order.filter((o) => m.includes(pick.get(o.d.id) ?? '-')).map((o) => o.d.id)))
    // Unmarked lanes, and turns no marking covers when some lanes are unmarked, get the straightest option.
    const rest = order.filter((o) => !pick.has(o.d.id))
    const straight = [...(rest.length && marks.some((m) => !m.length) ? rest : order)].sort((a, b) => Math.abs(a.deg) - Math.abs(b.deg))[0]
    for (const l of road.lanes) if (!l.to.length) l.to = [straight.d.id]
    if (!marks.every((m) => m.length)) {
      for (const o of order) {
        if (!road.lanes.some((l) => l.to.includes(o.d.id))) road.lanes[o.deg > 0 ? 0 : n - 1].to.push(o.d.id)
      }
    }
    return
  }
  const near = order.filter((o) => Math.abs(o.deg) < 35)
  const total = order.reduce((t, o) => t + o.d.lanes.length, 0)
  if (near.length === order.length && total <= n + 0) {
    // A fork: lanes peel off in order.
    let i = 0
    for (const o of order) for (let k = 0; k < o.d.lanes.length && i < n; k++) road.lanes[i++].to = [o.d.id]
    while (i < n) road.lanes[i++].to = [order[order.length - 1].d.id]
    return
  }
  const main = [...order].sort((a, b) => Math.min(35, Math.abs(a.deg)) - Math.min(35, Math.abs(b.deg)) || rankOf(a.d.cls) - rankOf(b.d.cls) || Math.abs(a.deg) - Math.abs(b.deg))[0]
  const m = order.indexOf(main)
  if (Math.abs(main.deg) < 35) for (const l of road.lanes) l.to = [main.d.id]
  order.forEach((o, i) => {
    if (o === main && Math.abs(main.deg) < 35) return
    const left = i < m || (i === m && o.deg > 0)
    if (Math.abs(main.deg) < 35) road.lanes[left ? 0 : n - 1].to.push(o.d.id)
    else {
      // No straight-ahead road, as on the stem of a T.
      const half = Math.max(1, Math.floor(n / 2))
      road.lanes.forEach((l, k) => { if (n === 1 || (left ? k < half : k >= half)) l.to.push(o.d.id) })
    }
  })
  for (const l of road.lanes) l.to.sort((a, b) => order.findIndex((o) => o.d.id === a) - order.findIndex((o) => o.d.id === b))
}

function readControl(net: RoadNet, j: SiteJunction, into: { id: string; arcs: Arc[]; length: number }[], roads: Map<string, SiteRoad>, inner: number[], notes: string[]) {
  const tags = (id: number) => net.nodes.get(id)!.tags
  const facing = (a: Arc, t: Record<string, string>, key: string) => {
    const d = t[key] ?? t.direction
    return d === 'forward' ? a.forward : d === 'backward' ? !a.forward : undefined
  }
  /** A control node that applies to this approach, looking back from the junction. */
  const has = (c: { arcs: Arc[]; length: number }, kind: string) => {
    let back = 0
    for (let i = c.arcs.length - 1; i >= 0 && back < 45; i--) {
      const a = c.arcs[i]
      for (let k = a.nodes.length - 1; k >= 0 && back < 45; k--) {
        if (k < a.nodes.length - 1) back += dist(net.nodes.get(a.nodes[k])!, net.nodes.get(a.nodes[k + 1])!)
        const isEnd = i === c.arcs.length - 1 && k === a.nodes.length - 1
        const t = tags(a.nodes[k])
        if (isEnd || t.highway !== kind) continue
        const ok = facing(a, t, kind === 'traffic_signals' ? 'traffic_signals:direction' : 'direction')
        if (ok ?? back < c.length / 2) return true
      }
    }
    return false
  }
  const set = (id: string, v: Rule, src: Source) => (roads.get(id)!.rule = { v, src })
  if ([...j.nodes, ...inner].some((id) => tags(id).highway === 'traffic_signals') || into.some((c) => has(c, 'traffic_signals'))) {
    j.control = { v: 'signal', src: 'osm' }
    for (const c of into) {
      if (has(c, 'stop')) notes.push(`${roads.get(c.id)!.name} has a stop sign, but joins too close to the signal to model on its own. It gets a turn at the signal instead.`)
    }
    return
  }
  if (into.length === 1) {
    j.control = { v: 'signs', src: 'osm' }
    set(into[0].id, has(into[0], 'stop') ? 'stop' : 'free', 'osm')
    return
  }
  if (j.nodes.some((id) => tags(id).highway === 'stop' && tags(id).stop === 'all')) {
    j.control = { v: 'signs', src: 'osm' }
    for (const c of into) set(c.id, 'stop', 'osm')
    return
  }
  const tagged = into.map((c) => (has(c, 'stop') ? 'stop' : has(c, 'give_way') ? 'yield' : undefined))
  const ring = into.some((c) => roads.get(c.id)!.ring)
  if (tagged.some(Boolean) && !(tagged.every((t) => !t))) {
    j.control = { v: 'signs', src: 'osm' }
    into.forEach((c, i) => set(c.id, tagged[i] ?? 'free', tagged[i] ? 'osm' : 'assumed'))
    return
  }
  // Nothing tagged: fall back on road class and shape.
  if (ring) {
    for (const c of into) set(c.id, roads.get(c.id)!.ring ? 'free' : 'yield', 'assumed')
    j.control = { v: 'signs', src: 'assumed' }
    return
  }
  // A ramp gives way to the street it meets, however big its freeway; only the smallest streets give way to it.
  const rank = (c: { id: string }) => {
    const { cls } = roads.get(c.id)!
    return isLink(cls) ? Math.max(rankOf(cls), rankOf('tertiary') + 0.5) : rankOf(cls)
  }
  const top = Math.min(...into.map(rank))
  if (j.out.length === 1) {
    // Streams joining one road: the widest goes first, the others give way.
    const main = [...into].sort((a, b) => rank(a) - rank(b) || roads.get(b.id)!.lanes.length - roads.get(a.id)!.lanes.length)[0]
    for (const c of into) set(c.id, c === main ? 'free' : 'yield', 'assumed')
    return
  }
  const straight = (c: { id: string }) => j.moves[c.id].some((m) => Math.abs(turnAngle(roads.get(c.id)!, roads.get(m)!)) < deg(35))
  const mixed = into.some((c) => rank(c) > top)
  const joining = (c: { id: string }) => isLink(roads.get(c.id)!.cls) && j.moves[c.id].every((m) => Math.abs(turnAngle(roads.get(c.id)!, roads.get(m)!)) < deg(60))
  for (const c of into) {
    if (joining(c)) set(c.id, 'yield', 'assumed')
    else if (mixed) set(c.id, rank(c) > top ? 'stop' : 'free', 'assumed')
    else if (into.length <= 2) set(c.id, straight(c) ? 'free' : 'yield', 'assumed')
    else {
      const isT = into.length === 3 && into.filter(straight).length === 2
      set(c.id, isT && straight(c) ? 'free' : 'stop', 'assumed')
    }
  }
}

/** Pairs the two directions of each leg and names it by street and compass direction. */
function nameLegs(roads: Map<string, SiteRoad>, chains: { id: string; arcs: Arc[]; from?: string; to?: string }[], b: Boundary) {
  const ends = chains.filter((c) => !c.from || !c.to).map((c) => {
    const r = roads.get(c.id)!
    const far = c.from ? r.pts[r.pts.length - 1] : r.pts[0]
    const out = c.from ? heading(r.pts, 'end', 60) : wrap(heading(r.pts, 'start', 60) + Math.PI)
    // Freeways are signed by the way they run, not by where they end up.
    return { c, r, far, dir: r.cls === 'motorway' ? out : Math.atan2(far.y - b.y, far.x - b.x) }
  })
  const legs: { label: string; list: typeof ends }[] = []
  for (const e of ends) {
    const near = e.c.from ? e.c.arcs[0] : e.c.arcs[e.c.arcs.length - 1]
    const mate = legs.find(({ list }) => list.some((o) => {
      if (!!o.c.from === !!e.c.from) return false
      const other = o.c.from ? o.c.arcs[0] : o.c.arcs[o.c.arcs.length - 1]
      return near.back === other || (!!near.name && near.name === other.name && Math.abs(wrap(o.dir - e.dir)) < deg(25) && dist(o.far, e.far) < (e.r.cls === 'motorway' ? 900 : 90))
    }))
    if (mate) mate.list.push(e)
    else legs.push({ label: '', list: [e] })
  }
  const used = new Map<string, number>()
  for (const { list } of legs) {
    const x = list.reduce((t, e) => t + Math.cos(e.dir), 0)
    const y = list.reduce((t, e) => t + Math.sin(e.dir), 0)
    const label = `${list[0].r.name}, ${compass(Math.atan2(y, x))}`
    const k = (used.get(label) ?? 0) + 1
    used.set(label, k)
    for (const e of list) e.r.leg = k > 1 ? `${label} (${k})` : label
  }
}
