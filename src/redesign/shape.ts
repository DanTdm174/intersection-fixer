import { LANE_WIDTH as W, cut } from '../core/build'
import { Path, type Vec } from '../core/geometry'
import type { Lane, LaneGraph } from '../core/graph'
import { levels } from '../core/network'
import { surveyed, toBuilding, type Land } from './layout'

/** Pieces of road surgery shared by the redesigns. All of them change the graph they are given. */

export const laneOf = (g: LaneGraph, id: string) => g.lanes.find((l) => l.id === id)!
export const feet = (m: number, step = 10) => Math.round((m * 3.28084) / step) * step

/** Point a distance to the right of a path. */
export const beside = (path: Path, s: number, right: number): Vec => {
  const p = path.at(s)
  return { x: p.x + Math.sin(p.h) * right, y: p.y - Math.cos(p.h) * right }
}

const heights = (l: Lane) => {
  const path = new Path(l.pts)
  const z = levels(l, path)
  return { path, z: path.cum.map((s) => z(Math.min(s, path.length - 0.01))) }
}

/** The stretch of a lane between two distances, as points and levels. */
export function stretch(l: Lane, from: number, to: number): Pick<Lane, 'pts' | 'levels' | 'level'> {
  const c = cut(l.pts, heights(l).z, from, to)
  return { pts: c.pts, levels: c.z, level: [c.z[0], c.z[c.z.length - 1]] }
}

/** Moves part of a lane to the right by an amount that varies along it. */
export function shift(l: Lane, by: (s: number) => number) {
  const { path } = heights(l)
  const z = levels(l, path)
  const n = Math.ceil(path.length / 4)
  const at = Array.from({ length: n + 1 }, (_, i) => (path.length * i) / n)
  const moved = at.map((s) => beside(path, s, by(s)))
  l.levels = at.map((s) => z(Math.min(s, path.length - 0.01)))
  l.pts = moved
}

/**
 * Cuts lanes that run side by side, leaving a gap bridged by a connector, so other paths can cross there.
 * The upstream part keeps the id. Returns the ids of the downstream parts, in the same order.
 */
export function split(g: LaneGraph, ids: string[], gap: (l: Lane, path: Path) => [number, number]): string[] {
  const name = (id: string) => `${id}~`
  for (const id of ids) {
    const l = laneOf(g, id)
    const path = new Path(l.pts)
    const [a, b] = gap(l, path)
    const far: Lane = { ...l, id: name(id), ...stretch(l, b, path.length) }
    for (const side of ['left', 'right'] as const) if (far[side] && ids.includes(far[side])) far[side] = name(far[side])
    const mid = stretch(l, a, b)
    Object.assign(l, stretch(l, 0, a))
    g.lanes.push(far)
    // Signals name connectors by id, so ids stay as they were.
    for (const c of g.connectors) if (c.from === id) c.from = far.id
    for (const list of Object.values(g.exits)) if (list.includes(id)) list.splice(list.indexOf(id), 1, far.id)
    g.connectors.push({ id: `${id}>${far.id}`, from: id, to: far.id, pts: mid.pts, level: mid.level[0], speed: l.speed, control: { kind: 'free' } })
  }
  return ids.map(name)
}

/** Lanes nobody can leave any more, such as the pocket of a banned turn. Full-length lanes stay. */
export function dropDead(g: LaneGraph, ids: string[]) {
  const fed = new Set([...g.connectors.map((c) => c.to), ...Object.values(g.entries).flat()])
  for (const id of ids) {
    if (fed.has(id) || g.connectors.some((c) => c.from === id)) continue
    const l = laneOf(g, id)
    for (const q of g.lanes) {
      if (q.left === id) q.left = l.left
      if (q.right === id) q.right = l.right
    }
    g.lanes = g.lanes.filter((q) => q !== l)
  }
}

/** Whether new pavement runs into a mapped building. Pavement that was there before does not count. */
export function hitsBuilding(g: LaneGraph, before: LaneGraph, land?: Land): boolean {
  if (!land?.buildings.length) return false
  const old = before.lanes.map((l) => new Path(l.pts)).concat(before.connectors.map((c) => new Path(c.pts)))
  const known = new Set([...before.lanes, ...before.connectors].map((l) => JSON.stringify(l.pts)))
  for (const item of [...g.lanes, ...g.connectors]) {
    if (known.has(JSON.stringify(item.pts))) continue
    const path = new Path(item.pts)
    for (let s = 0; s <= path.length; s += 3) {
      const p = path.at(s)
      if (toBuilding(p, land) < W / 2 + 0.5 && !old.some((q) => q.project(p).d < W / 2)) return true
    }
  }
  return false
}

export const landNote = (at: Vec, r: number, land?: Land) =>
  surveyed(at, r, land) ? 'Clear of mapped buildings. Property lines are not in the map data.'
    : land?.buildings.length ? 'Clear of the buildings that were checked, but the work reaches beyond the area that was downloaded.'
      : 'Building outlines are not available here, so the space was not checked.'
