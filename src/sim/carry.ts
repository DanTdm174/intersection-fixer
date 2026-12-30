import type { Network } from '../core/network'
import { MEASURED, WARMUP, Watch } from './batch'
import { makeArrivals, type DemandSpec } from './demand'
import { Sim } from './sim'

/** Shares of the usual assumed traffic to try, in percent. */
export const LEVELS = [100, 85, 70, 55, 40]
const SEEDS = [901, 902, 903] // none of the 20 the comparison uses
const CLEAR = 900 // s after the last car sets out

/** Does everyone get through, with nobody stuck, soon after traffic stops coming? */
function clears(net: Network, demand: DemandSpec, percent: number, seed: number): boolean {
  const until = WARMUP + MEASURED
  const sim = new Sim(net, makeArrivals(demand, seed, until, percent / 100))
  const watch = new Watch(sim)
  for (let t = 5; t <= until + CLEAR; t += 5) {
    sim.run(t)
    watch.look()
    if (watch.frozen.size) return false
    if (t >= until && !sim.vehicles.length && !sim.metrics().queuedOutside) return true
  }
  return false
}

/**
 * How much of the assumed traffic the current layout can carry, in percent, or undefined if it jams even at the
 * lowest level. A real junction does carry its traffic, so an assumption that jams it is too high.
 */
export function carries(net: Network, demand: DemandSpec): number | undefined {
  return LEVELS.find((p) => carriesAt(net, demand, p))
}
export const carriesAt = (net: Network, demand: DemandSpec, percent: number) => SEEDS.every((s) => clears(net, demand, percent, s))

export const scaled = (d: DemandSpec, percent: number): DemandSpec => ({
  ...d, volumes: Object.fromEntries(Object.entries(d.volumes).map(([leg, v]) => [leg, (v * percent) / 100])),
})
