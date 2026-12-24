import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { lightAt } from '../src/core/graph'
import { importSite, type BuiltSite } from '../src/osm/assemble'
import { projection, type OsmData } from '../src/osm/roads'
import { suggestBoundary } from '../src/osm/site'
import type { SiteModel } from '../src/osm/site'
import { makeArrivals } from '../src/sim/demand'
import { Sim } from '../src/sim/sim'
import { overlaps } from './helpers'

export const extract = (file: string): OsmData => JSON.parse(readFileSync(`src/samples/${file}.json`, 'utf8'))

export function place(file: string, lat: number, lon: number, edit?: (m: SiteModel) => SiteModel): BuiltSite {
  const data = extract(file)
  return importSite(data, suggestBoundary(data, projection(data.center).project(lat, lon))!, edit)
}

/** Drives traffic through a real place at the assumed volume and checks the basic promises. */
export function drives(name: string, file: string, lat: number, lon: number) {
  test(`${name}: nobody overlaps, runs a red light or gets stuck`, () => {
    const { net, demand } = place(file, lat, lon)
    const sim = new Sim(net, makeArrivals(demand, 1, 420))
    const reds: string[] = []
    sim.onCross = (v, conn) => {
      if (conn.signal && lightAt(conn.signal, conn.id, sim.time).light === 'red') reds.push(`#${v.id} ${conn.id} at ${sim.time.toFixed(1)}`)
    }
    const hits: string[] = []
    while (sim.time < 420) {
      sim.step()
      if (Math.round(sim.time * 10) % 3 === 0) hits.push(...overlaps(sim))
    }
    expect(hits).toEqual([])
    expect(reds).toEqual([])
    expect(sim.faults).toEqual([])
    // Once arrivals stop, traffic must clear; a locked junction never would.
    while (sim.vehicles.length && sim.time < 2400) sim.step()
    expect(sim.vehicles.length).toBe(0)
  }, 60_000)
}
