import { Path, curve, dist, rad, wrap, type Pose, type Vec } from './geometry'
import { CLEARANCE, LEVEL_GAP } from './conflicts'
import { levels } from './network'
import type { Connector, ControlRule, Lane, LaneGraph, Phase } from './graph'

export const LANE_WIDTH = 3.6
export const LATERAL_ACCEL = 2.6 // m/s2, comfortable cornering
export const mph = (v: number) => v * 0.44704

/** Path, level and comfortable speed of a turn from the end of one lane to the start of another. */
export function connectPath(a: Lane, b: Lane): Pick<Connector, 'pts' | 'level' | 'speed'> {
  const pa = new Path(a.pts)
  const [p, q] = [pa.at(pa.length), new Path(b.pts).at(0)]
  const pts = curve(p, q)
  // Straight on, a small step sideways is where lane counts change, and a kink is where a mapped line
  // turns at a point. Real roads spread both out, so neither slows drivers like a true corner.
  const turn = wrap(q.h - p.h)
  const h = p.h + turn / 2
  const aside = Math.abs(-Math.sin(h) * (q.x - p.x) + Math.cos(h) * (q.y - p.y))
  const over = Math.max(dist(p, q), 3 * Math.min(a.speed, b.speed)) // three seconds of travel
  // On fast roads that goes for wider steps too, as where a two-lane exit leaves.
  const step = LANE_WIDTH * (Math.min(a.speed, b.speed) > 15 ? 3 : 1.5)
  const radius = Math.abs(turn) < 0.6 && aside < step
    ? 1 / Math.max(1e-4, Math.abs(turn) / over + (4 * aside) / over ** 2)
    : new Path(pts).minRadius()
  const bend = Math.sqrt(LATERAL_ACCEL * radius)
  return { pts, level: a.level[1], speed: Math.min(a.speed, b.speed, bend) }
}

/** Adds lanes and connectors by id; connector paths and turning speeds follow from the lanes. */
export class GraphBuilder {
  readonly graph: LaneGraph = { lanes: [], connectors: [], signals: [], entries: {}, exits: {} }

  lane(id: string, pts: Vec[], speed: number, level: number | [number, number] = 0) {
    const l: Lane = { id, pts, speed, level: typeof level === 'number' ? [level, level] : level, width: LANE_WIDTH }
    this.graph.lanes.push(l)
    return l
  }

  /** Declare lanes side by side, listed left to right. */
  beside(...ids: string[]) {
    for (let i = 1; i < ids.length; i++) {
      this.find(ids[i - 1]).right = ids[i]
      this.find(ids[i]).left = ids[i - 1]
    }
  }

  connect(from: string, to: string, control: ControlRule): Connector {
    const a = this.find(from)
    const b = this.find(to)
    const c: Connector = { id: `${from}>${to}`, from, to, ...connectPath(a, b), control }
    this.graph.connectors.push(c)
    return c
  }

  private find(id: string) {
    const l = this.graph.lanes.find((q) => q.id === id)
    if (!l) throw new Error(`Unknown lane "${id}"`)
    return l
  }
}

/** Level along a connector, if it changes. */
export const connLevels = (c: Connector) => (c.levels ? levels({ level: [c.level, c.level], levels: c.levels }, new Path(c.pts)) : undefined)

/** Connectors and lanes that would physically overlap without being joined or modelled as a conflict. */
export function strayOverlaps(g: LaneGraph): [string, string][] {
  const out: [string, string][] = []
  const items = [
    ...g.lanes.map((l) => {
      const path = new Path(l.pts)
      return { id: l.id, path, z: levels(l, path), joins: [] as string[] }
    }),
    ...g.connectors.map((c) => ({ id: c.id, path: new Path(c.pts), z: connLevels(c) ?? (() => c.level), joins: [c.from, c.to] })),
  ]
  for (let i = 0; i < g.lanes.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const [a, b] = [items[i], items[j]]
      if (b.joins.includes(a.id)) continue
      const n = Math.ceil(b.path.length)
      for (let k = 0; k <= n; k++) {
        const s = (b.path.length * k) / n
        const { s: t, d } = a.path.project(b.path.at(s))
        if (d < CLEARANCE && Math.abs(a.z(t) - b.z(s)) < LEVEL_GAP) {
          out.push([a.id, b.id])
          break
        }
      }
    }
  }
  return out
}

/** Part of a polyline between two distances, keeping the level of each stretch. */
export function cut(pts: Vec[], z: number[], from: number, to: number): { pts: Vec[]; z: number[] } {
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

export interface ApproachLane {
  to: string[]
  /** Turn pocket of this length instead of a full-length lane. */
  pocket?: number
}
export interface LegSpec {
  id: string
  /** Direction from the junction outwards, degrees counter-clockwise from east. */
  angle: number
  length: number
  speed: number
  /** Approach lanes from the median outwards. Empty for a one-way leg leading away. */
  in: ApproachLane[]
  out: number
  /** Shift of the leg's centreline end, for offset junctions. */
  offset?: Vec
}
export interface JunctionSpec {
  legs: LegSpec[]
  control: (from: string, to: string) => ControlRule
  /** Phases name movements as "from>to". */
  phases?: (Omit<Phase, 'go' | 'permissive'> & { go: string[]; permissive?: string[] })[]
}

/** At-grade junction with any number of legs at any angle. Stop lines move back until nothing overlaps. */
export function buildJunction(spec: JunctionSpec): LaneGraph {
  const setback = new Map(spec.legs.map((l) => [l.id, 9]))
  for (let round = 0; ; round++) {
    const g = layout(spec, setback)
    const bad = strayOverlaps(g)
    if (!bad.length) return g
    if (round > 80) throw new Error(`Legs overlap: ${bad[0].join(' / ')}`)
    const legs = new Set(bad.flat().flatMap((id) => id.split('>')).map((id) => id.split('.')[0]))
    for (const id of legs) setback.set(id, setback.get(id)! + 1)
  }
}

function layout(spec: JunctionSpec, setback: Map<string, number>): LaneGraph {
  const b = new GraphBuilder()
  const byId = new Map(spec.legs.map((l) => [l.id, l]))
  const point = (l: LegSpec, along: number, right: number): Vec => {
    const h = rad(l.angle)
    return {
      x: (l.offset?.x ?? 0) + Math.cos(h) * along + Math.sin(h) * right,
      y: (l.offset?.y ?? 0) + Math.sin(h) * along - Math.cos(h) * right,
    }
  }
  for (const l of spec.legs) {
    const near = setback.get(l.id)!
    const ins = l.in.map((a, i) => {
      const right = -(i + 0.5) * LANE_WIDTH // inbound traffic is on the left when looking outwards
      const far = a.pocket ? near + a.pocket : l.length
      return b.lane(`${l.id}.in${i}`, [point(l, far, right), point(l, near, right)], l.speed).id
    })
    const outs = Array.from({ length: l.out }, (_, i) => {
      const right = (i + 0.5) * LANE_WIDTH
      return b.lane(`${l.id}.out${i}`, [point(l, near, right), point(l, l.length, right)], l.speed).id
    })
    b.beside(...ins)
    b.beside(...outs)
    if (ins.length) b.graph.entries[l.id] = ins.filter((_, i) => !l.in[i].pocket)
    if (outs.length) b.graph.exits[l.id] = outs
  }
  const moves = new Map<string, string[]>()
  for (const l of spec.legs) {
    for (const to of new Set(l.in.flatMap((a) => a.to))) {
      const dest = byId.get(to)
      if (!dest?.out) throw new Error(`No way out for ${l.id}>${to}`)
      const using = l.in.flatMap((a, i) => (a.to.includes(to) ? [i] : []))
      const turn = wrap(rad(dest.angle - l.angle - 180))
      using.forEach((lane, k) => {
        // Left turns fill the exit from the median, everything else from the kerb.
        const exit = turn > rad(35) ? Math.min(k, dest.out - 1) : Math.max(0, dest.out - using.length + k)
        const c = b.connect(`${l.id}.in${lane}`, `${to}.out${exit}`, spec.control(l.id, to))
        moves.set(`${l.id}>${to}`, [...(moves.get(`${l.id}>${to}`) ?? []), c.id])
      })
    }
  }
  if (spec.phases) {
    const ids = (names: string[]) => names.flatMap((n) => moves.get(n) ?? [])
    b.graph.signals.push({
      id: 'main',
      offset: 0,
      phases: spec.phases.map((p) => ({ ...p, go: ids(p.go), permissive: ids(p.permissive ?? []) })),
    })
  }
  return b.graph
}

export type { Pose }
