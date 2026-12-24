import type { OsmData } from '../osm/roads'

/** Real places with their OpenStreetMap data saved in the app, © OpenStreetMap contributors (ODbL). */
export interface Sample { id: string; name: string; what: string; at: [number, number]; load: () => Promise<OsmData> }

const sample = (id: string, name: string, what: string, at: [number, number], load: () => Promise<{ default: unknown }>): Sample =>
  ({ id, name, what, at, load: async () => (await load()).default as OsmData })

export const samples: Sample[] = [
  sample('vannuys', 'Van Nuys & Victory, Los Angeles', 'Large signalized crossing', [34.18665, -118.44875], () => import('./vannuys.json')),
  sample('chicago', 'Damen, North & Milwaukee, Chicago', 'Six legs, skewed', [41.91032, -87.67762], () => import('./chicago6.json')),
  sample('manhattan', '5th Avenue & 34th Street, New York', 'One-way avenue', [40.74846, -73.98465], () => import('./manhattan.json')),
  sample('carmel', 'Main & Range Line, Carmel, Indiana', 'Small-town signal', [39.978391, -86.127055], () => import('./carmel.json')),
  sample('grinnell', 'I-80 & IA 146, Grinnell, Iowa', 'Diamond interchange', [41.6965, -92.73], () => import('./grinnell.json')),
  sample('springfield', 'I-44 & Kansas Expressway, Springfield, Missouri', 'Diverging diamond', [37.25, -93.3103], () => import('./springfield.json')),
]
