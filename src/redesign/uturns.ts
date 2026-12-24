import { LANE_WIDTH as W, LATERAL_ACCEL } from '../core/build'
import { Path, rad, wrap, type Vec } from '../core/geometry'
import type { Lane, LaneGraph } from '../core/graph'
import { resignal, type Result } from './changes'
import { allServed, junctionsOf, legsOf, mainJunction, straysNear, turnOf, type Context, type Junction, type Leg } from './layout'
import { dropDead, feet, hitsBuilding, landNote, laneOf, shift, split, stretch, beside } from './shape'

const FAR = 150 // preferred distance from the junction to the U-turn, m
const NEAREST = 105
const POCKET = 45 // U-turn lane, m
const TAPER = 30
const TIGHTEST = 10 // smallest U-turn a car makes in one go, kerb to kerb, m
const LANDING = 55 // lane to join from after the U-turn, m
const TURN = rad(35)

/** The two straight-through roads of a four-leg junction, busiest first. */
export function crossRoads(j: Junction, g: LaneGraph, flow: (l: Leg) => number): [Leg[], Leg[]] | undefined {
  const legs = legsOf(g, j)
  if (legs.length !== 4) return undefined
  const facing = (a: Leg, b: Leg) => Math.abs(Math.abs(wrap(a.angle - b.angle)) - Math.PI) < rad(35)
  const pairs = [[legs[0], legs[2]], [legs[1], legs[3]]]
  if (!pairs.every(([a, b]) => facing(a, b))) return undefined
  const size = (p: Leg[]) => p.reduce((t, l) => t + (l.in?.lanes.length ?? 0) * 10000 + flow(l), 0)
  return (size(pairs[0]) >= size(pairs[1]) ? pairs : [pairs[1], pairs[0]]) as [Leg[], Leg[]]
}

/** Adds a U-turn from the road leaving a junction back onto the road that enters it. */
export function addUturn(g: LaneGraph, leg: Leg, j: Junction): { metres: number } | { no: string } {
  const outIds = leg.out!.lanes.filter((l) => j.conns.some((c) => c.to === l.id)).map((l) => l.id)
  const inIds = leg.in!.lanes.map((l) => l.id).filter((id) => {
    // Turn pockets begin nearer the junction than the U-turn.
    const l = laneOf(g, id)
    return l && new Path(l.pts).length > NEAREST + 40
  })
  if (!inIds.length) return { no: `${leg.name} is too short` }
  const inner = laneOf(g, outIds[0])
  const path = new Path(inner.pts)
  const back = new Path(laneOf(g, inIds[0]).pts)
  const U = Math.min(FAR, path.length - 75, back.length - 75)
  if (U < NEAREST) return { no: `${leg.name} is too short` }
  const here = path.at(U)
  const gap = back.project(here).d
  if (Math.abs(Math.abs(wrap(here.h - back.at(back.project(here).s).h)) - Math.PI) > 0.15) return { no: `the two directions of ${leg.name} are not side by side` }
  if (outIds.length < 2 && inIds.length < 2) return { no: `${leg.name} has one lane each way, too narrow for a U-turn` }

  // Land in the first lane far enough over, or in a new lane at the kerb.
  let lane = 0
  while (lane < inIds.length && gap + lane * W < TIGHTEST) lane++
  const across = gap + lane * W
  if (across < TIGHTEST) return { no: `${leg.name} is too narrow for a U-turn` }
  const G = across / 2 + 3

  // The U-turn lane takes the place of the inner lane, and the road bows out around it unless a wide median is there.
  const wide = gap > 2 * W + 2.4
  const start = { ...inner, ...stretch(inner, U - POCKET, U) }
  if (!wide) {
    const ease = (f: number) => { const c = Math.max(0, Math.min(1, f)); return c * c * (3 - 2 * c) }
    for (const id of outIds) shift(laneOf(g, id), (s) => W * Math.min(ease((s - (U - POCKET - TAPER)) / TAPER), ease((U + G + TAPER - s) / TAPER)))
  } else start.pts = start.pts.map((_, i, all) => beside(new Path(all), new Path(all).cum[i], -W))
  const pocket: Lane = { ...start, id: `${inner.id}+u`, left: undefined, right: inner.id }
  g.lanes.push(pocket)

  const far = split(g, outIds, (_, p) => {
    const s = p.project(here).s
    return [s, s + G]
  })
  laneOf(g, outIds[0]).left = pocket.id
  laneOf(g, far[0]).left = undefined
  const near = split(g, inIds, (_, p) => {
    const s = p.project(here).s
    return [s - G, s]
  })
  for (const id of inIds) for (const side of ['left', 'right'] as const) {
    // A pocket beside the old lane now sits beside its downstream part.
    const l = laneOf(g, id)
    if (l[side] && !inIds.includes(l[side])) l[side] = undefined
  }
  for (const l of g.lanes) for (const side of ['left', 'right'] as const) {
    if (l[side] && inIds.includes(l[side]) && !inIds.includes(l.id)) l[side] = near[inIds.indexOf(l[side])]
  }
  let target = near[lane]
  if (!target) {
    const outer = laneOf(g, near[near.length - 1])
    const s = stretch(outer, 0, Math.min(LANDING, new Path(outer.pts).length - 25))
    const line = new Path(s.pts)
    const extra: Lane = { ...outer, ...s, pts: line.cum.map((q) => beside(line, q, W)), id: `${outer.id}+join`, left: outer.id, right: undefined }
    outer.right = extra.id
    g.lanes.push(extra)
    target = extra.id
  }

  const a = new Path(pocket.pts)
  const p = a.at(a.length)
  const q = new Path(laneOf(g, target).pts).at(0)
  const width = -Math.sin(p.h) * (q.x - p.x) + Math.cos(p.h) * (q.y - p.y)
  const along = Math.cos(p.h) * (q.x - p.x) + Math.sin(p.h) * (q.y - p.y)
  const pts: Vec[] = Array.from({ length: 25 }, (_, i) => {
    const t = (Math.PI * i) / 24
    const [f, w] = [(width / 2) * Math.sin(t) + (along * t) / Math.PI, (width / 2) * (1 - Math.cos(t))]
    return { x: p.x + Math.cos(p.h) * f - Math.sin(p.h) * w, y: p.y + Math.sin(p.h) * f + Math.cos(p.h) * w }
  })
  g.connectors.push({
    id: `${pocket.id}>${target}`, from: pocket.id, to: target, pts, level: pocket.levels?.at(-1) ?? pocket.level[1],
    speed: Math.sqrt((LATERAL_ACCEL * width) / 2), control: { kind: 'yield' },
  })
  return { metres: U }
}

const design = (kind: 'median' | 'restricted') => (ctx: Context): Result => {
  const { graph, net, demand, land } = ctx
  const j = mainJunction(junctionsOf(graph, net, demand))
  if (!j) return { no: 'There is no junction of three or more legs on one level here.' }
  if (kind === 'median' && !j.signal) return { no: 'Median U-turns shorten a signal cycle, and there is no signal here.' }
  const volume = (l: Leg) => demand.volumes[l.name] ?? 0
  const roads = crossRoads(j, graph, volume)
  if (!roads) return { no: 'It needs two roads that cross at four legs.' }
  const [major, minor] = roads
  if (!major.every((l) => l.in && l.out) || !minor.some((l) => l.in)) return { no: 'The main road must run both ways.' }
  if (kind === 'restricted') {
    const share = minor.reduce((t, l) => t + volume(l), 0) / Math.max(1, major.reduce((t, l) => t + volume(l), 0))
    if (share > 0.6) return { no: 'The side street is too busy: it carries more than 60% of the main road’s traffic, and all of its through traffic would have to turn around.' }
  }

  const g = structuredClone(graph)
  const minorIn = new Set(minor.flatMap((l) => l.in?.lanes.map((q) => q.id) ?? []))
  const banned = new Set(j.conns.filter((c) => {
    const t = turnOf(c)
    return kind === 'median' ? t > TURN : minorIn.has(c.from) && t > -TURN
  }).map((c) => c.id))
  if (!banned.size) return { no: 'There are no turns here for it to move.' }
  for (const l of kind === 'restricted' ? minor : []) {
    if (l.in && !j.conns.some((c) => !banned.has(c.id) && l.in!.lanes.some((q) => q.id === c.from))) return { no: `Traffic from ${l.name} cannot turn right.` }
  }
  g.connectors = g.connectors.filter((c) => !banned.has(c.id))
  dropDead(g, j.in.flatMap((r) => r.lanes.map((l) => l.id)))
  let metres = 0
  for (const leg of major) {
    const r = addUturn(g, leg, j)
    if ('no' in r) return { no: `It does not fit: ${r.no}.` }
    metres = Math.max(metres, r.metres)
  }
  if (!allServed(g, demand)) return { no: 'Some drivers would have no route.' }
  const reach = metres + 60
  const old = straysNear(graph, j.at, reach)
  if ([...straysNear(g, j.at, reach)].some((k) => !old.has(k))) return { no: 'It does not fit: the U-turns would run into other roads.' }
  if (hitsBuilding(g, graph, land)) return { no: 'A mapped building is where the road would have to widen for the U-turns.' }
  const timed = j.signal ? resignal(g, j.signal, demand).graph : g
  return {
    graph: timed,
    notes: [
      kind === 'median'
        ? `No left turns at the junction. Drivers go past it, make a U-turn ${feet(metres)} ft along ${name(major)}, and turn right.`
        : `Traffic from ${name(minor)} may only turn right, then makes a U-turn ${feet(metres)} ft along ${name(major)}.`,
      'U-turns yield to oncoming traffic.',
      ...(j.signal ? ['The signal gets fewer phases and new green times.'] : []),
      landNote(j.at, reach, land),
    ],
  }
}
const name = (legs: Leg[]) => [...new Set(legs.map((l) => l.name.replace(/, [a-z]+$/, '')))].join(' and ')

export const medianUturn = design('median')
export const restrictedCrossing = design('restricted')
