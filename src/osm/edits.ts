import type { BuiltSite } from './assemble'
import type { Source } from './roads'
import type { Control, Rule, SiteLane, SiteModel } from './site'

/** Corrections by the user. Kept apart from the map data so they survive a boundary change. */
export interface Edits {
  lanes: Record<string, SiteLane[]>
  rules: Record<string, Rule>
  controls: Record<string, Control>
}
export const noEdits: Edits = { lanes: {}, rules: {}, controls: {} }
export const countEdits = (e: Edits) => Object.keys(e.lanes).length + Object.keys(e.rules).length + Object.keys(e.controls).length

export function applyEdits(model: SiteModel, e: Edits): SiteModel {
  const roads = new Map(model.roads)
  for (const j of model.junctions) {
    for (const id of j.in) {
      let r = roads.get(id)!
      const lanes = e.lanes[id]
        ?.map((l) => ({ ...l, to: l.to.filter((t) => j.out.includes(t)) }))
      if (lanes?.some((l) => l.to.length)) r = { ...r, lanes: lanes.filter((l) => l.to.length), laneSrc: 'edited', turnSrc: 'edited' }
      if (e.rules[id]) r = { ...r, rule: { v: e.rules[id], src: 'edited' } }
      roads.set(id, r)
    }
  }
  return {
    ...model,
    roads,
    junctions: model.junctions.map((j) => (e.controls[j.id] ? { ...j, control: { v: e.controls[j.id], src: 'edited' } } : j)),
  }
}

export interface Confidence { level: 'High' | 'Medium' | 'Low'; score: number; reasons: string[] }

/** How much of the layout comes from map data rather than assumption. */
export function confidence({ model, issues }: Pick<BuiltSite, 'model' | 'issues'>): Confidence {
  const into = model.junctions.flatMap((j) => j.in.map((id) => ({ j, r: model.roads.get(id)! })))
  const known = (s: Source) => s !== 'assumed'
  const share = (list: boolean[]) => (list.length ? list.filter(Boolean).length / list.length : 1)
  const lanes = into.map(({ r }) => known(r.laneSrc))
  // Movements only matter where a lane could plausibly lead somewhere else.
  const choice = into.filter(({ j, r }) => (j.moves[r.id]?.length ?? 0) > 1 && r.lanes.length > 1).map(({ r }) => known(r.turnSrc))
  const control = model.junctions.filter((j) => j.in.length > 1).map((j) =>
    known(j.control.src) && (j.control.v === 'signal' || j.in.some((id) => known(model.roads.get(id)!.rule.src))))
  const speeds = into.map(({ r }) => known(r.speed.src))
  const score = Math.max(0, 0.4 * share(lanes) + 0.25 * share(choice) + 0.25 * share(control) + 0.1 * share(speeds) - 0.2 * Math.min(2, issues.length))
  const of = (list: boolean[]) => `${list.filter(Boolean).length} of ${list.length}`
  const reasons = [
    `Lane counts known on ${of(lanes)} approaches.`,
    ...(choice.length ? [`Turn lanes marked on ${of(choice)} multi-lane approaches.`] : []),
    ...(control.length ? [`Traffic control known at ${of(control)} ${control.length === 1 ? 'junction' : 'junctions'}.`] : []),
    `Speed limits known on ${of(speeds)} approaches.`,
    ...issues,
  ]
  return { level: score >= 0.75 ? 'High' : score >= 0.5 ? 'Medium' : 'Low', score, reasons }
}

export function siteTitle(model: SiteModel): string {
  const names = new Map<string, number>()
  for (const r of model.roads.values()) {
    if (r.leg && !/^(Ramp|Unnamed road)$/.test(r.name)) {
      // "North Damen Avenue" and "South Damen Avenue" are one street.
      const short = r.name.replace(/^(North|South|East|West) (?=\S+ \S)(?!(Street|Avenue|Road|Boulevard|Drive)\b)/, '')
      names.set(short, (names.get(short) ?? 0) + r.lanes.length)
    }
  }
  const top = [...names].sort((a, b) => b[1] - a[1]).map(([n]) => n)
  return top.length ? top.slice(0, 3).join(' & ') : 'Unnamed junction'
}
