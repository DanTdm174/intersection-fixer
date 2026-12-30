# Intersection Fixer

Simulated concept, not engineering advice.

Pick a US junction on the map, check the layout read from OpenStreetMap, find redesigns that fit, and
watch traffic before and after.

```bash
npm install
npm run dev      # local app
npm test         # safety, flow, import and determinism checks, about a minute
npm run test:sites  # the 220 real sites, about 20 minutes
npm run build    # static site in dist/
```

After one visit the app opens without a connection, and the six saved places work in full. Only the map
background, search and new places need the network.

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
4. Where centre lines are drawn closer than the lanes are wide, the roads are moved apart, and bridges mapped short are lengthened to cross the whole road below.
5. Corrections are stored apart from the map data and applied on top of it.

OpenStreetMap has no traffic counts or signal timing, so volumes, turning shares and timing are always assumed.
Volumes are guessed from road class and lanes. If that much traffic jams today's layout in the model, the app starts at a
lower share, down to 40%, and says so. Assumed signals are timed for the assumed traffic, and a ramp without a mapped sign
gives way to the street it meets.

## Redesigns

Each redesign takes any lane graph and returns a new one, or the reason it does not work there.

- **Retime the signal**: phases and green times with the least delay by the Highway Capacity Manual formula, for the volumes on screen. Cycles run 60 to 140 seconds. It never tries the simulator, so it is not tuned on the runs that judge it. Every design with a signal gets the same treatment, so road changes are not credited with what timing alone can do.
- **AI-controlled signal**: same lanes and phases as the retimed signal, but a small trained model picks the next green from what road sensors could count. See [how it was trained and tested](train/README.md).
- **Add left-turn lanes**: where left turns share a lane, the approach is long enough and the wider road clears its neighbours.
- **Ban some left turns**: only where every driver still has a way round inside the site.
- **Roundabout**, one or two lanes: any number and angle of legs, if they are far enough apart, the circle fits, and no entry gets over 125% of what the Highway Capacity Manual says it can take.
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
always goes first. Nobody enters a full loop. A driver stuck at a sign for most of a minute is let in, and so is
one who has missed every gap at a signal for two minutes. Streams into a full road take turns, and drivers make
room for a car stuck between lanes. A ramp with a freeway lane to itself joins without yielding.

## How often it fails

Tested on 220 real junctions picked by a random draw ([how, and full results](tests/fifty/README.md)):

| | Fail |
|---|---|
| Signals, stop signs, existing roundabouts, five or more legs | 2 of 70 (3%) |
| Freeway ramp junctions the code was tuned on | 19 of 120 (16%) |
| Freeway ramp junctions it had never seen | **6 of 30 (20%)** |

A site fails if cars overlap, run a red light, freeze or never leave, in the current layout or in any redesign
offered. The third row is the one to expect at a new ramp. The 70 other junctions were also tuned on, so expect new
ones to do somewhat worse. The app checks for overlapping and frozen cars in every run. If it finds any, it says not to trust the numbers and does not rank that layout. It flagged 25
of the 26 failing sites. At 5 of them only the AI-controlled signal fails. Much of the drop since the last version comes from assuming less traffic where the guess jams
today's layout: at full traffic, 11 of the 30 new ramps failed, not counting the AI-controlled signal.

## Deploy

`dist/` is a plain static site and works from any host or subfolder. For GitHub Pages, set Settings > Pages >
Source to "GitHub Actions", then start the Deploy workflow by hand. It never runs by itself, because the page is
public even when the repository is private.

## Limits

- Ramp meters made no clear difference at the saved Grinnell interchange, and longer merge lanes only a small one. Merging breakdowns were not calibrated against real freeways, so the simulator may understate what they do.
- Left turns across three lanes or more are assumed to have their own arrow.
- Cars only: no trucks, pedestrians or bikes. No right turn on red. Fixed-time signals.
- IDM drivers avoid crashes by design, so near misses only compare designs. They do not predict crashes.
- Today's signal timing is assumed, so gains over it are too. Every signal is assumed to run a fixed cycle. Many real ones already react to sensors, so the AI-controlled signal would gain less there.
- Minor streets around an interchange are left out, and the app says which.
- Turns that do not fit the mapped lanes are left out or marked, and listed with the confidence level.
- Some right-turn slip lanes are folded into the main junction and wait for its signal.
- The public Overpass servers are often busy. The app tries three of them, then says so.

## Data

Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), available under the
Open Database License. That includes the files in `src/samples` and `tests/fifty`. Map tiles by [OpenFreeMap](https://openfreemap.org).
