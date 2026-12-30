import { expect, test } from 'vitest'
import { buildNetwork } from '../src/core/network'
import { redesigns } from '../src/redesign'
import { FEATURES, WEIGHTS } from '../src/sim/brain'
import trained from '../src/sim/brain.json'
import { runOnce, sound } from '../src/sim/batch'
import { makeArrivals } from '../src/sim/demand'
import { Sim } from '../src/sim/sim'
import { sites } from '../src/sites'

const site = sites.find((s) => s.id === 'four-leg')!
const { graph } = redesigns({ graph: site.graph, net: buildNetwork(site.graph), demand: site.demand }).designs.find((d) => d.id === 'ai')!
const net = buildNetwork(graph)
const lit = [...net.conns.values()].filter((c) => c.signal?.brain)

/** Every stretch of one light, per movement, while traffic runs. */
function stretches(weights?: number[]) {
  const sim = new Sim(net, makeArrivals(site.demand, 3, 900), { weights })
  const now = new Map<string, { light: string; from: number }>()
  const done: { conn: string; light: string; time: number }[] = []
  while (sim.time < 900) {
    sim.step()
    for (const c of lit) {
      const { light } = sim.light(c)!
      const was = now.get(c.id)
      if (was?.light === light) continue
      if (was) done.push({ conn: c.id, light: was.light, time: sim.time - was.from })
      now.set(c.id, { light, from: sim.time })
    }
  }
  return done.slice(lit.length * 2) // the first lights may have started before time began
}

test('the shipped model is complete', () => {
  expect(trained.weights).toHaveLength(WEIGHTS)
  expect(trained.weights.every(Number.isFinite)).toBe(true)
})

// Whatever the weights say, even nonsense, the fixed rules hold.
test.each([
  ['the shipped model', undefined],
  ['one that always wants to switch', Array.from({ length: WEIGHTS }, (_, i) => (i === 6 ? -100 : 0))],
  ['one that never wants to switch', Array.from({ length: WEIGHTS }, (_, i) => (i === 6 ? 100 : 0))],
  ['one that serves the emptiest road', Array.from({ length: WEIGHTS }, (_, i) => (i > 0 && i < FEATURES ? -3 : 0))],
])('%s keeps to the shortest green, full yellow and longest wait', (_, weights) => {
  const all = stretches(weights)
  const yellow = Math.min(...graph.signals.flatMap((s) => s.phases.map((p) => p.yellow)))
  const times = (light: string) => all.filter((s) => s.light === light).map((s) => s.time)
  expect(times('yellow').length).toBeGreaterThan(4)
  expect(Math.min(...times('green'))).toBeGreaterThan(6.8)
  expect(Math.min(...times('yellow'))).toBeGreaterThan(yellow - 0.2)
  expect(Math.max(...times('red'))).toBeLessThan(420)
})

test('it does better than the retimed signal here', () => {
  const timing = redesigns({ graph: site.graph, net: buildNetwork(site.graph), demand: site.demand }).designs.find((d) => d.id === 'timing')!
  const runs = (n: typeof net) => [1, 2, 3, 4].map((s) => runOnce(n, site.demand, s))
  const [ai, fixed] = [runs(net), runs(buildNetwork(timing.graph))]
  expect(sound(ai)).toBe(true)
  const mean = (r: typeof ai) => r.reduce((t, q) => t + q.delay, 0)
  expect(mean(ai)).toBeLessThan(mean(fixed))
})
