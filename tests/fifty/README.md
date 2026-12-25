# A hundred and thirty real sites

Two draws of 50 US junctions and one of 30 freeway ramps, used to measure how often the app fails.

**How they were picked.** From [BBBike](https://download.bbbike.org/osm/bbbike/) city extracts of OpenStreetMap dated
2026-12-19, by a seeded random draw per kind and city, before any result was seen: 15 traffic signals, 8 stop signs,
5 existing roundabouts, 7 nodes with five or more arms and 15 ends of freeway ramps. `sites.json` lists them, with the
number of candidates each was drawn from (`of`). The second set uses the same cities and another seed. The third is
two more ramps in each of the 15 ramp cities, drawn the same way with a third seed. These are urban
extracts, and ramps are drawn far more often than they occur, so the total is not the rate for a random US junction.

**What was saved.** The same data the app's own Overpass query asks for: roads within 700 m, turn restrictions, and
buildings within 160 m. The live download was not used, because the public servers refused the test machine.

**What counts as a failure.** Any of these, in the current layout or in any redesign offered, over 15 minutes of
measured traffic after a 3 minute warm-up at the assumed volumes, one random seed: the import stops, a trip has no
route, two cars overlap, a car runs a red light, a car stands still for over 7 minutes, or cars never leave.

## Results

| | First set | Second set | Third set (ramps only) |
|---|---|---|---|
| Before any fixes, 7 minutes of traffic | 8 of 50 | | |
| After fixing against the first set, 7 minutes | 4 of 50 | 9 of 50, never seen before | |
| Same code, a few fixes later, full 18 minutes | 9 of 50 | 15 of 50 | 14 of 30 |
| After the ramp fixes, full 18 minutes | 5 of 50 | 6 of 50 | **10 of 30, never seen before** |

The full-length test was adopted late, after it showed problems the short one missed. The third set was downloaded
before the ramp fixes were finished and first run after them, once. Nothing was changed because of it. The 14 of 30 is the
older code run on it afterwards, for comparison.

By kind, after the ramp fixes: ramps 8 of 30 in the first two sets (18 before) and 10 of 30 in the third (14 before),
other junctions 3 of 70 (6 before). The gain on unseen ramps is smaller than on the ones used for tuning.

In 9 of the 10 unseen failures cars overlap: a turn cuts across a lane mapped too close to it. In 4, cars freeze (8
before). `KNOWN` in `../fifty.ts` lists every failing site, and the test checks that the app itself notices: it then
shows a warning and does not rank the numbers. It notices 20 of the 21. In the other (first/ramp-washingtondc, retimed
signal) a car freezes only after the 18 minutes the app simulates.

Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), Open Database License.
