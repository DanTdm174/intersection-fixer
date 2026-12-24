import { useEffect, useMemo, useRef } from 'react'
import type { Network } from '../core/network'
import { DT } from '../sim/driving'
import type { Metrics, Sim } from '../sim/sim'
import { draw, fitView, makeScene, snapshot, type Body, type View } from './draw'

interface Props {
  net: Network
  sim: Sim
  playing: boolean
  speed: number
  conflicts: boolean
  until: number
  onMetrics: (m: Metrics) => void
  /** The view refits when this changes, and holds still through edits. */
  viewKey: string
  highlight?: string[]
}

/** Advances the simulation in fixed steps and draws it, blending between steps for smooth motion. */
export function SimCanvas({ net, sim, playing, speed, conflicts, until, onMetrics, viewKey, highlight }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const view = useRef<View | null>(null)
  const live = useRef({ playing, speed, conflicts, onMetrics, highlight })
  live.current = { playing, speed, conflicts, onMetrics, highlight }
  const scene = useMemo(() => makeScene(net), [net])

  useEffect(() => { view.current = null }, [viewKey])

  useEffect(() => {
    const el = canvas.current!
    const ctx = el.getContext('2d')!
    let before = new Map<number, Body>()
    let after = snapshot(sim)
    let owed = 0
    let last = performance.now()
    let told = -1
    let frame = 0
    const tick = (now: number) => {
      const { playing, speed, conflicts, onMetrics, highlight } = live.current
      if (playing && sim.time < until) owed += Math.min(0.1, (now - last) / 1000) * speed
      last = now
      while (owed >= DT) {
        if (owed < 2 * DT) before = snapshot(sim)
        sim.step()
        if (owed < 2 * DT) after = snapshot(sim)
        owed -= DT
      }
      if (told < 0 || (sim.time !== told && Math.floor(sim.time * 2) !== Math.floor(told * 2))) {
        told = sim.time
        onMetrics(sim.metrics())
      }
      const dpr = window.devicePixelRatio || 1
      const { clientWidth: w, clientHeight: h } = el
      if (w && h) {
        if (el.width !== Math.round(w * dpr) || el.height !== Math.round(h * dpr)) {
          el.width = Math.round(w * dpr)
          el.height = Math.round(h * dpr)
        }
        view.current ??= fitView(net, w, h)
        draw(ctx, scene, sim, view.current, w, h, dpr, { conflicts, highlight, blend: owed / DT, before, after })
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [sim, net, scene, until])

  const zoom = (f: number, px?: number, py?: number) => {
    const v = view.current
    const el = canvas.current
    if (!v || !el) return
    const scale = Math.max(0.3, Math.min(30, v.scale * f))
    const dx = (px ?? el.clientWidth / 2) - el.clientWidth / 2
    const dy = (py ?? el.clientHeight / 2) - el.clientHeight / 2
    view.current = { scale, x: v.x + dx / v.scale - dx / scale, y: v.y - dy / v.scale + dy / scale }
  }

  useEffect(() => {
    const el = canvas.current!
    const wheel = (e: WheelEvent) => {
      e.preventDefault()
      zoom(Math.exp(-e.deltaY * 0.0015), e.offsetX, e.offsetY)
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [])

  const button = 'grid h-10 min-w-10 place-items-center px-2 text-ink hover:bg-black/5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sign'
  return (
    <div className="relative h-full w-full overflow-hidden">
      <canvas
        ref={canvas}
        role="img"
        aria-label="Plan view of the simulated traffic. Drag to move, scroll to zoom."
        className="absolute inset-0 h-full w-full cursor-grab touch-none active:cursor-grabbing"
        onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
        onPointerMove={(e) => {
          const v = view.current
          if (v && e.buttons & 1) view.current = { ...v, x: v.x - e.movementX / v.scale, y: v.y + e.movementY / v.scale }
        }}
      />
      <div className="absolute right-3 bottom-3 flex divide-x divide-black/10 overflow-hidden rounded-md bg-white shadow-sm">
        <button className={button} aria-label="Zoom out" onClick={() => zoom(1 / 1.4)}>−</button>
        <button className={button} aria-label="Zoom in" onClick={() => zoom(1.4)}>+</button>
        <button className={button} onClick={() => (view.current = null)}>Fit</button>
      </div>
    </div>
  )
}
