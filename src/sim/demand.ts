import { normal, stream } from './rng'

/** Vehicles per hour entering on each leg, and how each leg's traffic splits by destination. */
export interface DemandSpec {
  volumes: Record<string, number>
  turns: Record<string, Record<string, number>>
}

export interface Driver {
  /** Multiplier on the speed limit. */
  speedFactor: number
  headway: number // s, IDM T
  accel: number // m/s2, IDM a
  brake: number // m/s2, IDM b
  gap: number // m, IDM s0
}

export interface Arrival {
  id: number
  time: number
  origin: string
  dest: string
  length: number
  driver: Driver
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

/**
 * The whole arrival schedule, fixed before the simulation starts. It is keyed by leg and never by
 * lane or layout, so every design of a site gets exactly the same vehicles and drivers.
 */
export function makeArrivals(spec: DemandSpec, seed: number, duration: number, scale = 1): Arrival[] {
  const all: Arrival[] = []
  for (const origin of Object.keys(spec.volumes).sort()) {
    const rate = (spec.volumes[origin] * scale) / 3600
    const turns = Object.entries(spec.turns[origin] ?? {}).filter(([, w]) => w > 0).sort(([a], [b]) => (a < b ? -1 : 1))
    const total = turns.reduce((t, [, w]) => t + w, 0)
    if (!(rate > 0) || !total) continue
    const r = stream(seed, origin)
    for (let time = -Math.log(1 - r()) / rate; time < duration; time += -Math.log(1 - r()) / rate) {
      let pick = r() * total
      const dest = (turns.find(([, w]) => (pick -= w) < 0) ?? turns[turns.length - 1])[0]
      all.push({
        id: 0, time, origin, dest,
        length: 4.2 + r() * 1,
        driver: {
          speedFactor: clamp(1 + 0.08 * normal(r), 0.8, 1.2),
          headway: clamp(1.3 + 0.2 * normal(r), 0.9, 1.9),
          accel: clamp(1.7 + 0.2 * normal(r), 1.2, 2.3),
          brake: 2,
          gap: 2,
        },
      })
    }
  }
  all.sort((a, b) => a.time - b.time || (a.origin < b.origin ? -1 : 1))
  all.forEach((a, i) => (a.id = i))
  return all
}
