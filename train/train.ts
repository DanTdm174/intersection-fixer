/**
 * Trains the signal policy in the app's own simulator, by evolution strategies: a form of reinforcement learning that
 * nudges the weights towards random changes that cut delay. Run: npm run train -- <output folder> <minutes>
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import type { LaneGraph } from '../src/core/graph'
import { buildNetwork, type Network } from '../src/core/network'
import { FEATURES, RULE, WEIGHTS } from '../src/sim/brain'
import { Watch } from '../src/sim/batch'
import { scaled } from '../src/sim/carry'
import { makeArrivals, type DemandSpec } from '../src/sim/demand'
import { Sim } from '../src/sim/sim'
import { places, think } from './sites'

const TRAIN = ['first', 'third', 'fifth']
const CHECK = ['fourth']
const PAIRS = 16
const EPISODES = 10
const SIGMA = 0.12
const RATE = 0.04
const [WARM, END] = [120, 720] // s
const MOST = { train: 90, check: 220 } // lanes and turns; bigger sites would take most of the time

interface Job { n: number; set: 'train' | 'check'; site: number; seed: number; load: number; weights: number[] }

/** Lower is better: the logarithm of delay, so that every site counts alike, plus a fine for lock-ups. */
function cost(net: Network, demand: DemandSpec, j: Job): number {
  const sim = new Sim(net, makeArrivals(scaled(demand, j.load), j.seed, END), { warmup: WARM, weights: j.weights })
  const watch = new Watch(sim)
  for (let t = 10; t <= END; t += 10) {
    sim.run(t)
    watch.look()
  }
  return Math.log(sim.metrics().meanDelay + 2) + (watch.frozen.size ? 1 : 0)
}

type Sites = Record<'train' | 'check', { graph: LaneGraph; demand: DemandSpec }[]>

if (!isMainThread) {
  const load = (k: 'train' | 'check') => (workerData as Sites)[k].map((s) => ({ net: buildNetwork(s.graph), demand: s.demand }))
  const ready = { train: load('train'), check: load('check') }
  parentPort!.on('message', (j: Job) => {
    const s = ready[j.set][j.site]
    parentPort!.postMessage({ n: j.n, cost: cost(s.net, s.demand, j) })
  })
} else {
  const [out, minutes] = [process.argv[2], +process.argv[3]]
  mkdirSync(out, { recursive: true })
  let state = 12345
  const rand = () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const normal = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand())

  const small = (sets: string[], most: number) => [...places(sets)].filter((p) => p.fixed.lanes.length + p.fixed.connectors.length < most)
    .map((p) => ({ graph: think(p.fixed, 'learned'), demand: p.demand }))
  const sites: Sites = { train: small(TRAIN, MOST.train), check: small(CHECK, MOST.check) }
  const [train, check] = [sites.train.length, sites.check.length]
  const crew = Array.from({ length: availableParallelism() }, () => new Worker(new URL(import.meta.url), { workerData: sites }))
  console.log(`${train} sites to learn from, ${check} to choose by, ${WEIGHTS} weights`)

  const runAll = (jobs: Omit<Job, 'n'>[]) => new Promise<number[]>((ok) => {
    const got: number[] = []
    let [sent, back] = [0, 0]
    for (const w of crew) {
      w.removeAllListeners('message')
      const give = () => { if (sent < jobs.length) w.postMessage({ ...jobs[sent], n: sent++ }) }
      w.on('message', (m: { n: number; cost: number }) => {
        got[m.n] = m.cost
        if (++back === jobs.length) ok(got)
        else give()
      })
      give()
    }
  })
  const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length
  const judge = async (weights: number[]) => mean(await runAll(Array.from({ length: check * 2 }, (_, i) => ({ set: 'check' as const, site: i % check, seed: 5001 + i, load: i < check ? 60 : 90, weights }))))

  // Start from the plain rule, with small random hidden units that do nothing yet.
  let w = RULE.map((v, i) => (i < FEATURES || (i - FEATURES) % (FEATURES + 1) === 0 ? v : normal() * 0.5))
  const t1 = Date.now()
  const rule = await judge(RULE)
  console.log(`one check takes ${((Date.now() - t1) / 1000).toFixed(1)} s`)
  let best = { cost: rule, step: 0 }
  console.log(`rule ${rule.toFixed(4)}`)
  const [m, v] = [w.map(() => 0), w.map(() => 0)]
  const log: { step: number; check: number }[] = [{ step: 0, check: rule }]
  const t0 = Date.now()
  for (let step = 1; Date.now() - t0 < minutes * 60000; step++) {
    const tries = Array.from({ length: PAIRS }, () => w.map(normal))
    const trips = Array.from({ length: EPISODES }, () => ({ set: 'train' as const, site: Math.floor(rand() * train), seed: 10000 + Math.floor(rand() * 1e6), load: 35 + rand() * 75 }))
    const jobs = tries.flatMap((e) => [1, -1].flatMap((sign) => { const weights = w.map((x, i) => x + sign * SIGMA * e[i]); return trips.map((t) => ({ ...t, weights })) }))
    const costs = await runAll(jobs)
    const gain = tries.map((_, p) => mean(trips.map((_, k) => costs[(p * 2 + 1) * EPISODES + k] - costs[p * 2 * EPISODES + k])))
    const spread = Math.sqrt(mean(gain.map((g) => g * g))) || 1
    const rate = RATE * Math.max(0.15, 1 - (Date.now() - t0) / (minutes * 60000))
    w = w.map((x, i) => {
      const g = mean(gain.map((q, p) => (q / spread) * tries[p][i]))
      m[i] = 0.9 * m[i] + 0.1 * g
      v[i] = 0.99 * v[i] + 0.01 * g * g
      return x + (rate * (m[i] / (1 - 0.9 ** step))) / (Math.sqrt(v[i] / (1 - 0.99 ** step)) + 1e-8)
    })
    if (step === 1) console.log(`one step takes ${((Date.now() - t0) / 1000).toFixed(1)} s`)
    if (step % 10) continue
    const c = await judge(w)
    log.push({ step, check: c })
    if (c < best.cost) {
      best = { cost: c, step }
      writeFileSync(`${out}/brain.json`, JSON.stringify({ step, weights: w.map((x) => +x.toFixed(4)) }))
    }
    writeFileSync(`${out}/log.json`, JSON.stringify(log))
    console.log(`step ${step} ${((Date.now() - t0) / 60000).toFixed(1)} min check ${c.toFixed(4)} (rule ${rule.toFixed(4)}, best ${best.cost.toFixed(4)} at ${best.step})`)
  }
  for (const q of crew) void q.terminate()
}
