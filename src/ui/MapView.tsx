import 'maplibre-gl/dist/maplibre-gl.css'
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url'
import { Map as MapLibre, Marker, NavigationControl, ScaleControl, setWorkerUrl, type GeoJSONSource } from 'maplibre-gl'
import { useEffect, useRef, useState } from 'react'
import type { Vec } from '../core/geometry'
import type { BuiltSite } from '../osm/assemble'
import { projection } from '../osm/roads'
import type { Boundary } from '../osm/site'

setWorkerUrl(workerUrl)

interface Props {
  site?: BuiltSite
  center?: [number, number]
  boundary?: Boundary
  selected?: string
  target?: { lat: number; lon: number; zoom: number }
  onPick: (lat: number, lon: number) => void
  onSelect: (road: string) => void
  onMove: (b: Boundary) => void
}

type Features = GeoJSON.Feature[]
const collection = (features: Features): GeoJSON.FeatureCollection => ({ type: 'FeatureCollection', features })
/** Line width in metres at a given latitude, whatever the zoom. */
const metres = (m: number, lat: number) => {
  const px = m / (78271.517 * Math.cos((lat * Math.PI) / 180))
  return ['interpolate', ['exponential', 2], ['zoom'], 10, px * 2 ** 10, 22, px * 2 ** 22] as unknown as number
}

export function MapView({ site, center, boundary, selected, target, onPick, onSelect, onMove }: Props) {
  const box = useRef<HTMLDivElement>(null)
  const map = useRef<MapLibre>(null)
  const [ready, setReady] = useState(false)
  const [offline, setOffline] = useState(false)
  const live = useRef({ onPick, onSelect, onMove, boundary, center })
  live.current = { onPick, onSelect, onMove, boundary, center }

  useEffect(() => {
    let m: MapLibre
    let gone = false
    const blank = { version: 8 as const, sources: {}, layers: [{ id: 'bg', type: 'background' as const, paint: { 'background-color': '#eceee6' } }] }
    const start = async () => {
      const style = await fetch('https://tiles.openfreemap.org/styles/positron').then((r) => (r.ok ? r.json() : Promise.reject())).catch(() => {
        setOffline(true)
        return blank
      })
      if (gone) return
      m = new MapLibre({ container: box.current!, style, center: [-96.5, 38.6], zoom: 3.6, minZoom: 2.5, maxZoom: 20, attributionControl: { compact: false, customAttribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>' }, dragRotate: false, pitchWithRotate: false })
      map.current = m
      m.touchZoomRotate.disableRotation()
      m.addControl(new NavigationControl({ showCompass: false }), 'top-right')
      m.addControl(new ScaleControl({ unit: 'imperial' }), 'bottom-left')
      m.getCanvas().style.cursor = 'crosshair'
      m.on('load', () => {
        for (const id of ['area', 'moves', 'lanes']) m.addSource(id, { type: 'geojson', data: collection([]) })
        m.addLayer({ id: 'area-fill', type: 'fill', source: 'area', paint: { 'fill-color': '#00643c', 'fill-opacity': 0.08 } })
        m.addLayer({ id: 'area-line', type: 'line', source: 'area', paint: { 'line-color': '#00643c', 'line-width': 2, 'line-dasharray': [2, 1.5] } })
        m.addLayer({ id: 'lanes', type: 'line', source: 'lanes', layout: { 'line-cap': 'butt', 'line-join': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': 3, 'line-opacity': 0.9 } })
        m.addLayer({ id: 'moves', type: 'line', source: 'moves', layout: { 'line-cap': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': ['get', 'w'], 'line-opacity': 0.85 } })
        setReady(true)
      })
      m.on('click', (e) => {
        const hit = m.getLayer('lanes') && m.queryRenderedFeatures([[e.point.x - 4, e.point.y - 4], [e.point.x + 4, e.point.y + 4]], { layers: ['lanes'] })[0]
        if (hit?.properties.approach) live.current.onSelect(hit.properties.road)
        else live.current.onPick(e.lngLat.lat, e.lngLat.lng)
      })
    }
    void start()
    return () => { gone = true; m?.remove(); map.current = null }
  }, [])

  useEffect(() => {
    if (ready && target) map.current!.jumpTo({ center: [target.lon, target.lat], zoom: target.zoom })
  }, [ready, target])

  // Zoom to a site when its data first arrives, not on every edit.
  useEffect(() => {
    const { boundary: b, center: c } = live.current
    if (!ready || !b || !c) return
    const { unproject } = projection(c)
    const r = Math.max(b.r, 45) * 1.35
    const [s, w] = unproject({ x: b.x - r, y: b.y - r })
    const [n, e] = unproject({ x: b.x + r, y: b.y + r })
    map.current!.fitBounds([[w, s], [e, n]], { duration: 0, padding: 20 })
  }, [ready, center])

  useEffect(() => {
    const m = map.current
    if (!ready || !m || !m.getSource('lanes')) return
    const set = (id: string, f: Features) => (m.getSource(id) as GeoJSONSource).setData(collection(f))
    if (!boundary || !center) {
      for (const id of ['area', 'moves', 'lanes']) set(id, [])
      return
    }
    const { unproject } = projection(center)
    const ll = (p: Vec) => unproject(p).reverse()
    const ring = Array.from({ length: 73 }, (_, i) => ll({ x: boundary.x + Math.cos((i / 36) * Math.PI) * boundary.r, y: boundary.y + Math.sin((i / 36) * Math.PI) * boundary.r }))
    set('area', [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring] } }])
    m.setPaintProperty('lanes', 'line-width', metres(3, center[0]))
    const line = (pts: Vec[], properties: Record<string, unknown>): Features[number] => ({ type: 'Feature', properties, geometry: { type: 'LineString', coordinates: pts.map(ll) } })
    set('lanes', (site?.graph.lanes ?? []).map((l) => {
      const r = site!.model.roads.get(site!.laneRoad.get(l.id)!)!
      return line(l.pts, { road: r.id, approach: !!r.to, color: r.id === selected ? '#ffc02e' : r.laneSrc === 'assumed' ? '#d9822b' : r.laneSrc === 'edited' ? '#2f6fd0' : '#4a5258' })
    }))
    set('moves', (site?.graph.connectors ?? []).map((c) => {
      const on = site!.laneRoad.get(c.from) === selected
      return line(c.pts, { color: on ? '#e08a00' : '#4a5258', w: on ? 3 : 1 })
    }))
  }, [ready, site, boundary, center, selected])

  // Draggable centre of the boundary.
  const has = !!boundary && !!center
  useEffect(() => {
    if (!ready || !has) return
    const el = document.createElement('div')
    el.className = 'size-7 cursor-move rounded-full border-3 border-white bg-sign shadow'
    el.setAttribute('aria-label', 'Drag to move the boundary')
    const marker = new Marker({ element: el, draggable: true })
    const place = () => {
      const { boundary: b, center: c } = live.current
      if (b && c) marker.setLngLat(projection(c).unproject(b).reverse() as [number, number])
    }
    place()
    marker.addTo(map.current!)
    marker.on('dragend', () => {
      const { boundary: b, center: c } = live.current
      const p = marker.getLngLat()
      if (b && c) live.current.onMove({ ...b, ...projection(c).project(p.lat, p.lng) })
      place()
    })
    return () => { marker.remove() }
  }, [ready, has, center, boundary?.x, boundary?.y])

  return (
    <div className="relative h-full w-full">
      <div ref={box} className="h-full w-full" />
      {offline && <p className="absolute top-3 left-3 rounded-md bg-white px-3 py-2 text-sm shadow-sm">The map background could not be loaded.</p>}
    </div>
  )
}
