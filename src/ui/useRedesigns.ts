import { useCallback, useEffect, useRef, useState } from 'react'
import type { Design, Refusal } from '../redesign'
import type { Context } from '../redesign/layout'
import RedesignWorker from '../redesign/redesign.worker?worker&inline'
import { answer, type Answer, type Task } from '../redesign/worker'
import { RUNS, type RunResult } from '../sim/batch'

export const BEFORE = 'before'
const CHUNK = 4 // runs per task, so progress moves and work spreads evenly

export interface Study {
  status: 'idle' | 'working' | 'done' | 'failed'
  designs: Design[]
  refused: Refusal[]
  /** Runs finished so far, by design id, plus the current layout under BEFORE. */
  runs: Record<string, RunResult[]>
  total: number
  error?: string
}
const IDLE: Study = { status: 'idle', designs: [], refused: [], runs: {}, total: 0 }

/** Runs tasks on a few workers. Where workers are blocked, the page does them between frames. */
export class Pool {
  private queue: Task[] = []
  private idle: Worker[] = []
  private all: Worker[] = []
  private onPage = false
  private stopped = false
  private local = false
  private given = new Map<Worker, Task>()
  constructor(private hear: (a: Answer) => void) {
    try {
      const n = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1))
      for (let i = 0; i < n; i++) this.hire()
    } catch {
      this.onPage = true
    }
  }
  private hire() {
    const w = new RedesignWorker()
    let heard = false
    this.all.push(w)
    this.idle.push(w)
    w.onmessage = (e: MessageEvent<Answer>) => {
      heard = true
      if (e.data.kind === 'done') {
        this.idle.push(w)
        this.next()
      }
      this.hear(e.data)
    }
    w.onerror = () => {
      // Blocked before it said anything: the page takes over its task and the rest.
      this.idle = this.idle.filter((q) => q !== w)
      this.onPage = true
      const mine = this.given.get(w)
      if (mine && !heard) this.queue.unshift(mine)
      this.next()
    }
  }
  add(...t: Task[]) {
    this.queue.push(...t)
    this.next()
  }
  private next() {
    if (this.stopped) return
    if (this.onPage) return void this.workHere()
    while (this.idle.length && this.queue.length) {
      const w = this.idle.pop()!
      const t = this.queue.shift()!
      this.given.set(w, t)
      w.postMessage(t)
    }
  }
  private async workHere() {
    if (this.local) return
    this.local = true
    while (this.queue.length && !this.stopped) {
      try {
        for (const a of answer(this.queue.shift()!)) {
          this.hear(a)
          await new Promise((r) => setTimeout(r, 15))
          if (this.stopped) return
        }
      } catch (e) {
        this.hear({ kind: 'failed', message: (e as Error).message })
      }
    }
    this.local = false
  }
  stop() {
    this.stopped = true
    for (const w of this.all) w.terminate()
  }
}

/** Finds redesigns for a site and compares each with the current layout. Any change of input clears it. */
export function useRedesigns(ctx: Omit<Context, 'net'> | undefined) {
  const [study, setStudy] = useState<Study>(IDLE)
  const pool = useRef<Pool>(undefined)
  const stop = useCallback(() => {
    pool.current?.stop()
    pool.current = undefined
    setStudy(IDLE)
  }, [])
  useEffect(() => stop, [ctx, stop])

  const start = () => {
    if (!ctx) return
    pool.current?.stop()
    setStudy({ ...IDLE, status: 'working' })
    const mine: Pool = new Pool((a) => {
      if (pool.current !== mine) return
      if (a.kind === 'failed') {
        mine.stop()
        setStudy((s) => ({ ...s, status: 'failed', error: a.message }))
      } else if (a.kind === 'designs') {
        const plans = [{ id: BEFORE, graph: ctx.graph }, ...a.designs]
        setStudy((s) => ({ ...s, designs: a.designs, refused: a.refused, total: plans.length * RUNS }))
        // A few runs of everything first, then the rest, so early numbers cover every design.
        for (let from = 0; from < RUNS; from += CHUNK) {
          const seeds = Array.from({ length: Math.min(CHUNK, RUNS - from) }, (_, i) => from + i + 1)
          mine.add(...plans.map((p): Task => ({ kind: 'run', key: p.id, graph: p.graph, demand: ctx.demand, seeds })))
        }
      } else if (a.kind === 'run') {
        setStudy((s) => {
          const runs = { ...s.runs, [a.key]: [...(s.runs[a.key] ?? []), a.run] }
          const n = Object.values(runs).reduce((t, r) => t + r.length, 0)
          if (n >= s.total) setTimeout(() => mine.stop())
          return { ...s, runs, status: n >= s.total ? 'done' : s.status }
        })
      }
    })
    pool.current = mine
    mine.add({ kind: 'design', graph: ctx.graph, demand: ctx.demand, land: ctx.land })
  }
  return { study, start, stop }
}
