import { useEffect, useMemo, useRef } from 'react'
import type { Network } from '../core/network'
import { DT } from '../sim/driving'
import type { Metrics, Sim } from '../sim/sim'
import { draw, fitView, makeScene, snapshot, type Body, type View } from './draw'

export interface Pane { id: string; label?: string; net: Network; sim: Sim; highlight?: string[] }
interface Props {
  /** One layout, or two side by side. All share one clock and one view. */
  panes: Pane[]
  playing: boolean
  speed: number
  conflicts: boolean
  until: number
  onMetrics: (m: Metrics[]) => void
  /** The view refits when this changes, and holds still through edits. */
  viewKey: string
}

/** Advances the simulations in fixed steps and draws them, blending between steps for smooth motion. */
export function SimCanvas({ panes, playing, speed, conflicts, until, onMetrics, viewKey }: Props) {
  const canvases = useRef<(HTMLCanvasElement | null)[]>([])
  const view = useRef<View | null>(null)
  const live = useRef({ playing, speed, conflicts, onMetrics })
  live.current = { playing, speed, conflicts, onMetrics }
  const scenes = useMemo(() => panes.map((p) => makeScene(p.net)), [panes])

  useEffect(() => { view.current = null }, [viewKey, panes.length])

  useEffect(() => {
    const state = panes.map((p) => ({ ...p, before: new Map<number, Body>(), after: snapshot(p.sim) }))
    const clock = panes[0].sim
    let owed = 0
    let last = performance.now()
    let told = -1
    let frame = 0
    const tick = (now: number) => {
      const { playing, speed, conflicts, onMetrics } = live.current
      if (playing && clock.time < until) owed += Math.min(0.1, (now - last) / 1000) * speed
      last = now
      // Two big sites at high speed can take longer than a frame: slow down together, never apart.
      const stopAt = performance.now() + 40
      while (owed >= DT) {
        for (const p of state) {
          if (owed < 2 * DT) p.before = snapshot(p.sim)
          p.sim.step()
          if (owed < 2 * DT) p.after = snapshot(p.sim)
        }
        owed -= DT
        if (performance.now() > stopAt && owed > 2 * DT) owed = DT * 1.5
      }
      if (told < 0 || (clock.time !== told && Math.floor(clock.time * 2) !== Math.floor(told * 2))) {
        told = clock.time
        onMetrics(state.map((p) => p.sim.metrics()))
      }
      const dpr = window.devicePixelRatio || 1
      state.forEach((p, i) => {
        const el = canvases.current[i]
        if (!el?.clientWidth || !el.clientHeight) return
        const { clientWidth: w, clientHeight: h } = el
        if (el.width !== Math.round(w * dpr) || el.height !== Math.round(h * dpr)) {
          el.width = Math.round(w * dpr)
          el.height = Math.round(h * dpr)
        }
        view.current ??= fitView(panes.map((q) => q.net), w, h)
        draw(el.getContext('2d')!, scenes[i], p.sim, view.current, w, h, dpr, { conflicts, titled: !!p.label, highlight: p.highlight, blend: owed / DT, before: p.before, after: p.after })
      })
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [panes, scenes, until])

  const zoom = (f: number, px?: number, py?: number) => {
    const v = view.current
    const el = canvases.current[0]
    if (!v || !el) return
    const scale = Math.max(0.3, Math.min(30, v.scale * f))
    const dx = (px ?? el.clientWidth / 2) - el.clientWidth / 2
    const dy = (py ?? el.clientHeight / 2) - el.clientHeight / 2
    view.current = { scale, x: v.x + dx / v.scale - dx / scale, y: v.y - dy / v.scale + dy / scale }
  }

  useEffect(() => {
    const wheel = (e: WheelEvent) => {
      e.preventDefault()
      zoom(Math.exp(-e.deltaY * 0.0015), e.offsetX, e.offsetY)
    }
    const all = canvases.current.filter((c) => c !== null)
    for (const el of all) el.addEventListener('wheel', wheel, { passive: false })
    return () => { for (const el of all) el.removeEventListener('wheel', wheel) }
  }, [panes.length])

  const button = 'grid h-10 min-w-10 place-items-center px-2 text-ink hover:bg-black/5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sign'
  return (
    <div className="relative flex h-full w-full flex-col gap-0.5 overflow-hidden bg-white sm:flex-row">
      {panes.map((p, i) => (
        <div key={i} className="relative min-h-0 min-w-0 flex-1">
          <canvas
            ref={(el) => { canvases.current[i] = el }}
            role="img"
            aria-label={`${p.label ? `${p.label}: ` : ''}plan view of the simulated traffic. Drag to move, scroll to zoom.`}
            className="absolute inset-0 h-full w-full cursor-grab touch-none active:cursor-grabbing"
            onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
            onPointerMove={(e) => {
              const v = view.current
              if (v && e.buttons & 1) view.current = { ...v, x: v.x - e.movementX / v.scale, y: v.y + e.movementY / v.scale }
            }}
          />
          {p.label && <p className="pointer-events-none absolute top-0 left-0 max-w-[85%] rounded-br-md bg-sign px-3 pt-1.5 pb-1 text-sm font-semibold text-white">{p.label}</p>}
        </div>
      ))}
      <div className="absolute right-3 bottom-3 flex divide-x divide-black/10 overflow-hidden rounded-md bg-white shadow-sm">
        <button className={button} aria-label="Zoom out" onClick={() => zoom(1 / 1.4)}>−</button>
        <button className={button} aria-label="Zoom in" onClick={() => zoom(1.4)}>+</button>
        <button className={button} onClick={() => (view.current = null)}>Fit</button>
      </div>
    </div>
  )
}
