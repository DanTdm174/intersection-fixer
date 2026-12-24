import { lightAt } from '../core/graph'
import { wrap, type Vec } from '../core/geometry'
import type { ConnSeg, LaneSeg, Network } from '../core/network'
import type { Sim } from '../sim/sim'

export interface View { x: number; y: number; scale: number } // world centre, pixels per metre

export const COLORS = {
  ground: '#dfe4d8', road: '#50565b', deck: '#5d6469', edge: '#f3f2ec', yellow: '#f0bd3a',
  moving: '#f7f4ea', slow: '#f6a623', stopped: '#ee5548',
  green: '#35c46f', red: '#ee4b3f', amber: '#ffc02e', ink: '#24302b',
}

export type Body = ReturnType<Sim['body']> & { v: number }
export const snapshot = (sim: Sim) => new Map(sim.vehicles.map((v) => [v.id, { ...sim.body(v), v: v.v } as Body]))

interface Junction { hull: Vec[]; level: number }
export interface Scene { net: Network; junctions: Junction[]; levels: number[]; runs: Run[] }

interface Run { lane: LaneSeg; from: number; to: number; level: number; pts: Vec[] }

/** A lane split where it changes drawing layer. Ramps are drawn with the level they climb from. */
function runsOf(lane: LaneSeg): Run[] {
  const out: Run[] = []
  const n = Math.max(1, Math.ceil(lane.path.length / 2))
  for (let i = 0; i < n; i++) {
    const [a, b] = [i, i + 1].map((k) => (lane.path.length * k) / n)
    const level = Math.floor(lane.zAt((a + b) / 2))
    const last = out[out.length - 1]
    if (last?.level === level) last.to = b
    else out.push({ lane, from: a, to: b, level, pts: [] })
  }
  for (const r of out) r.pts = offset(lane, 0, r.from, r.to)
  return out
}
const layer = (s: ConnSeg) => Math.floor(s.zAt(0))

export function makeScene(net: Network): Scene {
  // Connectors that touch the same lane or cross each other share one patch of pavement.
  const conns = [...net.conns.values()]
  const group = new Map(conns.map((c) => [c, c]))
  const root = (c: ConnSeg): ConnSeg => (group.get(c) === c ? c : root(group.get(c)!))
  for (const a of conns) {
    for (const x of a.crossings) group.set(root(a), root(x.other))
    for (const x of a.siblings) group.set(root(a), root(x.other))
  }
  const corners = new Map<ConnSeg, Vec[]>()
  for (const c of conns) {
    const pts = corners.get(root(c)) ?? []
    corners.set(root(c), pts)
    for (const s of [0, c.path.length]) {
      const p = c.path.at(s)
      for (const w of [-1.8, 1.8]) pts.push({ x: p.x - Math.sin(p.h) * w, y: p.y + Math.cos(p.h) * w })
    }
  }
  const runs = [...net.lanes.values()].flatMap(runsOf)
  return {
    net,
    runs,
    // Only compact junctions are one patch of pavement; ramps and gores are drawn by their paths.
    junctions: [...corners].filter(([, pts]) => span(pts) < 85).map(([c, pts]) => ({ hull: hull(pts), level: layer(c) })),
    levels: [...new Set([...runs.map((r) => r.level), ...conns.map(layer)])].sort((a, b) => a - b),
  }
}

const span = (pts: Vec[]) =>
  Math.max(...['x' as const, 'y' as const].map((k) => Math.max(...pts.map((p) => p[k])) - Math.min(...pts.map((p) => p[k]))))

function hull(pts: Vec[]): Vec[] {
  const p = [...pts].sort((a, b) => a.x - b.x || a.y - b.y)
  const half = (list: Vec[]) => {
    const h: Vec[] = []
    for (const q of list) {
      while (h.length > 1) {
        const [a, b] = [h[h.length - 2], h[h.length - 1]]
        if ((b.x - a.x) * (q.y - a.y) - (b.y - a.y) * (q.x - a.x) > 0) break
        h.pop()
      }
      h.push(q)
    }
    return h.slice(0, -1)
  }
  return [...half(p), ...half(p.reverse())]
}

/** Fits the junction area, not the full length of every approach. */
export function fitView(nets: Network[], w: number, h: number): View {
  const pts = nets.flatMap((net) => [...net.conns.values()].flatMap((c) => c.path.pts))
  const xs = pts.map((p) => p.x)
  const ys = pts.map((p) => p.y)
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
  const pad = 45
  return { x: (x0 + x1) / 2, y: (y0 + y1) / 2, scale: Math.min(w / (x1 - x0 + 2 * pad), h / (y1 - y0 + 2 * pad)) }
}

export interface DrawOptions { conflicts: boolean; titled?: boolean; highlight?: string[]; blend: number; before: Map<number, Body>; after: Map<number, Body> }

export function draw(ctx: CanvasRenderingContext2D, scene: Scene, sim: Sim, view: View, w: number, h: number, dpr: number, o: DrawOptions) {
  const { net } = scene
  const k = view.scale * dpr
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.fillStyle = COLORS.ground
  ctx.fillRect(0, 0, w * dpr, h * dpr)
  // World space from here on: metres, y pointing north.
  ctx.setTransform(k, 0, 0, -k, (w / 2) * dpr - view.x * k, (h / 2) * dpr + view.y * k)
  ctx.lineJoin = 'round'

  const trace = (pts: Vec[]) => {
    ctx.beginPath()
    pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)))
  }
  const stroke = (pts: Vec[], width: number, color: string, dash: number[] = []) => {
    trace(pts)
    ctx.lineWidth = width
    ctx.strokeStyle = color
    ctx.setLineDash(dash)
    ctx.stroke()
  }

  scene.levels.forEach((level, n) => {
    const runs = scene.runs.filter((r) => r.level === level)
    const conns = [...net.conns.values()].filter((c) => layer(c) === level)
    const patches = scene.junctions.filter((j) => j.level === level)
    if (n > 0) {
      // A bridge: soft shadow, then a parapet around the deck.
      for (const r of runs) stroke(r.pts, 7.4, 'rgba(30,38,34,0.28)')
      for (const r of runs) stroke(r.pts, 5.2, '#c9cec4')
    }
    const road = n > 0 ? COLORS.deck : COLORS.road
    for (const j of patches) {
      trace(j.hull)
      ctx.fillStyle = road
      ctx.fill()
    }
    for (const r of runs) stroke(r.pts, 3.8, road)
    for (const c of conns) stroke(c.path.pts, 3.8, road)
    if (n === 0) for (const { at, r } of net.graph.islands ?? []) {
      ctx.beginPath()
      ctx.arc(at.x, at.y, r, 0, 7)
      ctx.fillStyle = '#b9c8a8'
      ctx.fill()
      ctx.setLineDash([])
      ctx.lineWidth = 0.35
      ctx.strokeStyle = COLORS.edge
      ctx.stroke()
    }
    for (const r of runs) if (o.highlight?.includes(r.lane.id)) stroke(r.pts, 3.5, '#8a7328')
    for (const r of runs) markings(ctx, net, r, stroke)
    for (const r of runs) if (r.to === r.lane.path.length) control(ctx, sim, r.lane)
    const next = scene.levels[n + 1] ?? Infinity
    for (const [id, b] of o.after) {
      if (b.level >= level + (n ? -0.5 : -9) && b.level < next - 0.5) car(ctx, b, o.before.get(id), o.blend)
    }
  })

  if (o.conflicts) {
    for (const c of net.conflicts) {
      if (c.kind === 'diverge') continue
      ctx.beginPath()
      ctx.arc(c.point.x, c.point.y, Math.max(0.55, 3.5 / view.scale), 0, 7)
      ctx.fillStyle = c.kind === 'merge' ? '#8fd3ff' : '#ff5fa2'
      ctx.fill()
      ctx.setLineDash([])
      ctx.lineWidth = 1 / view.scale
      ctx.strokeStyle = '#24302b'
      ctx.stroke()
    }
  }
  labels(ctx, net, view, w, h, dpr, o.titled ? 34 : 0)
}

function offset(l: LaneSeg, d: number, from = 0, to = l.path.length): Vec[] {
  const n = Math.max(1, Math.ceil((to - from) / 6))
  return Array.from({ length: n + 1 }, (_, i) => {
    const p = l.path.at(from + ((to - from) * i) / n)
    return { x: p.x - Math.sin(p.h) * d, y: p.y + Math.cos(p.h) * d }
  })
}

function markings(ctx: CanvasRenderingContext2D, net: Network, run: Run, stroke: (p: Vec[], w: number, c: string, d?: number[]) => void) {
  const { lane: l, from, to } = run
  const side = (s: 'left' | 'right') => l.sides.filter((q) => q.side === s)
  for (const q of side('right')) {
    // Solid near a stop line, dashed elsewhere.
    const solid = l.out.length ? Math.max(q.range[0], q.range[1] - 25) : q.range[1]
    const line = (a: number, b: number, dash?: number[]) => {
      const [p, r] = [Math.max(a, from), Math.min(b, to)]
      if (p < r) stroke(offset(l, -1.8, p, r), 0.16, COLORS.edge, dash)
    }
    line(q.range[0], solid, [3, 6])
    line(solid, q.range[1])
  }
  if (!side('left').length) stroke(offset(l, 1.7, from, to), 0.16, COLORS.yellow)
  if (!side('right').length && ![...net.lanes.values()].some((o) => o.sides.some((q) => q.lane === l && q.side === 'left'))) stroke(offset(l, -1.7, from, to), 0.16, COLORS.edge)
  ctx.setLineDash([])

  // Turn arrows before the stop line.
  if (!l.out.length || l.path.length < 25 || to < l.path.length) return
  const base = l.path.at(l.path.length - 12)
  ctx.save()
  ctx.translate(base.x, base.y)
  ctx.rotate(base.h)
  ctx.strokeStyle = ctx.fillStyle = 'rgba(243,242,236,0.85)'
  ctx.lineWidth = 0.28
  const drawn = new Set<number>()
  for (const c of l.out) {
    const turn = wrap(c.path.at(c.path.length).h - c.path.at(0).h)
    // Left, ahead or right, as painted on a real road; finer angles would only clutter.
    const t = Math.abs(turn) < 0.6 ? 0 : Math.sign(turn) * 1.4
    const key = Math.sign(t)
    if (drawn.has(key)) continue
    drawn.add(key)
    const len = t ? 1.1 : 2.6
    const [x, y] = [(t ? 0.6 : 0) + Math.cos(t) * len, Math.sin(t) * len]
    ctx.beginPath()
    ctx.moveTo(-2.4, 0)
    if (t) ctx.lineTo(0.6, 0)
    ctx.lineTo(x, y)
    ctx.stroke()
    ctx.save()
    ctx.translate(x, y)
    ctx.rotate(t)
    ctx.beginPath()
    ctx.moveTo(0.9, 0)
    ctx.lineTo(-0.3, 0.55)
    ctx.lineTo(-0.3, -0.55)
    ctx.fill()
    ctx.restore()
  }
  ctx.restore()
}

/** Stop line, coloured by what each movement from the lane is shown. */
function control(ctx: CanvasRenderingContext2D, sim: Sim, l: LaneSeg) {
  const signs = l.out.filter((c) => c.control.kind === 'signal' || c.control.kind === 'stop')
  if (!signs.length) return
  const p = l.path.at(l.path.length)
  ctx.save()
  ctx.translate(p.x, p.y)
  ctx.rotate(p.h)
  ctx.fillStyle = COLORS.edge
  ctx.fillRect(-0.5, -1.6, 0.5, 3.2)
  if (signs[0].control.kind === 'stop') {
    ctx.translate(-1, -3.6)
    ctx.beginPath()
    for (let i = 0; i < 8; i++) ctx.lineTo(Math.cos((i + 0.5) * (Math.PI / 4)) * 1.2, Math.sin((i + 0.5) * (Math.PI / 4)) * 1.2)
    ctx.closePath()
    ctx.fillStyle = '#c8202f'
    ctx.fill()
    ctx.lineWidth = 0.2
    ctx.strokeStyle = '#fff'
    ctx.stroke()
  } else {
    const lights = signs.map((c) => lightAt(c.signal!, c.id, sim.time).light)
    const color = { green: COLORS.green, permissive: COLORS.amber, yellow: COLORS.amber, red: COLORS.red }
    lights.forEach((s, i) => {
      ctx.fillStyle = color[s]
      ctx.fillRect(0, 1.6 - (3.2 * (i + 1)) / lights.length, 0.9, 3.2 / lights.length)
    })
  }
  ctx.restore()
}

function car(ctx: CanvasRenderingContext2D, b: Body, a: Body | undefined, f: number) {
  const x = a ? a.x + (b.x - a.x) * f : b.x
  const y = a ? a.y + (b.y - a.y) * f : b.y
  const h = a ? a.h + wrap(b.h - a.h) * f : b.h
  ctx.save()
  ctx.translate(x, y)
  ctx.rotate(h)
  ctx.beginPath()
  ctx.roundRect(-b.len / 2, -b.wid / 2, b.len, b.wid, 0.5)
  ctx.fillStyle = b.v < 0.5 ? COLORS.stopped : b.v < 5 ? COLORS.slow : COLORS.moving
  ctx.fill()
  ctx.fillStyle = 'rgba(28,36,40,0.72)' // windscreen, so the direction reads
  ctx.fillRect(b.len * 0.12, -b.wid / 2 + 0.22, b.len * 0.16, b.wid - 0.44)
  ctx.restore()
}

function labels(ctx: CanvasRenderingContext2D, net: Network, view: View, w: number, h: number, dpr: number, top: number) {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.font = '600 13px "Overpass Variable", sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  const M = 18
  const placed: [number, number, number][] = []
  for (const [leg, lanes] of Object.entries(net.entries)) {
    const kerb = lanes[lanes.length - 1]
    const half = ctx.measureText(leg).width / 2 + 9
    // Farthest upstream point of the approach that is still in view, clear of the kerb.
    for (let s = 0; s < kerb.path.length; s += 2) {
      const p = kerb.path.at(s)
      const out = 4 + (Math.abs(Math.sin(p.h)) * half + 13) / view.scale
      const x = w / 2 + (p.x + Math.sin(p.h) * out - view.x) * view.scale
      const y = h / 2 - (p.y - Math.cos(p.h) * out - view.y) * view.scale
      if (x < half + M || x > w - half - M || y < M + 12 + top || y > h - M - 12) continue
      if (x + half > w - 160 && y > h - 72) continue // zoom buttons
      if (placed.some(([px, py, ph]) => Math.abs(px - x) < ph + half + 4 && Math.abs(py - y) < 28)) continue
      placed.push([x, y, half])
      ctx.fillStyle = '#ffffff'
      ctx.beginPath()
      ctx.roundRect(x - half, y - 12, half * 2, 24, 5)
      ctx.fill()
      ctx.fillStyle = COLORS.ink
      ctx.fillText(leg, x, y + 1)
      break
    }
  }
}
