import { expect, test } from 'vitest'
import { place } from './real'

// Moving overlapping lanes apart must not leave a kink that drivers brake for.
test('Grinnell: nobody has to slow down where the freeway splits or joins', () => {
  const { net, model, laneRoad } = place('grinnell', 41.6965, -92.73)
  const cls = (lane: string) => model.roads.get(laneRoad.get(lane)!)!.cls
  const joins = [...net.conns.values()].filter((c) => cls(c.from.id) === 'motorway' || cls(c.to.id) === 'motorway')
  expect(joins.length).toBeGreaterThan(4)
  expect(joins.filter((c) => c.speed < 15).map((c) => c.id)).toEqual([])
})
