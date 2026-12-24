// Plan-view geometry in metres. x = east, y = north. Headings in radians, counter-clockwise from east.
export interface Vec { x: number; y: number }
export interface Pose extends Vec { h: number }

export const rad = (deg: number) => (deg * Math.PI) / 180
// Plain square roots: Math.hypot is many times slower, and these run millions of times.
export const dist = (a: Vec, b: Vec) => Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2)
/** Wrap to (-pi, pi]. */
export const wrap = (a: number) => {
  const r = a % (2 * Math.PI)
  return r > Math.PI ? r - 2 * Math.PI : r <= -Math.PI ? r + 2 * Math.PI : r
}

/** Arc-length parametrised polyline. */
export class Path {
  readonly cum: number[] = [0]
  readonly length: number
  constructor(readonly pts: Vec[]) {
    if (pts.length < 2) throw new Error('A path needs at least two points')
    for (let i = 1; i < pts.length; i++) this.cum.push(this.cum[i - 1] + dist(pts[i - 1], pts[i]))
    this.length = this.cum[this.cum.length - 1]
    if (!(this.length > 0)) throw new Error('A path must have positive length')
  }

  /** Pose at arc length s; extrapolates straight beyond both ends. */
  at(s: number): Pose {
    const { pts, cum } = this
    let lo = 0
    let hi = pts.length - 2
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (cum[mid] <= s) lo = mid
      else hi = mid - 1
    }
    const a = pts[lo]
    const b = pts[lo + 1]
    const f = (s - cum[lo]) / (cum[lo + 1] - cum[lo] || 1)
    return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, h: Math.atan2(b.y - a.y, b.x - a.x) }
  }

  /** Closest point on the path. */
  project(p: Vec): { s: number; d: number } {
    let best = { s: 0, d: Infinity }
    for (let i = 0; i < this.pts.length - 1; i++) {
      const a = this.pts[i]
      const b = this.pts[i + 1]
      const dx = b.x - a.x
      const dy = b.y - a.y
      const l2 = dx * dx + dy * dy
      const f = l2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0
      const d = Math.sqrt((a.x + dx * f - p.x) ** 2 + (a.y + dy * f - p.y) ** 2)
      if (d < best.d) best = { s: this.cum[i] + Math.sqrt(l2) * f, d }
    }
    return best
  }

  /** Tightest radius, estimated from heading change over a sliding 3 m window. */
  minRadius(): number {
    let r = Infinity
    for (let s = 0; s + 3 <= this.length; s += 0.5) {
      const turn = Math.abs(wrap(this.at(s + 3).h - this.at(s).h))
      if (turn > 1e-4) r = Math.min(r, 3 / turn)
    }
    return r
  }
}

/** Smooth curve joining two poses; close to a circular arc whenever one would fit. */
export function curve(a: Pose, b: Pose, step = 0.75): Vec[] {
  const d = dist(a, b)
  const turn = Math.abs(wrap(b.h - a.h))
  const k =
    turn < 0.05 ? d / 3 : Math.min(d, ((4 / 3) * Math.tan(turn / 4) * d) / (2 * Math.sin(turn / 2)))
  const c1 = { x: a.x + Math.cos(a.h) * k, y: a.y + Math.sin(a.h) * k }
  const c2 = { x: b.x - Math.cos(b.h) * k, y: b.y - Math.sin(b.h) * k }
  const n = Math.max(4, Math.ceil((d * 1.3) / step))
  const out: Vec[] = []
  for (let i = 0; i <= n; i++) {
    const t = i / n
    const u = 1 - t
    const w = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t]
    out.push({
      x: w[0] * a.x + w[1] * c1.x + w[2] * c2.x + w[3] * b.x,
      y: w[0] * a.y + w[1] * c1.y + w[2] * c2.y + w[3] * b.y,
    })
  }
  return out
}

export interface Box { x: number; y: number; h: number; len: number; wid: number }

/** Oriented rectangles overlap (separating axis test). x,y is the rectangle centre. */
export function boxesOverlap(a: Box, b: Box): boolean {
  const dx = b.x - a.x
  const dy = b.y - a.y
  for (const h of [a.h, a.h + Math.PI / 2, b.h, b.h + Math.PI / 2]) {
    const ux = Math.cos(h)
    const uy = Math.sin(h)
    const reach = (q: Box) =>
      Math.abs(Math.cos(q.h) * ux + Math.sin(q.h) * uy) * (q.len / 2) +
      Math.abs(-Math.sin(q.h) * ux + Math.cos(q.h) * uy) * (q.wid / 2)
    if (Math.abs(dx * ux + dy * uy) >= reach(a) + reach(b)) return false
  }
  return true
}
