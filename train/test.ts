/** Compares today's signal, the retimed one, the plain sensor rule and the trained policy on junctions kept out of training. */
import { buildNetwork } from '../src/core/network'
import { runOnce } from '../src/sim/batch'
import { carries, scaled } from '../src/sim/carry'
import { places, think } from './sites'

const [k, n, sets, seeds] = [+process.argv[2], +process.argv[3], process.argv[4].split(','), +process.argv[5]]
let i = 0
for (const p of places(sets)) {
  if (i++ % n !== k) continue
  const d = scaled(p.demand, carries(buildNetwork(p.today), p.demand) ?? 40)
  const run = (g: typeof p.fixed) => {
    const net = buildNetwork(g)
    const r = Array.from({ length: seeds }, (_, s) => runOnce(net, d, s + 1))
    const sum = (f: (q: (typeof r)[number]) => number) => r.reduce((t, q) => t + f(q), 0) / seeds
    return { delay: +sum((q) => q.delay).toFixed(2), near: +sum((q) => q.near).toFixed(1), clash: +sum((q) => q.clashes).toFixed(1), frozen: +sum((q) => q.frozen).toFixed(1) }
  }
  console.log(JSON.stringify({ id: p.id, today: run(p.today), fixed: run(p.fixed), rule: run(think(p.fixed, 'rule')), learned: run(think(p.fixed, 'learned')) }))
}
