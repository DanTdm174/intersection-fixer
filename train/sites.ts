import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import type { LaneGraph } from '../src/core/graph'
import { buildNetwork } from '../src/core/network'
import { importSite } from '../src/osm/assemble'
import { projection, type OsmData } from '../src/osm/roads'
import { suggestBoundary } from '../src/osm/site'
import { retiming } from '../src/redesign/changes'
import type { DemandSpec } from '../src/sim/demand'

export interface Place { id: string; fixed: LaneGraph; today: LaneGraph; demand: DemandSpec; signals: number }

/** Real junctions with a signal that has a choice to make, set up as the app would. */
export function* places(sets: string[]): Generator<Place> {
  for (const set of sets) {
    for (const p of JSON.parse(readFileSync(`tests/fifty/${set}/sites.json`, 'utf8')) as { id: string; lat: number; lon: number }[]) {
      const data: OsmData = JSON.parse(gunzipSync(readFileSync(`tests/fifty/${set}/${p.id}.json.gz`)).toString())
      const { graph, demand } = importSite(data, suggestBoundary(data, projection(data.center).project(p.lat, p.lon))!)
      const signals = graph.signals.filter((s) => s.phases.length > 1).length
      if (!signals) continue
      const r = retiming({ graph, demand, net: buildNetwork(graph) })
      if ('graph' in r) yield { id: `${set}/${p.id}`, today: graph, fixed: r.graph, demand, signals }
    }
  }
}

export const think = (g: LaneGraph, brain: 'learned' | 'rule'): LaneGraph => ({ ...g, signals: g.signals.map((s) => (s.phases.length > 1 ? { ...s, brain } : s)) })
