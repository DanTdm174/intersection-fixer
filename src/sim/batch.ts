import type { LaneGraph } from '../core/graph'
import { buildNetwork, type Network } from '../core/network'
import { makeArrivals, type DemandSpec } from './demand'
import { Sim } from './sim'

export const RUNS = 20
/** Traffic builds up first, then is measured. s */
export const WARMUP = 180
export const MEASURED = 900
const FROZEN = 420 // s, three of the longest signal cycles

/** One headless run. The seed alone decides the cars and drivers, so every design meets the same traffic. */
export interface RunResult {
  seed: number
  delay: number
  throughput: number
  near: number
  /** Pairs of cars that passed through each other. Anything but 0 means the layout cannot be modelled. */
  clashes: number
  /** Cars that did not move at all for longer than any signal or queue explains: the model has locked up. */
  frozen: number
}

/** Notices when a layout cannot be modelled. Look every few seconds of simulated time. */
export class Watch {
  readonly clashes = new Set<string>()
  readonly frozen = new Set<number>()
  private moved = new Map<number, [odo: number, time: number]>()
  constructor(private sim: Sim) {}
  look() {
    const { sim, moved } = this
    for (const [a, b] of sim.clashes()) this.clashes.add(`#${a.id} on ${a.seg.id} and #${b.id} on ${b.seg.id}`)
    for (const v of sim.vehicles) {
      const last = moved.get(v.id)
      if (!last || v.odo > last[0] + 0.5) moved.set(v.id, [v.odo, sim.time])
      else if (sim.time - last[1] > FROZEN) this.frozen.add(v.id)
    }
  }
}

export function runOnce(net: Network, demand: DemandSpec, seed: number): RunResult {
  const until = WARMUP + MEASURED
  const sim = new Sim(net, makeArrivals(demand, seed, until), { warmup: WARMUP })
  const watch = new Watch(sim)
  for (let t = 2; t <= until; t += 2) {
    sim.run(t)
    watch.look()
  }
  const m = sim.metrics()
  return { seed, delay: m.meanDelay, throughput: m.throughput, near: m.nearMisses, clashes: watch.clashes.size, frozen: watch.frozen.size }
}

export interface Job { key: string; graph: LaneGraph; demand: DemandSpec; seeds: number[] }
export type Reply = { key: string; run: RunResult }

export function* work(job: Job): Generator<Reply> {
  const net = buildNetwork(job.graph)
  for (const seed of job.seeds) yield { key: job.key, run: runOnce(net, job.demand, seed) }
}

export interface Summary { mean: number; low: number; high: number }
export const summary = (v: number[]): Summary => ({ mean: v.reduce((a, b) => a + b, 0) / v.length, low: Math.min(...v), high: Math.max(...v) })

/** Why the numbers cannot be trusted, if so. */
export const flaw = (runs: RunResult[]) => (runs.some((r) => r.clashes) ? 'clash' : runs.some((r) => r.frozen) ? 'frozen' : undefined)
export const sound = (runs: RunResult[]) => !flaw(runs)

export type Verdict = 'better' | 'worse' | 'same'

/**
 * Compares run by run on matching seeds. A difference counts only if it is clear of run-to-run noise
 * (95% interval, Student t) and at least a second per vehicle.
 */
export function verdict(before: RunResult[], after: RunResult[]): { verdict: Verdict; change: number; margin: number } {
  const old = new Map(before.map((r) => [r.seed, r.delay]))
  const d = after.filter((r) => old.has(r.seed)).map((r) => r.delay - old.get(r.seed)!)
  const change = d.reduce((a, b) => a + b, 0) / d.length
  const sd = Math.sqrt(d.reduce((t, x) => t + (x - change) ** 2, 0) / Math.max(1, d.length - 1))
  const margin = (2.1 * sd) / Math.sqrt(d.length)
  return { verdict: Math.abs(change) <= Math.max(margin, 1) ? 'same' : change < 0 ? 'better' : 'worse', change, margin }
}
