import { LANE_WIDTH as W, connectPath } from '../core/build'
import { Path, dist, rad, type Vec } from '../core/geometry'
import type { Lane, LaneGraph, Phase } from '../core/graph'
import { levels } from '../core/network'
import type { DemandSpec } from '../sim/demand'
import { assumePhases, compactPhases } from '../core/phases'
import {
  allServed, endPose, junctionsOf, legName, mainJunction, roadsOf, straysNear, surveyed, toBuilding, turnOf, type Context, type Junction,
} from './layout'
import { retime, timer } from './timing'

/** Outcome of trying one redesign on a site. */
export type Result = { graph: LaneGraph; notes: string[] } | { no: string }

const LEFT = rad(35)

/** The ordinary ways to run this signal: with and without arrow phases, and with movements overlapping. */
function phasePlans(g: LaneGraph, signal: string): { arrows: boolean; phases: Phase[] }[] {
  const roads = roadsOf(g, 'end')
  const conns = g.connectors.filter((c) => c.control.kind === 'signal' && c.control.signal === signal)
  const byId = new Map(g.lanes.map((l) => [l.id, l]))
  return [true, false].flatMap((arrows) => {
    const phases = assumePhases(conns, {
      road: (lane) => roads.get(lane)!.id,
      turn: turnOf,
      heading: (id) => endPose(byId.get(id)!).h,
      lanes: (id) => roads.get(id)!.lanes.length,
      speed: Math.max(...conns.map((c) => byId.get(c.from)!.speed)),
    }, arrows)
    return [{ arrows, phases }, { arrows, phases: compactPhases(conns, phases) }]
  })
}

/** Gives one signal the phase plan and green times with the least delay by formula. */
export function resignal(g: LaneGraph, signal: string, demand: DemandSpec): { graph: LaneGraph; arrows: boolean } {
  const time = timer(g, demand)
  const old = g.signals.find((s) => s.id === signal)!
  const best = phasePlans(g, signal).map((p) => ({ arrows: p.arrows, ...time({ ...old, phases: p.phases }) })).reduce((a, b) => (b.delay < a.delay ? b : a))
  return { arrows: best.arrows, graph: { ...g, signals: g.signals.map((s) => (s.id === signal ? best.signal : s)) } }
}

/** Same lanes and the retimed signal's phases, but a trained policy picks which comes next from road sensors. */
export function learned(c: Context): Result {
  const r = retiming(c)
  if ('no' in r) return { no: 'There is no traffic signal here to control.' }
  const signals = r.graph.signals.map((s) => (s.phases.length > 1 ? { ...s, brain: 'learned' as const } : s))
  if (!signals.some((s) => s.brain)) return { no: 'The signal here has only one phase, so there is nothing to choose.' }
  return {
    graph: { ...r.graph, signals },
    notes: [
      'Same lanes. Sensors count waiting and arriving cars, and a small AI model trained in this simulator picks the next green. Yellow, all-red, shortest green and longest wait are fixed rules it cannot change.',
      'Many real signals already react to sensors. Today’s is assumed to run a fixed cycle, so the real gain may be smaller.',
    ],
  }
}

export function retiming({ graph, demand }: Context): Result {
  if (!graph.signals.length) return { no: 'There is no traffic signal here to retime.' }
  const time = timer(graph, demand)
  let changed = 0
  const signals = graph.signals.map((s) => {
    const same = time(s)
    // New phase plans are offered to every design with a signal, so they are offered here too. Otherwise
    // road changes would get credit for what the signal alone can do.
    const plan = phasePlans(graph, s.id).map((p) => time({ ...s, phases: p.phases })).reduce((a, b) => (b.delay < a.delay ? b : a))
    if (plan.delay >= same.delay * 0.97) return same.signal
    changed++
    return plan.signal
  })
  return {
    graph: { ...graph, signals },
    notes: [changed ? `Same lanes. New phases${signals.length > 1 ? ` at ${changed} of ${signals.length} signals` : ''} and new green times.` : 'Same lanes and phases; only the green times change.'],
  }
}

/** Bans crossing left turns, one approach at a time, wherever every trip can still be made. */
export function turnBan({ graph, net, demand }: Context): Result {
  const crossing = new Set(net.conflicts.filter((k) => k.kind === 'cross').flatMap((k) => [k.a, k.b]))
  let any = false
  for (const j of junctionsOf(graph, net, demand).filter((q) => q.flow > 0).sort((a, b) => b.flow - a.flow)) {
    let g = graph
    const names: string[] = []
    for (const road of j.in) {
      const mine = j.conns.filter((c) => road.lanes.some((l) => l.id === c.from))
      const lefts = new Set(mine.filter((c) => turnOf(c) > LEFT && crossing.has(c.id)).map((c) => c.id))
      if (!lefts.size || lefts.size === mine.length) continue
      any = true
      const next = without(g, lefts)
      if (next.signals.some((s) => !s.phases.length) || !allServed(next, demand)) continue
      g = next
      names.push(legName(graph, road) ?? 'a road from the next junction')
    }
    if (names.length) {
      return { graph: retime(g, demand), notes: [`No left turn from ${names.join(', or from ')}. Those drivers have another way round inside this site.`, ...(j.signal ? ['The signals get new green times.'] : [])] }
    }
  }
  return { no: any ? 'Banning left turns would leave some drivers with no route inside this site.' : 'No left turns cross other traffic here.' }
}

function without(graph: LaneGraph, gone: Set<string>): LaneGraph {
  const keep = (id: string) => !gone.has(id)
  return {
    ...graph,
    connectors: graph.connectors.filter((c) => keep(c.id)),
    signals: graph.signals.map((s) => ({
      ...s,
      phases: s.phases.map((p) => ({ ...p, go: p.go.filter(keep), permissive: p.permissive?.filter(keep) })).filter((p) => p.go.length || p.permissive?.length),
    })),
  }
}

/** A lane moved right by an amount that varies along it. */
function shifted(l: Lane, by: (fromEnd: number) => number): Pick<Lane, 'pts' | 'levels'> {
  const path = new Path(l.pts)
  const z = levels(l, path)
  const at = new Set(path.cum)
  // Extra points only where the shift happens, so the taper is smooth.
  for (let s = Math.max(0, path.length - 130); s < path.length; s += 5) at.add(s)
  const list = [...at].sort((a, b) => a - b).filter((s, i, all) => i === 0 || s - all[i - 1] > 0.3 || s === path.length)
  return {
    pts: list.map((s) => {
      const p = path.at(s)
      const d = by(path.length - s)
      return { x: p.x + Math.sin(p.h) * d, y: p.y - Math.cos(p.h) * d }
    }),
    levels: list.map((s) => z(Math.min(s, path.length - 0.01))),
  }
}

/** Shorten a lane at either end. */
export function trim(l: Lane, start: number, end: number) {
  const path = new Path(l.pts)
  const z = levels(l, path)
  const [a, b] = [start, path.length - end]
  const at = [a, ...path.cum.filter((s) => s > a + 0.3 && s < b - 0.3), b]
  l.levels = at.map((s) => z(Math.min(s, path.length - 0.01)))
  l.pts = at.map((s) => path.at(s)).map(({ x, y }) => ({ x, y }))
  l.level = [l.levels[0], l.levels[l.levels.length - 1]]
}

const TAPER = 30

export function turnLanes(ctx: Context): Result {
  const { graph, demand, land } = ctx
  const j = mainJunction(junctionsOf(graph, ctx.net, demand))
  if (!j) return { no: 'There is no junction of three or more legs on one level here.' }
  const notes: string[] = []
  const refused: string[] = []
  let current = graph
  let added = 0
  const before = straysNear(graph, j.at, 110)
  for (const road of j.in) {
    const first = road.lanes.find((l) => j.conns.some((c) => c.from === l.id))!
    const out = j.conns.filter((c) => c.from === first.id)
    const lefts = out.filter((c) => turnOf(c) > LEFT)
    if (!lefts.length || lefts.length === out.length) continue
    const name = legName(graph, road) ?? 'the road from the next junction'
    const length = Math.min(...road.lanes.filter((l) => j.conns.some((c) => c.from === l.id)).map((l) => new Path(l.pts).length))
    const pocket = Math.min(75, length - TAPER - 15)
    if (pocket < 30) {
      refused.push(`${name}: the road is too short for one`)
      continue
    }
    const g = addPocket(current, j, road.lanes.map((l) => l.id), first.id, lefts.map((c) => c.id), pocket)
    // The kerb moves out by one lane, so check the strip it moves into.
    const kerb = g.lanes.find((l) => l.id === road.lanes[road.lanes.length - 1].id)!
    const path = new Path(kerb.pts)
    let hit = false
    for (let s = Math.max(0, path.length - pocket); land && s <= path.length && !hit; s += 3) hit = toBuilding(path.at(s), land) < W / 2 + 0.5
    if (hit) {
      refused.push(`${name}: a mapped building is in the way`)
      continue
    }
    const fitted = settle(g, j, before)
    if (!fitted) {
      refused.push(`${name}: the wider road would run into another one`)
      continue
    }
    current = fitted
    added++
    notes.push(`New ${Math.round((pocket * 3.28084) / 10) * 10} ft left-turn lane on ${name}.`)
  }
  if (!added) return { no: refused.length ? `No approach has room. ${refused.join('; ')}.` : 'Every approach that needs a left-turn lane already has one.' }
  if (!allServed(current, demand)) return { no: 'The new lanes would cut off some trips.' }
  if (j.signal) {
    const pick = resignal(current, j.signal, demand)
    current = pick.graph
    notes.push(`The signal gets new green times, and left turns ${pick.arrows ? 'get their own arrow' : 'yield on green, since an arrow would cost more time than it saves'}.`)
  }
  if (refused.length) notes.push(`Not added on ${refused.join('; ')}.`)
  notes.push(surveyed(j.at, 100, land) ? 'Clear of mapped buildings. Property lines are not in the map data.' : 'Building outlines are not available here, so the space was not checked.')
  return { graph: current, notes }
}

function addPocket(graph: LaneGraph, j: Junction, road: string[], first: string, lefts: string[], pocket: number): LaneGraph {
  const g = structuredClone(graph)
  const lane = (id: string) => g.lanes.find((l) => l.id === id)!
  const old = lane(first)
  const oldPath = new Path(old.pts)
  const fresh: Lane = { ...structuredClone(old), id: `${first}+left` }
  trim(fresh, oldPath.length - pocket, 0)
  const ease = (e: number) => {
    const f = Math.max(0, Math.min(1, (pocket + TAPER - e) / TAPER))
    return W * f * f * (3 - 2 * f)
  }
  for (const id of road) Object.assign(lane(id), shifted(lane(id), ease))
  fresh.left = old.left
  fresh.right = old.id
  if (old.left) lane(old.left).right = fresh.id
  lane(first).left = fresh.id
  g.lanes.push(fresh)
  g.connectors = g.connectors.map((c) => {
    if (!j.conns.some((q) => q.id === c.id) || !road.includes(c.from)) return c
    const from = lefts.includes(c.id) ? fresh.id : c.from
    return { ...c, id: `${from}>${c.to}`, from }
  })
  rejoin(g, new Set(road.concat(fresh.id)))
  return g
}

/** Redraws connectors that touch any of these lanes. Signals are rebuilt separately. */
export function rejoin(g: LaneGraph, lanes: Set<string>) {
  const byId = new Map(g.lanes.map((l) => [l.id, l]))
  for (const c of g.connectors) if (lanes.has(c.from) || lanes.has(c.to)) Object.assign(c, connectPath(byId.get(c.from)!, byId.get(c.to)!))
}

/** Moves stop lines back until turning paths clear every lane, if they ever do. */
export function settle(g: LaneGraph, j: Junction, allowed: Set<string>): LaneGraph | undefined {
  const at = j.at
  for (let round = 0; round < 14; round++) {
    const bad = [...straysNear(g, at, 110)].filter((k) => !allowed.has(k))
    if (!bad.length) return g
    const roads = roadsOf(g)
    const touch = new Set(bad.flatMap((k) => k.split('|')).flatMap((id) => {
      const c = g.connectors.find((q) => q.id === id)
      return c ? [c.from, c.to] : [id]
    }).flatMap((id) => roads.get(id)!.lanes.map((l) => l.id)))
    const starts = new Set(g.connectors.map((c) => c.to))
    const ends = new Set(g.connectors.map((c) => c.from))
    for (const l of g.lanes) {
      if (!touch.has(l.id)) continue
      const near = (p: Vec) => dist(p, at) < 60
      const len = new Path(l.pts).length
      if (len < 25) return undefined
      trim(l, starts.has(l.id) && near(l.pts[0]) ? 1 : 0, ends.has(l.id) && near(l.pts[l.pts.length - 1]) ? 1 : 0)
    }
    rejoin(g, touch)
  }
  return undefined
}
