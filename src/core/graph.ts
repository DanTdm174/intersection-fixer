import type { Vec } from './geometry'

/**
 * The generic lane graph. Lanes are directed; connectors join the end of one lane to the start of
 * another. Legs exist only as names for where traffic enters and leaves.
 */
export interface Lane {
  id: string
  pts: Vec[]
  /** Bridge level at the start and end. Ramps go from one level to another. */
  level: [number, number]
  /** Level at each point, for roads that cross a bridge part-way along. Overrides `level`. */
  levels?: number[]
  speed: number // m/s
  /** Speed drivers would keep if the junction were not there. Delay is measured against it. */
  desired?: number
  width: number
  /** Neighbour in the same direction that a driver may change into. */
  left?: string
  right?: string
}

export type ControlRule =
  | { kind: 'free' }
  | { kind: 'yield' }
  | { kind: 'stop' }
  | { kind: 'signal'; signal: string }

export interface Connector {
  id: string
  from: string
  to: string
  pts: Vec[]
  level: number
  /** Level at each point, for a path that passes over or under a road part-way along. Overrides `level`. */
  levels?: number[]
  speed: number
  control: ControlRule
}

export interface Phase {
  /** Connectors with a protected green. */
  go: string[]
  /** Connectors that may go but must yield to protected ones. */
  permissive?: string[]
  green: number
  yellow: number
  allRed: number
}

export interface Signal {
  id: string
  phases: Phase[]
  offset: number
  /** Picks the next phase from road sensors instead of a fixed cycle: with trained weights, or by a plain rule. */
  brain?: 'learned' | 'rule'
}

export interface LaneGraph {
  lanes: Lane[]
  connectors: Connector[]
  signals: Signal[]
  /** Leg name -> lanes where traffic appears / disappears. */
  entries: Record<string, string[]>
  exits: Record<string, string[]>
  /** Raised central islands, for drawing only. */
  islands?: { at: Vec; r: number }[]
}

export type Light = 'green' | 'permissive' | 'yellow' | 'red'

export const cycleLength = (s: Signal) =>
  s.phases.reduce((t, p) => t + p.green + p.yellow + p.allRed, 0)

/** Light shown to a connector, and the time until that light changes phase interval. */
export function lightAt(sig: Signal, connector: string, time: number): { light: Light; left: number } {
  let t = (time + sig.offset) % cycleLength(sig)
  for (let i = 0; i < sig.phases.length; i++) {
    const p = sig.phases[i]
    const total = p.green + p.yellow + p.allRed
    if (t >= total) {
      t -= total
      continue
    }
    const light: Light | undefined = p.go.includes(connector)
      ? 'green'
      : p.permissive?.includes(connector)
        ? 'permissive'
        : undefined
    if (!light) return { light: 'red', left: total - t }
    if (t < p.green) return { light, left: p.green - t }
    // Stays green through the change interval when the next phase also serves it.
    const next = sig.phases[(i + 1) % sig.phases.length]
    if (light === 'green' && sig.phases.length > 1 && next.go.includes(connector)) return { light, left: total - t }
    if (t < p.green + p.yellow) return { light: 'yellow', left: p.green + p.yellow - t }
    return { light: 'red', left: total - t }
  }
  return { light: 'red', left: 0 }
}
