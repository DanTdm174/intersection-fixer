# Two hundred and twenty real sites

Two draws of 50 US junctions and four of 30 freeway ramps, used to measure how often the app fails.

**How they were picked.** From [BBBike](https://download.bbbike.org/osm/bbbike/) city extracts of OpenStreetMap dated
2026-12-19, by a seeded random draw per kind and city, before any result was seen: 15 traffic signals, 8 stop signs,
5 existing roundabouts, 7 nodes with five or more arms and 15 ends of freeway ramps. `sites.json` lists them, with the
number of candidates each was drawn from (`of`). The second set uses the same cities and another seed. The third is
two more ramps in each of the 15 ramp cities, drawn the same way with a third seed, and the fourth,
fifth and sixth are two more each, from the extracts of 2026-12-26. These are urban
extracts, and ramps are drawn far more often than they occur, so the total is not the rate for a random US junction.

**What was saved.** The same data the app's own Overpass query asks for: roads within 700 m, turn restrictions, and
buildings within 160 m. The live download was not used, because the public servers refused the test machine.

**What counts as a failure.** Any of these, in the current layout or in any redesign offered, over 15 minutes of
measured traffic after a 3 minute warm-up at the assumed volumes (since the lock-up fixes, at the share of them the app
settles on), one random seed: the import stops, a trip has no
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

## After the overlap fixes

The third set then showed that most overlaps came from roads drawn on top of each other and bridges mapped short. Fixing
those used the first three sets. The fourth was run once on code thought final: 10 of 30 failed. A check afterwards found
that the fix made cars brake where freeways split, which added delay without failing any test. Correcting that changed the
results, so the fourth set no longer counts as unseen, and a fifth was drawn. It was run once and nothing was changed after it.
"Before" is the previous version, run on the same sites.

| | Before | After |
|---|---|---|
| Ramps in the first three sets | 18 of 60 | 13 of 60 |
| Ramps in the fourth set | 11 of 30 | 9 of 30 |
| **Ramps in the fifth set, never seen before** | 10 of 30 | **9 of 30** |
| Other junctions | 3 of 70 | 3 of 70 |

In the fifth set cars overlap at 4 sites (8 before). They freeze or never leave at 6 (6 before), so fewer overlaps hardly
lower the number of failing sites: one fewer in 30 is within chance. Locked-up traffic is now the main cause.
Three sites in the fourth set and four in the fifth are within 700 m of one in an earlier set, and two in the fifth are
within 700 m of each other.

## After the lock-up fixes

Two things changed, and they should not be confused.

*Faults fixed.* Cars waiting for each other's lane for good, cars on a traffic circle giving way to those entering,
main roads given a made-up stop sign where a ramp meets them, neighbouring lanes of one turn drawn across each other so
that only one could move, and assumed signals not set for the assumed traffic.

*Less traffic.* The volumes are guesses, and at some sites today's layout cannot carry them. The app now tries 100, 85, 70,
55 and 40% of the guess with three random seeds and starts at the highest share that clears. 173 of the 220 sites keep the
full guess, 41 get less, and 6 jam in at least one of the three runs even at 40%, which is then used. This makes the test
easier.

The first four sets were used for tuning. The sixth was run once per column on finished code, and nothing in the model or
the simulator was changed after it.

| | Before | After |
|---|---|---|
| Ramps in the first three sets | 13 of 60 | 6 of 60 |
| Ramps in the fourth set | 9 of 30 | 4 of 30 |
| Ramps in the fifth set | 9 of 30 | 5 of 30 |
| **Ramps in the sixth set, never seen before** | 13 of 30 | **5 of 30** |
| Other junctions | 3 of 70 | 1 of 70 |

What each change did in the sixth set:

| | Before | Faults fixed, full traffic | Faults fixed, traffic lowered |
|---|---|---|---|
| Failing | 13 of 30 | 11 of 30 | 5 of 30 |
| Cars freeze or never leave | 11 of 30 | 7 of 30 | 2 of 30 |

So on unseen ramps most of the gain comes from assuming less traffic. Five sites in the sixth set are within 700 m of one in
an earlier set, two of them the same junction. In all, 21 of the 220 fail. Freezes are left at 5 of them; overlapping cars
are the main cause again.

## With the AI-controlled signal

It was added later as one more design, and cars freeze or overlap with it alone at 5 sites, so 26 of the 220 now fail: 2 of 70
other junctions, 19 of the 120 ramps in the first five sets and 6 of 30 in the sixth. The other 21 are the same as before.

`KNOWN` in `../fifty.ts` lists the failing sites, and the test checks that the app itself notices: it then shows a warning
and does not rank the numbers. It notices 25 of the 26. It misses one where a road has no way through (fifth/ramp-tucson-1).

Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), Open Database License.
