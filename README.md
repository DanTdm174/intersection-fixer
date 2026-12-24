# Intersection Fixer

Simulated concept, not engineering advice.

Phase 1 of 5: a generic lane graph, a traffic simulator and a canvas view on four made-up sites.
Later phases add OpenStreetMap import and redesigns.

```bash
npm install
npm run dev      # local app
npm test         # safety, flow and determinism checks
npm run build    # static site in dist/
```

- `src/core`: lanes, connectors, conflict points from path geometry, signals, routes
- `src/sim`: pure TypeScript simulator (IDM, MOBIL, gap acceptance), fixed 0.1 s steps
- `src/sites`: test sites and their assumed demand
- `src/render`: canvas drawing; reads the simulator and never changes its rules

## How junctions work

A car must claim its connector before it passes the stop line. It gets the claim if its control rule
allows it, the gap is long enough and the exit has room. Where two paths conflict, the earlier claim
always goes first, so cars cannot overlap and claims cannot wait on each other in a circle.

## Limits

- Cars only: no trucks, pedestrians or bikes. No right turn on red. Fixed-time signals.
- IDM drivers avoid crashes by design, so near misses only compare designs. They do not predict crashes.
