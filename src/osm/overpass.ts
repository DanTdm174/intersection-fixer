import { CLASSES, type OsmData, type OsmElement } from './roads'

/** Public Overpass servers, tried in turn. */
const HOSTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
]
export const LOAD_RADIUS = 700 // m around the click
const BUILDING_RADIUS = 160 // m, for checking whether a redesign fits
const REUSE = 150 // a saved copy this close to the click covers it
const KEEP_DAYS = 30
const KEEP_MAX = 40
const TRIES = 7
const TIMEOUT = 30_000

export class Busy extends Error {}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((done, fail) => {
    const t = setTimeout(done, ms)
    signal?.addEventListener('abort', () => { clearTimeout(t); fail(signal.reason) }, { once: true })
  })

export interface Deps { fetch: typeof fetch; sleep: typeof sleep }
const real: Deps = { fetch: (...a) => fetch(...a), sleep }

let lane: Promise<unknown> = Promise.resolve()

/** Runs one Overpass query at a time, moving to another server and waiting longer after each failure. */
export function overpass(query: string, opts: { signal?: AbortSignal; onRetry?: (n: number, of: number) => void; deps?: Deps } = {}): Promise<OsmElement[]> {
  const { signal, onRetry, deps = real } = opts
  const job = async () => {
    for (let i = 0; i < TRIES; i++) {
      signal?.throwIfAborted()
      if (i) onRetry?.(i + 1, TRIES)
      let wait = Math.min(12_000, 800 * 2 ** i)
      try {
        const limit = AbortSignal.timeout(TIMEOUT)
        const res = await deps.fetch(HOSTS[i % HOSTS.length], {
          method: 'POST',
          body: new URLSearchParams({ data: query }),
          signal: signal ? AbortSignal.any([signal, limit]) : limit,
        })
        if (res.ok) {
          const body = (await res.json()) as { elements?: OsmElement[]; remark?: string }
          // A timed-out query still answers 200, with partial data and a remark.
          if (body.elements && !/error|timed out/i.test(body.remark ?? '')) return body.elements
        } else if (res.status === 400) throw new Error('OpenStreetMap rejected the request.')
        else {
          const after = Number(res.headers.get('Retry-After'))
          // The next server is a different one, so only honour long waits when we come back round.
          if (after > 0 && i >= HOSTS.length - 1) wait = Math.min(60_000, after * 1000)
        }
      } catch (e) {
        if (signal?.aborted) throw signal.reason
        if (e instanceof Error && e.message.startsWith('OpenStreetMap rejected')) throw e
      }
      if (i < TRIES - 1) await deps.sleep(wait, signal)
    }
    throw new Busy('OpenStreetMap servers are too busy right now. Try again in a minute, or open a saved place.')
  }
  const run = lane.then(job, job)
  lane = run.catch(() => undefined)
  return run
}

export const roadQuery = (lat: number, lon: number) =>
  `[out:json][timeout:25];way(around:${LOAD_RADIUS},${lat.toFixed(5)},${lon.toFixed(5)})[highway~"^(${CLASSES.join('|')})$"]->.w;` +
  '.w out body qt;node(w.w);out body qt;relation(bw.w)[type=restriction];out body qt;' +
  `way(around:${BUILDING_RADIUS},${lat.toFixed(5)},${lon.toFixed(5)})[building];out tags geom qt;`

// ---- saved copies, in the browser's IndexedDB; everything still works if that is unavailable

const store = <T>(mode: IDBTransactionMode, act: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> =>
  new Promise((done) => {
    try {
      const open = indexedDB.open('intersection-fixer', 1)
      open.onupgradeneeded = () => open.result.createObjectStore('areas')
      open.onerror = () => done(undefined)
      open.onsuccess = () => {
        try {
          const req = act(open.result.transaction('areas', mode).objectStore('areas'))
          req.onsuccess = () => done(req.result)
          req.onerror = () => done(undefined)
        } catch { done(undefined) }
      }
    } catch { done(undefined) }
  })

const metres = (a: [number, number], b: [number, number]) =>
  Math.hypot((a[0] - b[0]) * 111_320, (a[1] - b[1]) * 111_320 * Math.cos((a[0] * Math.PI) / 180))
const ageDays = (key: string) => (Date.now() - Number(key.split('|')[2])) / 86_400_000

/** Pick the nearest saved area that covers a point and is not stale. Keys are "lat|lon|time". */
export function pickSaved(keys: string[], at: [number, number]): string | undefined {
  return keys
    .filter((k) => ageDays(k) < KEEP_DAYS)
    .map((k) => ({ k, d: metres(at, k.split('|').slice(0, 2).map(Number) as [number, number]) }))
    .filter(({ d }) => d < REUSE)
    .sort((a, b) => a.d - b.d)[0]?.k
}

export async function loadRoads(lat: number, lon: number, opts: { signal?: AbortSignal; onRetry?: (n: number, of: number) => void; fresh?: boolean } = {}): Promise<OsmData> {
  const keys = ((await store('readonly', (s) => s.getAllKeys())) ?? []) as string[]
  const saved = opts.fresh ? undefined : pickSaved(keys, [lat, lon])
  if (saved) {
    const data = await store<OsmData>('readonly', (s) => s.get(saved))
    if (data) return data
  }
  if (globalThis.navigator?.onLine === false) throw new Busy('You are offline. The saved places still work.')
  const elements = await overpass(roadQuery(lat, lon), opts)
  const now = new Date()
  const data: OsmData = { center: [lat, lon], elements, buildings: { at: [lat, lon], r: BUILDING_RADIUS }, fetched: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}` }
  if (elements.length) {
    const old = [...keys].sort((a, b) => ageDays(b) - ageDays(a))
    for (const k of old) if (ageDays(k) >= KEEP_DAYS || old.length - old.indexOf(k) >= KEEP_MAX) await store('readwrite', (s) => s.delete(k))
    await store('readwrite', (s) => s.put(data, `${lat}|${lon}|${Date.now()}`))
  }
  return data
}
