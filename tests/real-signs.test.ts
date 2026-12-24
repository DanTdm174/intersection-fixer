import { expect, test } from 'vitest'
import { applyEdits, noEdits } from '../src/osm/edits'
import type { Rule, SiteModel } from '../src/osm/site'
import { makeArrivals } from '../src/sim/demand'
import { Sim } from '../src/sim/sim'
import { overlaps } from './helpers'
import { place } from './real'

/** Users can turn any signal into signs, so even poor choices must not lock up. */
const signs = (rule: (i: number) => Rule) => (m: SiteModel) =>
  applyEdits(m, {
    ...noEdits,
    controls: Object.fromEntries(m.junctions.map((j) => [j.id, 'signs' as const])),
    rules: Object.fromEntries(m.junctions.flatMap((j) => j.in.map((id, i) => [id, rule(i)]))),
  })
const rules: [string, (i: number) => Rule][] = [
  ['all stop', () => 'stop'], ['all yield', () => 'yield'], ['mixed', (i) => (['free', 'yield', 'stop'] as const)[i % 3]],
]
const places: [string, number, number][] = [['chicago6', 41.91032, -87.67762], ['vannuys', 34.18665, -118.44875]]
for (const [file, lat, lon] of places) {
  test.each(rules)(`${file} with signs instead of a signal, %s: keeps moving without overlaps`, (_, rule) => {
    const { net, demand } = place(file, lat, lon, signs(rule))
    const sim = new Sim(net, makeArrivals(demand, 1, 300, 0.4))
    const hits: string[] = []
    while (sim.time < 300 || (sim.vehicles.length && sim.time < 1800)) {
      sim.step()
      if (Math.round(sim.time * 10) % 3 === 0) hits.push(...overlaps(sim))
    }
    expect(hits).toEqual([])
    expect(sim.faults).toEqual([])
    expect(sim.vehicles.length).toBe(0)
  }, 60_000)
}
