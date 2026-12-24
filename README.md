# Intersection Fixer

Simulated concept, not engineering advice.

Pick a US junction on the map, check the layout read from OpenStreetMap, find redesigns that fit, and
watch traffic before and after. Phase 4 of 5. Next: 50 varied real sites and the failure rate.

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
- `src/redesign`: redesigns as lane graph changes, signal timing by formula, fit checks
- `src/ui`: map, search, layout editor, comparison on background workers
- `src/samples`: real places saved from OpenStreetMap, used in the app and the tests
- `src/sites`: made-up test sites
- `src/render`: canvas drawing; reads the simulator and never changes its rules

## From map to simulation

1. Roads within 700 m of the click are downloaded and kept in the browser for 30 days.
2. Nearby nodes are grouped into junctions. Interchanges reach out to where their ramps join the freeway.
3. Each approach gets lanes, turns, speed and control. Every value is marked as from the map, assumed or edited.
4. Corrections are stored apart from the map data and applied on top of it.

OpenStreetMap has no traffic counts or signal timing, so volumes, turning shares and timing are always assumed.

## Redesigns

Each redesign takes any lane graph and returns a new one, or the reason it does not work there.

- **Retime the signal**: phases and green times with the least delay by the Highway Capacity Manual formula, for the volumes on screen. Cycles run 60 to 140 seconds. It never tries the simulator, so it is not tuned on the runs that judge it. Every design with a signal gets the same treatment, so road changes are not credited with what timing alone can do.
- **Add left-turn lanes**: where left turns share a lane, the approach is long enough and the wider road clears its neighbours.
- **Ban some left turns**: only where every driver still has a way round inside the site.
- **Roundabout**, one or two lanes: any number and angle of legs, if they are far enough apart and the circle fits.
- **Median U-turns**: no left turns at a four-leg signal. Drivers pass it, turn round about 490 ft on, and turn right.
- **Restricted crossing U-turns**: side streets may only turn right, then turn round. Not offered where the side street is busy.
- **Realign skewed legs**: turns the quieter legs by up to 32° where legs meet at under 65°.
- **Move the quietest leg**: with five legs or more, that leg gets its own stop-controlled junction on a neighbour.
- **Diverging diamond**: the two directions swap sides between the ramps. It pays off with heavy left turns onto the ramps, and usually loses without them.
- **Ramp roundabouts**: one at each end of a diamond interchange.
- **Ramp meters**: one car per green, at a rate set by the room left on the freeway. Not offered below about 1,250 vehicles per hour per lane.
- **Longer merge lanes**: up to about 1,200 ft beside the freeway, or on to the next exit.

Fit is checked against mapped buildings within 160 m. Property lines, slopes and utilities are not in the
data. Where no buildings are mapped, the app says the space was not checked.

Every design gets 20 runs of 15 minutes after a 3-minute warm-up, on the same seeds, cars and drivers as the
current layout. "Better" and "worse" need a change of at least 1 second per vehicle that is also outside the
95% margin of the run-by-run differences. Delay counts time lost against the road's speed, including slowing for curves.

## How junctions work

A car must claim its connector before it passes the stop line. It gets the claim if its control rule
allows it, the gap is long enough and the exit has room. Where two paths conflict, the earlier claim
always goes first, so cars cannot overlap and claims cannot wait on each other in a circle.

## Limits

- Ramp meters and longer merge lanes made no clear difference at the saved interchanges. Merging breakdowns were not calibrated against real freeways, so the simulator may understate what they do.
- Left turns across three lanes or more are assumed to have their own arrow.
- Cars only: no trucks, pedestrians or bikes. No right turn on red. Fixed-time signals.
- IDM drivers avoid crashes by design, so near misses only compare designs. They do not predict crashes.
- Today's signal timing is assumed, so gains over it are too.
- Minor streets around an interchange are left out, and the app says which.
- Turns that do not fit the mapped lanes are left out or marked, and listed with the confidence level.
- The public Overpass servers are often busy. The app tries three of them, then says so.

## Data

Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), available under the
Open Database License. That includes the files in `src/samples`. Map tiles by [OpenFreeMap](https://openfreemap.org).
