import { projection, type OsmData } from '../osm/roads'
import { retiming, turnBan, turnLanes, type Result } from './changes'
import type { Context, Land } from './layout'
import type { LaneGraph } from '../core/graph'
import { roundabout } from './roundabout'

export interface Design { id: string; name: string; graph: LaneGraph; notes: string[] }
export interface Refusal { id: string; name: string; why: string }

const ALL: { id: string; name: string; make: (c: Context) => Result }[] = [
  { id: 'timing', name: 'Retime the signal', make: retiming },
  { id: 'lanes', name: 'Add left-turn lanes', make: turnLanes },
  { id: 'ban', name: 'Ban some left turns', make: turnBan },
  { id: 'round1', name: 'One-lane roundabout', make: (c) => roundabout(c, 1) },
  { id: 'round2', name: 'Two-lane roundabout', make: (c) => roundabout(c, 2) },
]

/** Tries every redesign on a site. Those that cannot be built come back with the reason. */
export function redesigns(c: Context): { designs: Design[]; refused: Refusal[] } {
  const designs: Design[] = []
  const refused: Refusal[] = []
  for (const { id, name, make } of ALL) {
    const r = make(c)
    if ('no' in r) refused.push({ id, name, why: r.no })
    else designs.push({ id, name, graph: r.graph, notes: r.notes })
  }
  return { designs, refused }
}

export function landOf(data: OsmData): Land | undefined {
  if (!data.buildings) return undefined
  const { project } = projection(data.center)
  return {
    at: project(...data.buildings.at),
    r: data.buildings.r,
    buildings: data.elements.filter((e) => e.tags?.building && (e.geometry?.length ?? 0) > 2).map((e) => e.geometry!.map((p) => project(p.lat, p.lon))),
  }
}
