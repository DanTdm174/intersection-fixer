import { useEffect, useState } from 'react'
import type { LaneGraph } from '../core/graph'
import type { DemandSpec } from '../sim/demand'
import { LEVELS } from '../sim/carry'
import { Pool } from './useRedesigns'

export type Carry = { status: 'off' | 'checking' } | { status: 'done'; percent: number; jams: boolean }

/** Finds how much of the assumed traffic the current layout can carry. Undefined inputs mean there is nothing to check. */
export function useCarry(graph: LaneGraph | undefined, demand: DemandSpec | undefined): Carry {
  const [carry, setCarry] = useState<Carry>({ status: 'off' })
  useEffect(() => {
    if (!graph || !demand) return setCarry({ status: 'off' })
    setCarry({ status: 'checking' })
    const lowest = LEVELS[LEVELS.length - 1]
    const heard = new Map<number, boolean>()
    const finish = (percent: number, jams: boolean) => {
      pool.stop()
      setCarry({ status: 'done', percent, jams })
    }
    const pool: Pool = new Pool((a) => {
      if (a.kind === 'failed') return finish(100, false)
      if (a.kind !== 'carry') return
      heard.set(a.percent, a.ok)
      // The highest level that works, once every level above it is known not to.
      for (const p of LEVELS) {
        if (!heard.has(p)) return
        if (heard.get(p)) return finish(p, false)
      }
      finish(lowest, true)
    })
    pool.add(...LEVELS.map((percent) => ({ kind: 'carry' as const, graph, demand, percent })))
    return () => pool.stop()
  }, [graph, demand])
  return carry
}
