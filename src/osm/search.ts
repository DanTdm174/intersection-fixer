import { overpass } from './overpass'

export interface Place { name: string; lat: number; lon: number; exact: boolean }

/** Rough boxes: contiguous states, Alaska, Hawaii, Puerto Rico. */
const US = [[24.4, -125, 49.4, -66.9], [51, -180, 71.5, -129.9], [18.8, -160.4, 22.4, -154.7], [17.8, -67.4, 18.6, -65.2]]
export const inUS = (lat: number, lon: number) => US.some(([s, w, n, e]) => lat >= s && lat <= n && lon >= w && lon <= e)

const WORDS: Record<string, string> = {
  st: 'Street', ave: 'Avenue', av: 'Avenue', blvd: 'Boulevard', rd: 'Road', dr: 'Drive', ln: 'Lane', hwy: 'Highway', pkwy: 'Parkway',
  pl: 'Place', ct: 'Court', expy: 'Expressway', ter: 'Terrace', n: 'North', s: 'South', e: 'East', w: 'West',
}
/** "Van Nuys Blvd" -> "Van Nuys Boulevard", as OpenStreetMap spells it. A leading St stays (St Louis). */
export const spellOut = (s: string) =>
  s.trim().split(/\s+/).map((w, i) => {
    const key = w.toLowerCase().replace(/\.$/, '')
    return i === 0 && key === 'st' ? w : WORDS[key] ?? w
  }).join(' ')

/** "A & B, City" -> the two streets and where to look. */
export function parseCrossing(q: string): { a: string; b: string; where: string } | undefined {
  const [streets, ...rest] = q.split(',')
  const m = /^(.+?)\s*(?:&|\band\b|\bat\b|@)\s*(.+)$/i.exec(streets.trim())
  const where = rest.join(',').trim()
  return m && where ? { a: spellOut(m[1]), b: spellOut(m[2]), where } : undefined
}

let last = 0
async function nominatim(q: string, signal?: AbortSignal) {
  // Their usage policy allows one request per second.
  const wait = last + 1100 - Date.now()
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  last = Date.now()
  const params = new URLSearchParams({ q, format: 'jsonv2', countrycodes: 'us', limit: '6' })
  const res = await fetch(`https://nominatim.openstreetmap.org/search?${params}`, { signal })
  if (!res.ok) throw new Error('Search is not available right now. You can still click the map.')
  return (await res.json()) as { display_name: string; lat: string; lon: string; boundingbox: string[] }[]
}

const literal = (s: string) => s.replace(/[\\^$.*+?()[\]{}|"]/g, '.')

export async function search(q: string, signal?: AbortSignal): Promise<Place[]> {
  const cross = parseCrossing(q)
  if (cross) {
    const [area] = await nominatim(cross.where, signal)
    if (area) {
      const [s, n, w, e] = area.boundingbox
      const road = (name: string) => `way[highway][name~"${literal(name)}",i](${s},${w},${n},${e})`
      const found = await overpass(`[out:json][timeout:20];${road(cross.a)}->.a;${road(cross.b)}->.b;node(w.a)(w.b);out body 12;`, { signal })
      const nodes = found.filter((f) => f.lat !== undefined)
      // Divided roads cross at several nodes; list each crossing once.
      const spots: Place[] = []
      for (const f of nodes) {
        if (spots.some((p) => Math.hypot(p.lat - f.lat!, p.lon - f.lon!) < 0.0012)) continue
        spots.push({ name: `${cross.a} & ${cross.b}, ${cross.where}`, lat: f.lat!, lon: f.lon!, exact: true })
      }
      if (spots.length) return spots
    }
  }
  return (await nominatim(q, signal)).map((r) => ({ name: r.display_name, lat: +r.lat, lon: +r.lon, exact: false }))
}
