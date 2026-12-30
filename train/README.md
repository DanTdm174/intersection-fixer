# The AI-controlled signal

A model with 107 weights scores each phase of a signal once a second, and the highest score gets the next green. It scores
phases one at a time, so it works for any number of them. It sees only what sensors could count within 120 m of the line:
cars standing, cars arriving, how long each phase has waited and whether the road beyond is full. It never sees where a car is going.

It cannot change the safety rules: full yellow and all-red, at least 7 s of green, the next turn for any phase that has
waited 110 s, and a car that has stood at the line for two minutes is seen off first.

**Training.** Reinforcement learning by evolution strategies, in the app's own simulator: try small random changes to the
weights, keep moving towards those that cut delay. It started from a plain rule, "serve the longest queue", and ran 45 minutes on
four cores, on 35 junctions of the first, third and fifth set in `../tests/fifty`, at 35 to 110% of the assumed traffic. The
version kept is step 80 of 110, the best on 20 junctions of the fourth set.

**Test.** All 46 junctions with a signal in the second and sixth set, none used in training, 8 runs each. Six are left out
below because cars overlap or freeze there with at least one of the four signals. Typical change in delay (geometric mean, 95% interval):

| | 40 junctions | 18 ordinary | 22 ramps |
|---|---|---|---|
| Against today's assumed signal | -35% (-40 to -29) | -45% | -25% |
| Against the retimed signal | -23% (-27 to -18) | -33% | -13% |
| Against the plain rule, same sensors | **-12% (-16 to -8)** | -15% | -9% |

Only the last row is what learning adds. The rest comes from having sensors. The model was slower than the retimed signal by
more than 5% at one of the 40 (sixth/ramp-philadelphia-2), and at two of the six left out (sixth/ramp-memphis-1,
second/many-seattle). Near misses hardly change.

- The test was run twice. The first run showed a car left standing for seven minutes at sixth/ramp-providence-1, so the
  two-minute rule was added. The weights did not change, and the results moved by less than a point.
- The second set had been used earlier to tune the simulator, though not this model. One junction of the sixth is within
  700 m of one trained on.
- It learned and was tested in the same simulator. That says nothing about real roads.

`npm run train -- <output folder> <minutes>` trains again. Copy its `brain.json` to `../src/sim/brain.json` to use it.
`test.ts` is the test.
