import type { Light, Phase, Signal } from '../core/graph'
import type { ConnSeg, LaneSeg, Network } from '../core/network'
import trained from './brain.json'

/** What road sensors tell about one lane at a stop line. Never where a car is going, which no sensor knows. */
export interface Sensed {
  stopped: number
  moving: number
  near: boolean
  /** How long the car at the line has been kept waiting there. s */
  stood: number
}
export interface Senses { lane: (l: LaneSeg) => Sensed; full: (l: LaneSeg) => number }

export const FEATURES = 11
export const HIDDEN = 8
export const WEIGHTS = FEATURES + HIDDEN * (FEATURES + 1)

/** A plain rule on the same sensors: serve the longest queue, but do not switch for a small difference. Training starts here. */
export const RULE: number[] = [0, 1, 0.5, 0.5, 0.5, -0.5, 0.35, -0.1, 0.3, 0, 0, ...Array(WEIGHTS - FEATURES).fill(0)]
const LEARNED: number[] = trained.weights

/** The policy: one score per phase from that phase's own numbers, so it fits any signal. Highest goes next. */
export function score(w: number[], f: number[]): number {
  let sum = 0
  for (let i = 0; i < FEATURES; i++) sum += w[i] * f[i]
  for (let h = 0, k = FEATURES; h < HIDDEN; h++) {
    let x = 0
    const out = w[k++]
    for (let i = 0; i < FEATURES; i++) x += w[k++] * f[i]
    if (out) sum += out * Math.tanh(x)
  }
  return sum
}

// Limits the policy cannot override.
const MIN_GREEN = 7 // s
const MAX_GREEN = 70 // s, while someone else waits
const MAX_WAIT = 110 // s before a waiting phase must go next
const TOO_LONG = 120 // s at the line, after which a car is seen off before anything else
const HOLD = 40 // s of green at most to see it off
const THINK = 1 // s between decisions

interface Plan { phase: Phase; lanes: { lane: LaneSeg; share: number }[]; beyond: LaneSeg[] }

/** Runs one signal by choosing the next phase as it goes. Yellow and all-red always follow the phase's own times. */
export class LiveSignal {
  private plans: Plan[]
  private now = 0
  private next?: number
  private since = 0
  private asked = 0
  private called: (number | undefined)[]

  constructor(readonly signal: Signal, net: Network, private weights = signal.brain === 'rule' ? RULE : LEARNED) {
    const conns = [...net.conns.values()].filter((c) => c.signal?.id === signal.id)
    this.called = signal.phases.map(() => undefined)
    this.plans = signal.phases.map((phase) => {
      const share = (c: ConnSeg) => (phase.go.includes(c.id) ? 1 : phase.permissive?.includes(c.id) ? 0.4 : 0)
      const lanes = [...new Set(conns.filter(share).map((c) => c.from))].map((lane) => {
        const out = conns.filter((c) => c.from === lane)
        return { lane, share: out.reduce((t, c) => t + share(c), 0) / out.length }
      })
      return { phase, lanes, beyond: [...new Set(conns.filter((c) => phase.go.includes(c.id)).map((c) => c.to))] }
    })
  }

  light(conn: string, time: number): { light: Light; left: number } {
    const p = this.plans[this.now].phase
    const light: Light | undefined = p.go.includes(conn) ? 'green' : p.permissive?.includes(conn) ? 'permissive' : undefined
    if (this.next === undefined) return { light: light ?? 'red', left: Infinity }
    const gone = time - this.since
    const total = p.yellow + p.allRed
    // Stays green through the change when the next phase also serves it.
    if (light === 'green' && this.plans[this.next].phase.go.includes(conn)) return { light, left: total - gone }
    if (light && gone < p.yellow) return { light: 'yellow', left: p.yellow - gone }
    return { light: 'red', left: total - gone }
  }

  update(time: number, senses: Senses) {
    const { phase } = this.plans[this.now]
    if (this.next !== undefined) {
      if (time - this.since < phase.yellow + phase.allRed - 1e-6) return
      this.now = this.next
      this.next = undefined
      this.since = time
      this.called[this.now] = undefined
    }
    if (time < this.asked - 1e-6) return
    this.asked = time + THINK
    const cars = this.plans.map((p) => p.lanes.map(({ lane, share }) => ({ ...senses.lane(lane), share })))
    cars.forEach((lanes, i) => {
      if (i === this.now || !lanes.some((l) => l.stopped + l.moving > 0)) this.called[i] = undefined
      else this.called[i] ??= time
    })
    const green = time - this.since
    if (green < MIN_GREEN || this.called.every((c) => c === undefined)) return
    // A short green can end before the junction is clear enough for the first car, so being given one is not being served.
    const stood = cars.map((lanes) => Math.max(0, ...lanes.map((l) => l.stood)))
    if (stood[this.now] > TOO_LONG && green < HOLD) return
    const waits = this.called.map((c, i) => (c === undefined ? 0 : Math.max(time - c, stood[i] > TOO_LONG ? stood[i] : 0)))
    const longest = waits.indexOf(Math.max(...waits))
    if (waits[longest] > MAX_WAIT) return this.go(longest, time)
    const all = cars.map((lanes) => lanes.reduce((t, l) => t + l.stopped * l.share, 0))
    const total = all.reduce((a, b) => a + b, 0)
    let best = -1
    let top = -Infinity
    this.plans.forEach((p, i) => {
      const mine = i === this.now
      if (mine ? green >= MAX_GREEN : this.called[i] === undefined) return
      const lanes = cars[i]
      const f = [
        1,
        all[i] / 10,
        lanes.reduce((t, l) => t + l.moving * l.share, 0) / 10,
        Math.max(0, ...lanes.map((l) => l.stopped * l.share)) / 10,
        waits[i] / 60,
        p.beyond.reduce((t, e) => t + senses.full(e), 0) / Math.max(1, p.beyond.length),
        mine ? 1 : 0,
        mine ? green / 30 : 0,
        mine ? lanes.filter((l) => l.near).length / Math.max(1, lanes.length) : 0,
        (total - all[i]) / 20,
        mine ? (phase.yellow + phase.allRed) / 6 : 0,
      ]
      const s = score(this.weights, f)
      if (s > top) [top, best] = [s, i]
    })
    if (best >= 0 && best !== this.now) this.go(best, time)
  }

  private go(phase: number, time: number) {
    this.next = phase
    this.since = time
  }
}
