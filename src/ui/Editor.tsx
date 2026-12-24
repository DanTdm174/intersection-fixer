import { wrap } from '../core/geometry'
import type { BuiltSite } from '../osm/assemble'
import type { Edits } from '../osm/edits'
import type { Source } from '../osm/roads'
import { turnAngle, type Control, type Rule, type SiteJunction, type SiteLane, type SiteRoad } from '../osm/site'

const FT = 3.28084
const TAG: Record<Source, [string, string]> = {
  osm: ['From map', 'bg-black/6'], assumed: ['Assumed', 'bg-[#fbe6cf] text-[#7a3f00]'], edited: ['Edited', 'bg-[#dbe7fa] text-[#1c4688]'],
}
export function Tag({ src }: { src: Source }) {
  return <span className={`shrink-0 rounded px-1.5 pt-0.5 text-[13px] ${TAG[src][1]}`}>{TAG[src][0]}</span>
}

export const roadLabel = (r: SiteRoad, site: BuiltSite): string => {
  if (r.leg) return r.leg
  const j = site.model.junctions.find((q) => q.id === r.from)
  const near = j?.in.concat(j.out).map((id) => site.model.roads.get(id)!).find((q) => q.name !== r.name && q.name !== 'Ramp')
  return near ? `${r.name}, from ${near.name}` : r.name
}
export const junctionLabel = (j: SiteJunction, site: BuiltSite) => {
  const names = [...new Set([...j.in, ...j.out].map((id) => site.model.roads.get(id)!.name))]
  return names.slice(0, 3).join(' & ')
}

function Arrow({ turn }: { turn: number }) {
  const t = Math.abs(turn) < 0.35 ? 0 : -turn
  const [x, y] = [10 + Math.sin(t) * 7, 10 - Math.cos(t) * 7]
  const tip = (a: number) => `${x - Math.sin(t + a) * 4.5},${y + Math.cos(t + a) * 4.5}`
  return (
    <svg viewBox="0 0 20 20" className="size-5 fill-none stroke-current" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={`M10 18V10L${x},${y}M${tip(0.6)}L${x},${y}L${tip(-0.6)}`} />
    </svg>
  )
}

const field = 'h-10 rounded-md border border-ink/25 bg-white px-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sign'
const RULES: [Rule, string][] = [['free', 'Has right of way'], ['yield', 'Yields'], ['stop', 'Stops']]

interface Props {
  site: BuiltSite
  junction: SiteJunction
  selected?: string
  edits: Edits
  onSelect: (road: string | undefined) => void
  onEdit: (e: Edits) => void
}

export function JunctionEditor({ site, junction: j, selected, edits, onSelect, onEdit }: Props) {
  const signal = j.control.v === 'signal'
  const setControl = (v: Control) => {
    // Without the signal, start from an all-way stop; each approach can then be changed.
    const rules = v === 'signs' && signal ? Object.fromEntries(j.in.map((id) => [id, 'stop' as Rule])) : {}
    onEdit({ ...edits, controls: { ...edits.controls, [j.id]: v }, rules: { ...edits.rules, ...rules } })
  }
  return (
    <div className="flex flex-col gap-3">
      <div>
        <div className="mb-1 flex items-center justify-between text-sm"><label htmlFor="control" className="font-semibold">Traffic control</label><Tag src={j.control.src} /></div>
        <select id="control" className={`${field} w-full`} value={j.control.v} onChange={(e) => setControl(e.target.value as Control)}>
          <option value="signal">Traffic signal</option>
          <option value="signs">Signs or right of way</option>
        </select>
        {signal && <p className="mt-1 text-sm text-ink/75">Signal timing is assumed. OpenStreetMap does not record it.</p>}
      </div>
      <div>
        <h3 className="mb-1 text-sm font-semibold">Approaches</h3>
        <ul className="flex flex-col gap-1">
          {j.in.map((id) => {
            const r = site.model.roads.get(id)!
            const open = id === selected
            return (
              <li key={id} className={`rounded-md ${open ? 'bg-sign/8' : ''}`}>
                <button aria-expanded={open} onClick={() => onSelect(open ? undefined : id)} className="flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-left hover:bg-black/4 focus-visible:outline-2 focus-visible:outline-sign">
                  <span className={open ? 'font-semibold' : ''}>{roadLabel(r, site)}<span className="block text-sm font-normal text-ink/75">{r.lanes.length} {r.lanes.length === 1 ? 'lane' : 'lanes'}</span></span>
                  <Tag src={r.laneSrc} />
                </button>
                {open && <Approach site={site} j={j} r={r} signal={signal} edits={edits} onEdit={onEdit} />}
              </li>
            )
          })}
        </ul>
      </div>
    </div>
  )
}

function Approach({ site, j, r, signal, edits, onEdit }: { site: BuiltSite; j: SiteJunction; r: SiteRoad; signal: boolean; edits: Edits; onEdit: (e: Edits) => void }) {
  // Everywhere this approach could go, left to right, except straight back.
  const dests = j.out
    .map((id) => ({ id, road: site.model.roads.get(id)!, turn: wrap(turnAngle(r, site.model.roads.get(id)!)) }))
    .filter((d) => j.moves[r.id].includes(d.id) || r.lanes.some((l) => l.to.includes(d.id)) || (Math.abs(d.turn) < 2.6 && d.road.leg !== (r.leg ?? '')))
    .sort((a, b) => b.turn - a.turn)
  const save = (lanes: SiteLane[]) => onEdit({ ...edits, lanes: { ...edits.lanes, [r.id]: lanes } })
  const change = (i: number, next: SiteLane) => save(r.lanes.map((l, k) => (k === i ? next : l)))
  const full = r.lanes.filter((l) => !l.pocket).length
  const button = 'h-10 rounded-md border border-ink/25 bg-white px-3 text-sm hover:bg-black/4 disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-sign'
  return (
    <div className="flex flex-col gap-3 px-3 pb-3">
      <div>
        <div className="mb-1 flex items-center justify-between text-sm"><span>Lanes, left to right</span><Tag src={r.turnSrc} /></div>
        <ol className="flex flex-col gap-1.5">
          {r.lanes.map((l, i) => (
            <li key={i} className="flex flex-wrap items-center gap-1.5 rounded-md bg-white p-1.5">
              <span className="w-4 text-center text-sm tabular-nums">{i + 1}</span>
              {dests.map((d) => {
                const on = l.to.includes(d.id)
                const name = `Lane ${i + 1} to ${roadLabel(d.road, site)}`
                return (
                  <button key={d.id} aria-pressed={on} aria-label={name} title={name} disabled={on && l.to.length === 1}
                    onClick={() => change(i, { ...l, to: dests.map((q) => q.id).filter((q) => (q === d.id ? !on : l.to.includes(q))) })}
                    className={`grid size-9 place-items-center rounded-md focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sign ${on ? 'bg-ink text-white' : 'border border-ink/25 text-ink/55 hover:bg-black/4'}`}>
                    <Arrow turn={d.turn} />
                  </button>
                )
              })}
              <span className="ml-auto flex items-center gap-1.5">
                <select aria-label={`Length of lane ${i + 1}`} className={`${field} h-9 text-sm`} value={l.pocket ? 'x' : ''} disabled={!l.pocket && full < 2}
                  onChange={(e) => change(i, { to: l.to, pocket: e.target.value === '' ? undefined : e.target.value === 'x' ? l.pocket : +e.target.value })}>
                  <option value="">Full</option>
                  {l.pocket && <option value="x">{Math.round(l.pocket * FT / 10) * 10} ft</option>}
                  {[150, 250, 400].map((ft) => <option key={ft} value={ft / FT}>{ft} ft</option>)}
                </select>
                <button aria-label={`Remove lane ${i + 1}`} title="Remove lane" disabled={r.lanes.length < 2 || (!l.pocket && full < 2)} onClick={() => save(r.lanes.filter((_, k) => k !== i))} className={`${button} h-9 px-2.5`}>×</button>
              </span>
            </li>
          ))}
        </ol>
        <div className="mt-1.5 flex gap-1.5">
          <button className={`${button} flex-1`} disabled={r.lanes.length > 7} onClick={() => save([{ to: [dests[0].id] }, ...r.lanes])}>Add on left</button>
          <button className={`${button} flex-1`} disabled={r.lanes.length > 7} onClick={() => save([...r.lanes, { to: [dests[dests.length - 1].id] }])}>Add on right</button>
        </div>
      </div>
      {!signal && (
        <div>
          <div className="mb-1 flex items-center justify-between text-sm"><label htmlFor="rule">At the junction</label><Tag src={r.rule.src} /></div>
          <select id="rule" className={`${field} w-full`} value={r.rule.v} onChange={(e) => onEdit({ ...edits, rules: { ...edits.rules, [r.id]: e.target.value as Rule } })}>
            {RULES.map(([v, name]) => <option key={v} value={v}>{name}</option>)}
          </select>
        </div>
      )}
    </div>
  )
}
