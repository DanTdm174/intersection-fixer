import { describe, expect, test } from 'vitest'
import { Busy, overpass, pickSaved, roadQuery } from '../src/osm/overpass'
import { inUS, parseCrossing, spellOut } from '../src/osm/search'

type Reply = { status?: number; body?: unknown; after?: string } | 'offline'
function server(...replies: Reply[]) {
  const hosts: string[] = []
  const waits: number[] = []
  const deps = {
    fetch: (async (url: string) => {
      hosts.push(new URL(url).host)
      const r = replies[Math.min(hosts.length, replies.length) - 1]
      if (r === 'offline') throw new TypeError('Failed to fetch')
      return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers: r.after ? { 'Retry-After': r.after } : {} })
    }) as unknown as typeof fetch,
    sleep: async (ms: number) => { waits.push(ms) },
  }
  return { hosts, waits, deps }
}
const good = { body: { elements: [{ type: 'node', id: 1 }] } }

describe('Overpass', () => {
  test('moves to another server when one is busy or unreachable', async () => {
    const s = server({ status: 429 }, 'offline', good)
    expect(await overpass('q', { deps: s.deps })).toHaveLength(1)
    expect(new Set(s.hosts).size).toBe(3)
    expect(s.waits[1]).toBeGreaterThan(s.waits[0])
  })
  test('a 200 answer carrying a timeout remark counts as a failure', async () => {
    const s = server({ body: { elements: [], remark: 'runtime error: Query timed out in "query"' } }, good)
    expect(await overpass('q', { deps: s.deps })).toHaveLength(1)
    expect(s.hosts).toHaveLength(2)
  })
  test('waits as long as the server asks once every server has been tried', async () => {
    const s = server({ status: 504 }, { status: 504 }, { status: 429, after: '20' }, good)
    await overpass('q', { deps: s.deps })
    expect(s.waits[2]).toBe(20_000)
  })
  test('gives up with a plain message, and the next request still runs', async () => {
    const s = server({ status: 504 })
    await expect(overpass('q', { deps: s.deps })).rejects.toBeInstanceOf(Busy)
    expect(await overpass('q', { deps: server(good).deps })).toHaveLength(1)
  })
  test('a rejected query is not retried', async () => {
    const s = server({ status: 400 })
    await expect(overpass('q', { deps: s.deps })).rejects.toThrow('rejected')
    expect(s.hosts).toHaveLength(1)
  })
  test('the query asks for roads, junction nodes and turn restrictions', () => {
    const q = roadQuery(40, -90)
    for (const part of ['around:700,40.00000,-90.00000', 'motorway_link', 'node(w.w)', 'type=restriction']) expect(q).toContain(part)
  })
})

describe('saved areas', () => {
  const now = Date.now()
  test('the nearest fresh copy covering the click is reused', () => {
    expect(pickSaved([`40|-90|${now}`, `40.0005|-90|${now}`], [40.0004, -90])).toBe(`40.0005|-90|${now}`)
  })
  test('distant or month-old copies are not', () => {
    expect(pickSaved([`40.01|-90|${now}`, `40|-90|${now - 31 * 86_400_000}`], [40, -90])).toBeUndefined()
  })
})

describe('search', () => {
  test('reads two streets and a place', () => {
    expect(parseCrossing('Van Nuys Blvd & Victory Blvd, Los Angeles, CA')).toEqual({ a: 'Van Nuys Boulevard', b: 'Victory Boulevard', where: 'Los Angeles, CA' })
    expect(parseCrossing('N Damen Ave and W North Ave, Chicago')?.a).toBe('North Damen Avenue')
    expect(parseCrossing('Grinnell, Iowa')).toBeUndefined()
    expect(spellOut('St Charles Ave')).toBe('St Charles Avenue')
  })
  test('knows roughly where the US is', () => {
    expect([inUS(41.9, -87.6), inUS(21.3, -157.8), inUS(61.2, -149.9), inUS(51.5, -0.1)]).toEqual([true, true, true, false])
  })
})
