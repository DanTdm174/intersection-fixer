import type { Vec } from '../core/geometry'

/** The subset of Overpass JSON this app reads. */
export interface OsmElement {
  type: 'node' | 'way' | 'relation'
  id: number
  lat?: number
  lon?: number
  nodes?: number[]
  geometry?: { lat: number; lon: number }[]
  tags?: Record<string, string>
  members?: { type: string; ref: number; role: string }[]
}
export interface OsmData {
  center: [number, number]
  elements: OsmElement[]
  /** Date the data was downloaded, YYYY-MM-DD. */
  fetched?: string
  /** Where building outlines were downloaded too. Beyond that, whether something fits is unknown. */
  buildings?: { at: [number, number]; r: number }
}

export const CLASSES = [
  'motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential', 'living_street',
  'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link',
]

/** Where a value came from. Anything not in OpenStreetMap is an assumption until the user edits it. */
export type Source = 'osm' | 'assumed' | 'edited'
export interface Val<T> { v: T; src: Source }

export interface RoadNode extends Vec { id: number; tags: Record<string, string> }

/** One direction of travel along a way, between two nodes where ways meet. */
export interface Arc {
  id: string
  way: number
  from: number
  to: number
  nodes: number[]
  pts: Vec[]
  length: number
  cls: string
  name: string
  lanes: Val<number>
  /** Marked directions per lane, left to right. */
  turns?: string[][]
  speed: Val<number>
  z: number
  ring: boolean
  oneway: boolean
  /** Two-way centre turn lane between the directions. */
  centre: boolean
  /** The same stretch in the other direction, if two-way. */
  back?: Arc
  forward: boolean
}

export interface RoadNet {
  nodes: Map<number, RoadNode>
  arcs: Arc[]
  out: Map<number, Arc[]>
  in: Map<number, Arc[]>
  /** Arcs a driver may legally take next. Never straight back along the same road. */
  next: (a: Arc) => Arc[]
  prev: (a: Arc) => Arc[]
  project: (lat: number, lon: number) => Vec
  unproject: (p: Vec) => [number, number]
}

const M = 111_320 // metres per degree of latitude

export function projection(center: [number, number]) {
  const k = Math.cos((center[0] * Math.PI) / 180)
  return {
    project: (lat: number, lon: number): Vec => ({ x: (lon - center[1]) * M * k, y: (lat - center[0]) * M }),
    unproject: (p: Vec): [number, number] => [center[0] + p.y / M, center[1] + p.x / (M * k)],
  }
}

const base = (cls: string) => cls.replace('_link', '')
export const isLink = (cls: string) => cls.endsWith('_link')
export const rankOf = (cls: string) => CLASSES.indexOf(base(cls)) + (isLink(cls) ? 0.5 : 0)

const MPH = 0.44704
const TYPICAL_MPH: Record<string, number> = {
  motorway: 65, trunk: 50, primary: 40, secondary: 35, tertiary: 30, unclassified: 25, residential: 25, living_street: 15,
}

function speedOf(tags: Record<string, string>, cls: string): Val<number> {
  const m = /^(\d+(?:\.\d+)?)\s*(mph)?$/.exec(tags.maxspeed ?? '')
  // A bare number is km/h by OpenStreetMap convention.
  if (m && +m[1] > 0) return { v: +m[1] * (m[2] ? MPH : 1 / 3.6), src: 'osm' }
  return { v: (cls === 'motorway_link' ? 45 : TYPICAL_MPH[base(cls)]) * MPH, src: 'assumed' }
}

const count = (s?: string) => {
  const n = Number(s)
  return Number.isInteger(n) && n > 0 && n < 12 ? n : undefined
}

function lanesOf(tags: Record<string, string>, cls: string, oneway: boolean, forward: boolean): Pick<Arc, 'lanes' | 'turns' | 'centre'> {
  const dir = forward ? 'forward' : 'backward'
  const raw = oneway ? tags['turn:lanes'] ?? tags[`turn:lanes:${dir}`] : tags[`turn:lanes:${dir}`]
  const turns = raw?.split('|').map((t) => t.split(';').filter((q) => q && q !== 'none'))
  const centre = !oneway && (!!count(tags['lanes:both_ways']) || !!tags['turn:lanes:both_ways'])
  const total = count(tags.lanes)
  const mine = count(tags[`lanes:${dir}`])
  const theirs = count(tags[`lanes:${forward ? 'backward' : 'forward'}`])
  const done = (v: number, src: Source) => ({
    lanes: { v, src }, turns: turns?.length === v && turns.some((t) => t.length) ? turns : undefined, centre,
  })
  if (turns && turns.length < 9) return done(turns.length, 'osm')
  if (mine) return done(mine, 'osm')
  if (oneway) return total ? done(total, 'osm') : done(base(cls) === 'motorway' && !isLink(cls) ? 2 : 1, 'assumed')
  if (total && theirs && total > theirs) return done(total - theirs - (centre ? 1 : 0) || 1, 'osm')
  if (total) {
    const even = total - (centre ? 1 : 0)
    // An odd total with no split given does not say which side has the extra lane.
    return done(Math.max(1, Math.floor(even / 2)), even % 2 === 0 || total === 1 ? 'osm' : 'assumed')
  }
  return done(['trunk', 'primary'].includes(cls) ? 2 : 1, 'assumed')
}

export function readRoads(data: OsmData, skip: (cls: string) => boolean = () => false): RoadNet {
  const { project, unproject } = projection(data.center)
  const nodes = new Map<number, RoadNode>()
  for (const e of data.elements) {
    if (e.type === 'node' && e.lat !== undefined && e.lon !== undefined) {
      nodes.set(e.id, { id: e.id, tags: e.tags ?? {}, ...project(e.lat, e.lon) })
    }
  }
  const ways = data.elements.filter((e) => {
    const cls = e.tags?.highway ?? ''
    return e.type === 'way' && CLASSES.includes(cls) && !skip(cls) && e.tags?.area !== 'yes'
  })
  const uses = new Map<number, number>()
  const parts: { way: OsmElement; ids: number[] }[] = []
  for (const way of ways) {
    // Clipped extracts can lack nodes; keep the longest stretches that are present.
    let ids: number[] = []
    for (const id of [...(way.nodes ?? []), -1]) {
      if (nodes.has(id)) ids.push(id)
      else {
        if (ids.length > 1) parts.push({ way, ids })
        ids = []
      }
    }
  }
  for (const { ids } of parts) ids.forEach((id, i) => uses.set(id, (uses.get(id) ?? 0) + (i === 0 || i === ids.length - 1 ? 2 : 1)))

  const arcs: Arc[] = []
  const out = new Map<number, Arc[]>()
  const into = new Map<number, Arc[]>()
  const add = (a: Arc) => {
    arcs.push(a)
    out.set(a.from, [...(out.get(a.from) ?? []), a])
    into.set(a.to, [...(into.get(a.to) ?? []), a])
  }
  for (const { way, ids } of parts) {
    const tags = way.tags!
    const cls = tags.highway
    const ring = tags.junction === 'roundabout' || tags.junction === 'circular'
    const flip = tags.oneway === '-1'
    const oneway = flip || ['yes', 'true', '1'].includes(tags.oneway ?? '') || (tags.oneway !== 'no' && (ring || cls === 'motorway'))
    const layer = Number(tags.layer)
    const z = Number.isFinite(layer) && tags.layer ? layer : tags.bridge && tags.bridge !== 'no' ? 1 : tags.tunnel && tags.tunnel !== 'no' ? -1 : 0
    const make = (seq: number[], forward: boolean, k: number): Arc | undefined => {
      const pts = seq.map((id) => nodes.get(id)!).map(({ x, y }) => ({ x, y }))
      let length = 0
      for (let i = 1; i < pts.length; i++) length += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y)
      if (length < 0.01) return undefined
      return {
        id: `${way.id}.${k}${forward ? 'f' : 'b'}`, way: way.id, from: seq[0], to: seq[seq.length - 1], nodes: seq, pts, length,
        cls, name: tags.name ?? tags.ref ?? tags['destination:ref'] ?? '', speed: speedOf(tags, cls), z, ring, oneway, forward,
        ...lanesOf(tags, cls, oneway, forward),
      }
    }
    for (let i = 0, k = 0; i < ids.length - 1; k++) {
      let j = i + 1
      while (j < ids.length - 1 && uses.get(ids[j])! < 2) j++
      const seq = ids.slice(i, j + 1)
      const f = flip ? undefined : make(seq, true, k)
      const b = oneway && !flip ? undefined : make([...seq].reverse(), false, k)
      if (f) add(f)
      if (b) add(b)
      if (f && b) [f.back, b.back] = [b, f]
      i = j
    }
  }
  for (const circle of circles(arcs, out, nodes)) for (const a of circle) a.ring = true

  // Turn restrictions that act at a single node.
  const banned = new Set<string>()
  const only = new Map<string, number>()
  for (const r of data.elements) {
    const kind = r.tags?.restriction
    if (r.type !== 'relation' || !kind) continue
    const get = (role: string) => r.members?.filter((m) => m.role === role) ?? []
    const [from, via, to] = [get('from'), get('via'), get('to')]
    if (via.length !== 1 || via[0].type !== 'node') continue
    for (const f of from) for (const t of to) {
      if (kind.startsWith('no_') && kind !== 'no_u_turn') banned.add(`${f.ref}|${via[0].ref}|${t.ref}`)
      if (kind.startsWith('only_')) only.set(`${f.ref}|${via[0].ref}`, t.ref)
    }
  }
  const legal = (a: Arc, b: Arc) => {
    if (b === a.back || banned.has(`${a.way}|${a.to}|${b.way}`)) return false
    const must = only.get(`${a.way}|${a.to}`)
    return must === undefined || must === b.way
  }
  const nexts = new Map(arcs.map((a) => [a, (out.get(a.to) ?? []).filter((b) => legal(a, b))]))
  const prevs = new Map(arcs.map((a) => [a, (into.get(a.from) ?? []).filter((b) => legal(b, a))]))
  return { nodes, arcs, out, in: into, next: (a) => nexts.get(a)!, prev: (a) => prevs.get(a)!, project, unproject }
}

const CIRCLE = 260 // m round

/** Small round one-way circuits that run anticlockwise: traffic circles, whether or not the map tags them as such. */
function circles(arcs: Arc[], out: Map<number, Arc[]>, nodes: Map<number, RoadNode>): Arc[][] {
  const part = (a: Arc) => a.oneway && !a.cls.startsWith('motorway') && !a.nodes.some((n) => nodes.get(n)!.tags.highway === 'traffic_signals')
  const found: Arc[][] = []
  for (const start of arcs) {
    if (start.ring || !part(start) || found.some((f) => f.includes(start))) continue
    const walk = (path: Arc[], length: number): Arc[] | undefined => {
      const last = path[path.length - 1]
      if (last.to === start.from) return round(path, length) ? path : undefined
      for (const a of out.get(last.to) ?? []) {
        if (!part(a) || length + a.length > CIRCLE || path.some((q) => q.from === a.to && q !== start)) continue
        const got = walk([...path, a], length + a.length)
        if (got) return got
      }
      return undefined
    }
    const circle = walk([start], start.length)
    if (circle) found.push(circle)
  }
  return found
}

function round(path: Arc[], length: number): boolean {
  const pts = path.flatMap((a) => a.pts.slice(1))
  const area = pts.reduce((t, p, i) => t + p.x * pts[(i + 1) % pts.length].y - pts[(i + 1) % pts.length].x * p.y, 0) / 2
  return area > 0 && (4 * Math.PI * area) / length ** 2 > 0.85
}
