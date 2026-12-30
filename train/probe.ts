import { buildNetwork } from '../src/core/network'
import { runOnce } from '../src/sim/batch'
import { scaled } from '../src/sim/carry'
import { places, think } from './sites'
const [k, n] = [+process.argv[2], +process.argv[3]]
let i = 0
for (const p of places(process.argv[4].split(','))) {
  if (i++ % n !== k) continue
  const d = scaled(p.demand, 70)
  const run = (g: typeof p.fixed) => { const net = buildNetwork(g); const t = performance.now(); const r = [1, 2].map((s) => runOnce(net, d, s)); return `${((r[0].delay + r[1].delay) / 2).toFixed(1)}${r.some((q) => q.clashes) ? 'C' : ''}${r.some((q) => q.frozen) ? 'F' : ''} (${((performance.now() - t) / 2000).toFixed(1)}s)` }
  console.log(p.id, p.signals, 'today', run(p.today), 'retimed', run(p.fixed), 'rule', run(think(p.fixed, 'rule')))
}
