import type { LaneGraph, Signal } from '../core/graph'
import { buildNetwork } from '../core/network'
import type { DemandSpec } from '../sim/demand'
import { assignFlows } from './layout'

const SATURATION = 1750 // vehicles per hour of green per lane
const MIN_GREEN = 7
/** Shorter cycles leave people on foot no time to cross, though none are simulated. s */
const MIN_CYCLE = 60
const MAX_CYCLE = 140

/** Mean delay by the Highway Capacity Manual formula: uniform arrivals plus random and overflow delay. */
function laneDelay(flow: number, capacity: number, share: number, cycle: number): number {
  const x = flow / Math.max(capacity, 1)
  const uniform = (0.5 * cycle * (1 - share) ** 2) / (1 - Math.min(1, x) * share)
  return uniform + 225 * (x - 1 + Math.sqrt((x - 1) ** 2 + (16 * x) / Math.max(capacity, 1)))
}

/**
 * Sets the greens of every signal for the given demand by formula, never by trying the simulator,
 * so the design is not tuned on the runs that later judge it. Phase order stays as it is.
 */
export const retime = (g: LaneGraph, demand: DemandSpec): LaneGraph => {
  const time = timer(g, demand)
  return { ...g, signals: g.signals.map((s) => time(s).signal) }
}

/** Finds the best greens for any phase plan on this road layout, with the total delay to expect. */
export function timer(g: LaneGraph, demand: DemandSpec): (sig: Signal) => { signal: Signal; delay: number } {
  const net = buildNetwork(g)
  const { flow } = assignFlows(net, demand)
  return (sig) => {
    const conns = [...net.conns.values()].filter((c) => c.signal?.id === sig.id)
    const lanes = [...new Set(conns.map((c) => c.from))].map((l) => {
      const out = l.out.filter((c) => c.signal?.id === sig.id).map((c) => ({ c, q: flow.get(c.id) ?? 0 }))
      const total = out.reduce((t, o) => t + o.q, 0)
      // How well each phase serves this lane, given who it must yield to.
      const rate = sig.phases.map((p) =>
        out.reduce((t, { c, q }) => {
          const w = total ? q / total : 0
          if (p.go.includes(c.id)) return t + w
          if (!p.permissive?.includes(c.id)) return t
          const against = c.crossings.filter((x) => p.go.includes(x.other.id)).reduce((s, x) => s + (flow.get(x.other.id) ?? 0), 0)
          return t + w * Math.max(0.12, Math.exp(-against / 550))
        }, 0))
      return { total, rate }
    }).filter((l) => l.total > 0)
    const lost = sig.phases.reduce((t, p) => t + p.yellow + p.allRed, 0)
    const score = (green: number[]) => {
      const cycle = green.reduce((a, b) => a + b, 0) + lost
      return lanes.reduce((t, l) => {
        const share = Math.min(0.95, l.rate.reduce((s, r, i) => s + r * (green[i] + 1), 0) / cycle)
        return t + l.total * laneDelay(l.total, share * SATURATION, share, cycle)
      }, 0)
    }
    let green = sig.phases.map(() => Math.max(12, Math.ceil((MIN_CYCLE - lost) / sig.phases.length)))
    let best = score(green)
    for (const step of [8, 4, 2, 1]) {
      for (let again = true, n = 0; again && n < 60; n++) {
        again = false
        const tries = green.flatMap((_, i) => [step, -step].map((d) => green.map((v, k) => (k === i ? v + d : v))))
        // Trading time between two phases keeps the cycle and can help where neither change does alone.
        for (let i = 0; i < green.length; i++) for (let k = 0; k < green.length; k++) if (i !== k) tries.push(green.map((v, q) => (q === i ? v + step : q === k ? v - step : v)))
        for (const t of tries) {
          const cycle = t.reduce((a, b) => a + b, 0) + lost
          if (t.some((v) => v < MIN_GREEN) || cycle > MAX_CYCLE || cycle < MIN_CYCLE) continue
          const s = score(t)
          if (s < best - 1e-6) [best, green, again] = [s, t, true]
        }
      }
    }
    return { signal: { ...sig, phases: sig.phases.map((p, i) => ({ ...p, green: green[i] })) }, delay: best }
  }
}
