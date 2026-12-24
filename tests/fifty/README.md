# A hundred real sites

Two draws of 50 US junctions each, used to measure how often the app fails.

**How they were picked.** From [BBBike](https://download.bbbike.org/osm/bbbike/) city extracts of OpenStreetMap dated
2026-12-19, by a seeded random draw per kind and city, before any result was seen: 15 traffic signals, 8 stop signs,
5 existing roundabouts, 7 nodes with five or more arms and 15 ends of freeway ramps. `sites.json` lists them, with the
number of candidates each was drawn from (`of`). The second set uses the same cities and another seed. These are urban
extracts, and ramps are drawn far more often than they occur, so the total is not the rate for a random US junction.

**What was saved.** The same data the app's own Overpass query asks for: roads within 700 m, turn restrictions, and
buildings within 160 m. The live download was not used, because the public servers refused the test machine.

**What counts as a failure.** Any of these, in the current layout or in any redesign offered, over 15 minutes of
measured traffic after a 3 minute warm-up at the assumed volumes, one random seed: the import stops, a trip has no
route, two cars overlap, a car runs a red light, a car stands still for over 7 minutes, or cars never leave.

## Results

| | First set | Second set |
|---|---|---|
| Before any fixes, 7 minutes of traffic | 8 of 50 | |
| After fixing against the first set, 7 minutes | 4 of 50 | **9 of 50, never seen before** |
| Final code, full 18 minutes | 9 of 50 | 15 of 50 |

The full-length test was adopted late, after it showed problems the short one missed. Final code, both sets: 24 of
100. Without ramps it is 6 of 70, and for ramps 18 of 30. Both sets were used for fixes by then, so expect new sites to
do somewhat worse.

The remaining causes are lanes mapped so close together that a turn cuts across a neighbour, and closely spaced ramp
junctions that lock up at the assumed volumes. `KNOWN` in `../fifty.ts` lists them, and the test checks
that the app itself notices: it then shows a warning and does not rank the numbers. It notices 23 of the 24. In the
other (second/ramp-tucson, retimed signal) one car freezes only after the 18 minutes the app simulates.

Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), Open Database License.
