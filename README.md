# Intersection Fixer

Simulated concept, not engineering advice.

Pick a US junction on the map, check the layout read from OpenStreetMap, and watch simulated traffic.
Phase 2 of 5. Redesigns come next.

```bash
npm install
npm run dev      # local app
npm test         # safety, flow, import and determinism checks
npm run build    # static site in dist/
```

`VITE_OFFLINE=1 npm run build` makes a version with saved places only, for hosts that block outside requests.

- `src/core`: lanes, connectors, conflict points from path geometry, signals, routes
- `src/sim`: pure TypeScript simulator (IDM, MOBIL, gap acceptance), fixed 0.1 s steps
- `src/osm`: Overpass download and saved copies, search, roads to lane graph, corrections, confidence
- `src/ui`: map, search and layout editor
- `src/samples`: real places saved from OpenStreetMap, used in the app and the tests
- `src/sites`: made-up test sites
- `src/render`: canvas drawing; reads the simulator and never changes its rules

## From map to simulation

1. Roads within 700 m of the click are downloaded and kept in the browser for 30 days.
2. Nearby nodes are grouped into junctions. Interchanges reach out to where their ramps join the freeway.
3. Each approach gets lanes, turns, speed and control. Every value is marked as from the map, assumed or edited.
4. Corrections are stored apart from the map data and applied on top of it.

OpenStreetMap has no traffic counts or signal timing, so volumes, turning shares and timing are always assumed.

## How junctions work

A car must claim its connector before it passes the stop line. It gets the claim if its control rule
allows it, the gap is long enough and the exit has room. Where two paths conflict, the earlier claim
always goes first, so cars cannot overlap and claims cannot wait on each other in a circle.

## Limits

- Cars only: no trucks, pedestrians or bikes. No right turn on red. Fixed-time signals.
- IDM drivers avoid crashes by design, so near misses only compare designs. They do not predict crashes.
- Minor streets around an interchange are left out, and the app says which.
- Turns that do not fit the mapped lanes are left out or marked, and listed with the confidence level.
- The public Overpass servers are often busy. The app tries three of them, then says so.

## Data

Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), available under the
Open Database License. That includes the files in `src/samples`. Map tiles by [OpenFreeMap](https://openfreemap.org).
