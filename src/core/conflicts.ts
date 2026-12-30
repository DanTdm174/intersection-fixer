import { Path, dist, type Vec } from './geometry'

/** Paths whose centrelines come closer than this cannot be used side by side. */
export const CLEARANCE = 2.8
/** Drivers in neighbouring lanes making the same move can pass closer: a car is 1.9 m wide. */
export const ABREAST = 2.3
/** Same-level test: a full level apart never conflicts. */
export const LEVEL_GAP = 0.5
const STEP = 0.5
const PAD = 0.5

export interface PathLike {
  id: string
  path: Path
  from: string
  to: string
  level: number
  /** Level along the path, where it changes. */
  zAt?: (s: number) => number
  /** Which row of side-by-side lanes it leaves and enters, and where in the row. */
  rows?: readonly [Place, Place]
}
interface Place { row: string; n: number }

/** Same road in, same road out, and in the same order. */
const together = (a: PathLike, b: PathLike) => {
  if (!a.rows || !b.rows || a.rows.some((p, i) => p.row !== b.rows![i].row)) return false
  const [from, to] = a.rows.map((p, i) => Math.sign(p.n - b.rows![i].n))
  return from !== 0 && from === to
}

export interface Conflict {
  kind: 'cross' | 'merge' | 'diverge'
  a: string
  b: string
  /** Stretch of each path, by arc length, that the other path's traffic also sweeps. */
  aRange: [number, number]
  bRange: [number, number]
  point: Vec
}

const sample = ({ path: p, level, zAt }: PathLike) => {
  const n = Math.max(2, Math.ceil(p.length / STEP))
  return Array.from({ length: n + 1 }, (_, i) => {
    const s = (p.length * i) / n
    return { ...p.at(s), s, z: zAt ? zAt(s) : level }
  })
}

const bounds = (p: Path) => {
  const xs = p.pts.map((q) => q.x)
  const ys = p.pts.map((q) => q.y)
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

/** Every conflict between same-level paths, found from geometry alone. */
export function findConflicts(paths: PathLike[]): Conflict[] {
  const out: Conflict[] = []
  const samples = paths.map(sample)
  const boxes = paths.map((p) => bounds(p.path))
  for (let i = 0; i < paths.length; i++) {
    for (let j = i + 1; j < paths.length; j++) {
      const A = paths[i]
      const B = paths[j]
      if (!A.zAt && !B.zAt && Math.abs(A.level - B.level) >= LEVEL_GAP) continue
      const [p, q] = [boxes[i], boxes[j]]
      if (p[0] - CLEARANCE > q[2] || q[0] - CLEARANCE > p[2] || p[1] - CLEARANCE > q[3] || q[1] - CLEARANCE > p[3]) continue

      // Only where they stay clear of each other all the way: lanes that pinch are used one at a time.
      const beside = together(A, B) && samples[i].every((sa) => samples[j].every((sb) => dist(sa, sb) >= ABREAST || Math.abs(sa.z - sb.z) >= LEVEL_GAP))
      if (beside) continue
      let run: { a: [number, number]; b: [number, number]; d: number; point: Vec } | undefined
      const flush = () => {
        if (!run) return
        const { a, b, point } = run
        run = undefined
        // One path leading into the other: whoever is behind simply follows.
        if (A.to === B.from && a[1] >= A.path.length - STEP && b[0] <= STEP) return
        if (B.to === A.from && b[1] >= B.path.length - STEP && a[0] <= STEP) return
        // Paths from one lane start together. If they part and meet again, that is an ordinary crossing.
        const sameFrom = A.from === B.from && a[0] === 0
        out.push({
          kind: sameFrom ? 'diverge' : A.to === B.to && a[1] >= A.path.length - STEP ? 'merge' : 'cross',
          a: A.id,
          b: B.id,
          aRange: [Math.max(0, a[0] - PAD), Math.min(A.path.length, a[1] + PAD)],
          bRange: [Math.max(0, b[0] - PAD), Math.min(B.path.length, b[1] + PAD)],
          point,
        })
      }
      for (const sa of samples[i]) {
        let hit = false
        for (const sb of samples[j]) {
          const d = dist(sa, sb)
          if (d >= CLEARANCE) continue
          // Paths into one lane meet there, whatever levels they come from.
          const joining = A.to === B.to && sa.s > A.path.length - 10 && sb.s > B.path.length - 10
          if (!joining && Math.abs(sa.z - sb.z) >= LEVEL_GAP) continue
          hit = true
          if (!run) run = { a: [sa.s, sa.s], b: [sb.s, sb.s], d: Infinity, point: sa }
          run.a[1] = sa.s
          run.b[0] = Math.min(run.b[0], sb.s)
          run.b[1] = Math.max(run.b[1], sb.s)
          // For merges and diverges the paths coincide at the shared lane; keep the first contact.
          if (d < run.d - 0.05) {
            run.d = d
            run.point = { x: (sa.x + sb.x) / 2, y: (sa.y + sb.y) / 2 }
          }
        }
        if (!hit) flush()
      }
      flush()
    }
  }
  return out
}
