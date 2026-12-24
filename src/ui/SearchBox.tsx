import { useRef, useState } from 'react'
import { search, type Place } from '../osm/search'

export function SearchBox({ onPlace }: { onPlace: (p: Place) => void }) {
  const [q, setQ] = useState('')
  const [state, setState] = useState<{ busy?: boolean; error?: string; list?: Place[] }>({})
  const running = useRef<AbortController>(null)
  const go = async () => {
    if (!q.trim()) return
    running.current?.abort()
    const mine = (running.current = new AbortController())
    setState({ busy: true })
    try {
      const list = await search(q.trim(), mine.signal)
      if (mine.signal.aborted) return
      if (list.length === 1) onPlace(list[0])
      setState(list.length === 1 ? {} : list.length ? { list } : { error: 'Nothing found in the US. Try a city, or two streets and a city.' })
    } catch (e) {
      if (!mine.signal.aborted) setState({ error: e instanceof TypeError ? 'Search could not be reached. You can still click the map.' : (e as Error).message })
    }
  }
  return (
    <div>
      <form role="search" className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void go() }}>
        <label className="min-w-0 flex-1">
          <span className="mb-1 block text-sm font-semibold">Find a junction</span>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Elm St & 5th Ave, Dayton OH" enterKeyHint="search" className="h-10 w-full rounded-md border border-ink/25 px-3 text-base placeholder:text-ink/55 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sign" />
        </label>
        <button disabled={state.busy} className="h-10 self-end rounded-md bg-sign px-4 font-semibold text-white hover:bg-sign-dark disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sign">{state.busy ? 'Searching' : 'Search'}</button>
      </form>
      <div aria-live="polite">
        {state.error && <p className="mt-2 text-sm text-[#a3271c]">{state.error}</p>}
        {state.list && (
          <ul className="mt-2 flex flex-col">
            {state.list.map((p, i) => (
              <li key={i}><button className="w-full rounded-md px-3 py-2 text-left text-sm hover:bg-black/4 focus-visible:outline-2 focus-visible:outline-sign" onClick={() => { setState({}); onPlace(p) }}>{p.name}</button></li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
