import { findConflicts } from './conflicts'
import { Path, rad, wrap } from './geometry'
import type { Connector, Phase } from './graph'

export interface Approaches {
  /** The approach a lane belongs to. */
  road: (lane: string) => string
  turn: (c: Connector) => number
  heading: (road: string) => number
  lanes: (road: string) => number
  speed: number
}

/** Ordinary phasing: opposite approaches run together, left-turn-only lanes get an arrow first unless `arrowPhases` is off, other left turns yield. */
export function assumePhases(conns: Connector[], a: Approaches, arrowPhases = true): Phase[] {
  const info = new Map(conns.map((c) => [c.id, { from: a.road(c.from), lane: c.from, turn: a.turn(c) }]))
  const clash = new Set<string>()
  for (const k of findConflicts(conns.map((c) => ({ id: c.id, path: new Path(c.pts), from: c.from, to: c.to, level: c.level })))) {
    if (k.kind !== 'diverge') clash.add(`${k.a}|${k.b}`).add(`${k.b}|${k.a}`)
  }
  const left = [...new Set(conns.map((c) => a.road(c.from)))]
  const apart = (p: string, q: string) => Math.abs(wrap(a.heading(p) - a.heading(q)))
  const groups: string[][] = []
  while (left.length) {
    const first = left.shift()!
    // Approaches on the same heading (such as a slip lane) or facing each other share a phase.
    const group = [first, ...left.filter((b) => apart(b, first) < rad(20)), ...left.filter((b) => Math.abs(apart(b, first) - Math.PI) < rad(35))]
    for (const b of group.slice(1)) left.splice(left.indexOf(b), 1)
    groups.push(group)
  }
  const change = { yellow: Math.min(5, Math.max(3.5, Math.round((a.speed / 5 + 1.2) * 2) / 2)), allRed: 2 }
  const phases: Phase[] = []
  const split = (ids: string[]): { go: string[]; permissive: string[] } | undefined => {
    // Higher turn angle yields. Two straight movements that cross cannot share a phase at all.
    const permissive = new Set<string>()
    const sharp = (id: string) => Math.abs(info.get(id)!.turn) + (info.get(id)!.turn > 0 ? 0.3 : 0)
    for (const p of ids) for (const q of ids) {
      // Neighbouring lanes of one approach sort themselves out first come, first served.
      if (p >= q || info.get(p)!.from === info.get(q)!.from || !clash.has(`${p}|${q}`) || permissive.has(p) || permissive.has(q)) continue
      if (sharp(p) < rad(38) && sharp(q) < rad(38)) return undefined
      permissive.add(sharp(p) >= sharp(q) ? p : q)
    }
    return { go: ids.filter((i) => !permissive.has(i)), permissive: [...permissive] }
  }
  for (const group of groups) {
    const add = (roads: string[]) => {
      const all = conns.filter((c) => roads.includes(info.get(c.id)!.from)).map((c) => c.id)
      if (!all.length) return true
      const s = split(all)
      if (!s) return false
      const arrows = s.permissive.filter((id) => {
        const { lane, turn } = info.get(id)!
        return turn > rad(35) && conns.filter((c) => c.from === lane).every((c) => info.get(c.id)!.turn > rad(35))
      })
      const clear = arrowPhases && arrows.every((p) => arrows.every((q) => !clash.has(`${p}|${q}`)))
      if (arrows.length && clear) phases.push({ go: arrows, green: 10, ...change })
      phases.push({ go: s.go, permissive: s.permissive, green: Math.min(34, 12 + 7 * Math.max(...roads.map(a.lanes))), ...change })
      return true
    }
    if (!add(group)) for (const road of group) add([road])
  }
  return phases
}
