import type { LaneGraph } from '../core/graph'
import { buildNetwork, type Network } from '../core/network'
import { makeArrivals, type DemandSpec } from './demand'
import { Sim } from './sim'

export const RUNS = 20
/** Traffic builds up first, then is measured. s */
export const WARMUP = 180
export const MEASURED = 900

/** One headless run. The seed alone decides the cars and drivers, so every design meets the same traffic. */
export interface RunResult { seed: number; delay: number; throughput: number; near: number }

export function runOnce(net: Network, demand: DemandSpec, seed: number): RunResult {
  const until = WARMUP + MEASURED
  const m = new Sim(net, makeArrivals(demand, seed, until), { warmup: WARMUP }).run(until)
  return { seed, delay: m.meanDelay, throughput: m.throughput, near: m.nearMisses }
}

export interface Job { key: string; graph: LaneGraph; demand: DemandSpec; seeds: number[] }
export type Reply = { key: string; run: RunResult }

export function* work(job: Job): Generator<Reply> {
  const net = buildNetwork(job.graph)
  for (const seed of job.seeds) yield { key: job.key, run: runOnce(net, job.demand, seed) }
}

export interface Summary { mean: number; low: number; high: number }
export const summary = (v: number[]): Summary => ({ mean: v.reduce((a, b) => a + b, 0) / v.length, low: Math.min(...v), high: Math.max(...v) })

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
