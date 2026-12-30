import type { LaneGraph } from '../core/graph'
import { buildNetwork } from '../core/network'
import { work, type Job, type Reply } from '../sim/batch'
import { carriesAt } from '../sim/carry'
import type { DemandSpec } from '../sim/demand'
import { redesigns, type Design, type Refusal } from './index'
import type { Land } from './layout'

export type Task =
  | { kind: 'design'; graph: LaneGraph; demand: DemandSpec; land?: Land }
  | ({ kind: 'run' } & Job)
  | { kind: 'carry'; graph: LaneGraph; demand: DemandSpec; percent: number }
export type Answer =
  | { kind: 'designs'; designs: Design[]; refused: Refusal[] }
  | ({ kind: 'run' } & Reply)
  | { kind: 'carry'; percent: number; ok: boolean }
  | { kind: 'done' }
  | { kind: 'failed'; message: string }

/** Does one task, handing back results as they come. Runs in a worker, or on the page if workers are blocked. */
export function* answer(t: Task): Generator<Answer> {
  if (t.kind === 'design') yield { kind: 'designs', ...redesigns({ graph: t.graph, demand: t.demand, land: t.land, net: buildNetwork(t.graph) }) }
  else if (t.kind === 'carry') yield { kind: 'carry', percent: t.percent, ok: carriesAt(buildNetwork(t.graph), t.demand, t.percent) }
  else for (const r of work(t)) yield { kind: 'run', ...r }
  yield { kind: 'done' }
}
