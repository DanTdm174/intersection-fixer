import { GraphBuilder, LANE_WIDTH as W, buildJunction, mph } from '../core/build'
import { curve, rad, type Vec } from '../core/geometry'
import type { LaneGraph } from '../core/graph'
import type { DemandSpec } from '../sim/demand'

/** Made-up test sites. Nothing here is measured from a real place. */
export interface Site {
  id: string
  name: string
  about: string
  graph: LaneGraph
  /** Assumed volumes, set to roughly 60% of what the site can carry. */
  demand: DemandSpec
}

const change = { yellow: 4, allRed: 1.5 }

const threeLeg = (): Site => ({
  id: 'three-leg',
  name: 'Three-leg, side-street stop',
  about: 'Two-lane main road. The side street stops; main-road left turns yield.',
  graph: buildJunction({
    legs: [
      { id: 'East', angle: 0, length: 220, speed: mph(35), in: [{ to: ['South', 'West'] }], out: 1 },
      { id: 'West', angle: 180, length: 220, speed: mph(35), in: [{ to: ['East', 'South'] }], out: 1 },
      { id: 'South', angle: 270, length: 180, speed: mph(30), in: [{ to: ['West', 'East'] }], out: 1 },
    ],
    control: (from, to) =>
      from === 'South' ? { kind: 'stop' } : from === 'East' && to === 'South' ? { kind: 'yield' } : { kind: 'free' },
  }),
  demand: {
    volumes: { East: 380, West: 380, South: 150 },
    turns: { East: { West: 85, South: 15 }, West: { East: 85, South: 15 }, South: { West: 50, East: 50 } },
  },
})

const fourLeg = (): Site => ({
  id: 'four-leg',
  name: 'Four-leg, signalized',
  about: 'Four-lane arterial crossing a two-lane street. Left turns have pockets and their own phase.',
  graph: buildJunction({
    legs: [
      { id: 'East', angle: 0, length: 240, speed: mph(40), in: [{ to: ['South'], pocket: 70 }, { to: ['West'] }, { to: ['West', 'North'] }], out: 2 },
      { id: 'North', angle: 90, length: 200, speed: mph(30), in: [{ to: ['East'], pocket: 60 }, { to: ['South', 'West'] }], out: 1 },
      { id: 'West', angle: 180, length: 240, speed: mph(40), in: [{ to: ['North'], pocket: 70 }, { to: ['East'] }, { to: ['East', 'South'] }], out: 2 },
      { id: 'South', angle: 270, length: 200, speed: mph(30), in: [{ to: ['West'], pocket: 60 }, { to: ['North', 'East'] }], out: 1 },
    ],
    control: () => ({ kind: 'signal', signal: 'main' }),
    phases: [
      { go: ['East>South', 'West>North'], green: 11, ...change },
      { go: ['East>West', 'East>North', 'West>East', 'West>South'], green: 30, ...change },
      { go: ['North>East', 'South>West'], green: 10, ...change },
      { go: ['North>South', 'North>West', 'South>North', 'South>East'], green: 18, ...change },
    ],
  }),
  demand: {
    volumes: { East: 610, West: 610, North: 200, South: 200 },
    turns: {
      East: { West: 74, North: 13, South: 13 }, West: { East: 74, South: 13, North: 13 },
      North: { South: 60, East: 20, West: 20 }, South: { North: 60, West: 20, East: 20 },
    },
  },
})

const fiveLeg = (): Site => ({
  id: 'five-leg',
  name: 'Skewed five-leg, signalized',
  about: 'Five legs at uneven angles. Each leg gets its own green, one after another.',
  graph: buildJunction({
    legs: [
      { id: 'East', angle: 4, length: 230, speed: mph(35), in: [{ to: ['Southwest', 'South'] }, { to: ['West', 'North'] }], out: 2 },
      { id: 'North', angle: 68, length: 200, speed: mph(30), in: [{ to: ['East', 'South', 'Southwest', 'West'] }], out: 1 },
      { id: 'West', angle: 157, length: 230, speed: mph(35), in: [{ to: ['North', 'East'] }, { to: ['East', 'South', 'Southwest'] }], out: 2 },
      { id: 'Southwest', angle: 213, length: 200, speed: mph(30), in: [{ to: ['West', 'North', 'East', 'South'] }], out: 1 },
      { id: 'South', angle: 281, length: 200, speed: mph(30), in: [{ to: ['Southwest', 'West', 'North', 'East'] }], out: 1 },
    ],
    control: () => ({ kind: 'signal', signal: 'main' }),
    phases: [
      { go: ['East>Southwest', 'East>South', 'East>West', 'East>North'], green: 20, yellow: 4, allRed: 2 },
      { go: ['North>East', 'North>South', 'North>Southwest', 'North>West'], green: 13, yellow: 4, allRed: 2 },
      { go: ['West>North', 'West>East', 'West>South', 'West>Southwest'], green: 20, yellow: 4, allRed: 2 },
      { go: ['Southwest>West', 'Southwest>North', 'Southwest>East', 'Southwest>South'], green: 13, yellow: 4, allRed: 2 },
      { go: ['South>Southwest', 'South>West', 'South>North', 'South>East'], green: 13, yellow: 4, allRed: 2 },
    ],
  }),
  demand: {
    volumes: { East: 265, West: 265, North: 80, Southwest: 80, South: 80 },
    turns: {
      East: { West: 60, Southwest: 15, South: 10, North: 15 },
      West: { East: 60, North: 15, South: 15, Southwest: 10 },
      North: { South: 40, Southwest: 25, East: 20, West: 15 },
      Southwest: { East: 40, North: 35, West: 10, South: 15 },
      South: { North: 50, West: 25, East: 15, Southwest: 10 },
    },
  },
})

/** Freeway passing under an arterial. Drawn as one half, then repeated turned by 180 degrees. */
const diamond = (): Site => {
  const b = new GraphBuilder()
  const X = 75 // ramp terminal offset from the freeway centreline
  const NEAR = 14 // stop-line setback on the arterial
  const art = mph(40)
  const ramp = mph(50)
  const fwy = mph(65)
  const sides = [
    { n: 'w', turn: 1, fwyIn: 'Freeway north', fwyOut: 'Freeway south', artIn: 'West', artOut: 'East' },
    { n: 'e', turn: -1, fwyIn: 'Freeway south', fwyOut: 'Freeway north', artIn: 'East', artOut: 'West' },
  ]
  for (const { n, turn, fwyIn, fwyOut, artIn, artOut } of sides) {
    const p = (x: number, y: number): Vec => ({ x: x * turn, y: y * turn })
    const line = (y: number, x0: number, x1: number) => [p(x0, y), p(x1, y)]
    // Heading down the freeway: inner lane, outer lane, then the lane shared with each ramp in turn.
    const fx = [-3 * W, -4 * W, -5 * W]
    b.lane(`${n}.fwy0`, [p(fx[0], 620), p(fx[0], -700)], fwy)
    b.lane(`${n}.fwy1`, [p(fx[1], 620), p(fx[1], -700)], fwy)
    const down = turn > 0 ? rad(-90) : rad(90)
    const s = (x0: number, y0: number, x1: number, y1: number) =>
      curve({ ...p(x0, y0), h: down }, { ...p(x1, y1), h: down }, 5)
    b.lane(`${n}.off`, [p(fx[2], 580), ...s(fx[2], 340, -X, 110), p(-X, NEAR + 5)], ramp, [0, 1])
    b.lane(`${n}.offRight`, [p(-X - W, 90), p(-X - W, NEAR + 5)], ramp, [0.8, 1])
    b.lane(`${n}.on`, [p(-X, -NEAR - 5), ...s(-X, -90, fx[2], -330), p(fx[2], -600)], ramp, [1, 0])
    // Heading along the arterial: approach, link across the bridge, exit.
    for (const i of [0, 1]) {
      const y = -(i + 1) * W
      b.lane(`${n}.app${i}`, line(y, -340, -X - NEAR), art, 1)
      b.lane(`${n}.link${i}`, line(y, -X + NEAR, X - NEAR), art, 1)
      b.lane(`${n}.exit${i}`, line(y, X + NEAR, 340), art, 1)
    }
    b.lane(`${n}.pocket`, line(0, 6, X - NEAR), art, 1)
    b.beside(`${n}.fwy0`, `${n}.fwy1`, `${n}.off`)
    b.beside(`${n}.fwy1`, `${n}.on`)
    // Both ramps sit to the right of the outer lane, at different points along it.
    b.graph.lanes.find((l) => l.id === `${n}.fwy1`)!.right = `${n}.off`
    b.beside(`${n}.off`, `${n}.offRight`)
    b.beside(`${n}.app0`, `${n}.app1`)
    b.beside(`${n}.pocket`, `${n}.link0`, `${n}.link1`)
    b.beside(`${n}.exit0`, `${n}.exit1`)
    b.graph.entries[fwyIn] = [`${n}.fwy0`, `${n}.fwy1`]
    b.graph.exits[fwyOut] = [`${n}.fwy0`, `${n}.fwy1`]
    b.graph.entries[artIn] = [`${n}.app0`, `${n}.app1`]
    b.graph.exits[artOut] = [`${n}.exit0`, `${n}.exit1`]
  }
  for (const { n } of sides) {
    const o = n === 'w' ? 'e' : 'w' // traffic crossing the other way
    const control = { kind: 'signal', signal: n } as const
    const c = (from: string, to: string) => b.connect(from, to, control).id
    const ahead = [c(`${n}.app0`, `${n}.link0`), c(`${n}.app1`, `${n}.link1`)]
    const right = c(`${n}.app1`, `${n}.on`)
    const back = [c(`${o}.link0`, `${o}.exit0`), c(`${o}.link1`, `${o}.exit1`)]
    const left = c(`${o}.pocket`, `${n}.on`)
    const off = [c(`${n}.off`, `${n}.link0`), c(`${n}.offRight`, `${o}.exit1`)]
    b.graph.signals.push({
      id: n,
      offset: 0,
      phases: [
        { go: [...ahead, right, ...back], green: 26, ...change },
        { go: [left, ...back], green: 13, ...change },
        { go: off, green: 15, ...change },
      ],
    })
  }
  return {
    id: 'diamond',
    name: 'Overpass with ramps',
    about: 'Diamond interchange. The freeway runs below; ramps meet the arterial at two signals.',
    graph: b.graph,
    demand: {
      volumes: { West: 600, East: 600, 'Freeway north': 1700, 'Freeway south': 1700 },
      turns: {
        West: { East: 60, 'Freeway south': 20, 'Freeway north': 20 },
        East: { West: 60, 'Freeway north': 20, 'Freeway south': 20 },
        'Freeway north': { 'Freeway south': 86, East: 7, West: 7 },
        'Freeway south': { 'Freeway north': 86, East: 7, West: 7 },
      },
    },
  }
}

export const sites: Site[] = [threeLeg(), fourLeg(), fiveLeg(), diamond()]
