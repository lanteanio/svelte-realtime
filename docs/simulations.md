# Reproduce a live or smooth simulation

Use `svelte-realtime/sim` in a Node test or script. Start with one seed. Keep the
whole result when a run fails so you can replay its settings and compare outcomes.

```js
import assert from 'node:assert/strict';
import {
  runLiveSim, replayLiveSim, runSmoothSim, replaySmoothSim,
  runLiveSimSwarm, runSmoothSimSwarm, buildSimGoldens, checkSimGoldens
} from 'svelte-realtime/sim';

const live = await runLiveSim({ seed: 'feed-7', clients: 3, events: 12 });
assert.equal((await replayLiveSim(live)).reproduced, true);

const smooth = await runSmoothSim({ seed: 'motion-7' });
assert.equal((await replaySmoothSim(smooth)).reproduced, true);

const options = { seeds: ['a', 'b'], faultMode: 'off' };
for (const run of [runLiveSimSwarm, runSmoothSimSwarm]) {
  const baseline = buildSimGoldens(await run(options));
  const report = checkSimGoldens(baseline, await run(options));
  assert.equal(report.ok, true, report.configMismatch ?? JSON.stringify(report.drifts));
}
```

## Read a single result

- `runLiveSim(config)` exercises a live module with simulated clients. The default
  scenario connects, calls an echo RPC, subscribes and publishes. Supply `module`
  and `scenario` to exercise your own behavior. Keep the original result in
  memory for `replayLiveSim(result)` because JSON drops callback functions.
- `runSmoothSim(config)` runs a seeded movement simulation. Pass the result to
  `replaySmoothSim(result)` to check the outcome again.
- Both replay helpers return a fresh result with a `reproduced` flag. A repeated
  failure can reproduce perfectly. Inspect `invariantViolations` separately.
- Await one run before starting the next; an overlapping `runLiveSim` or
  `runSmoothSim` throws.
- Omitting `seed` selects `DEFAULT_LIVE_SEED` or `DEFAULT_SMOOTH_SEED`.
  `FIXED_EPOCH` is the simulation clock's reference time in milliseconds.

## Compare several seeds

`runLiveSimSwarm(options)` and `runSmoothSimSwarm(options)` return a `summary`
and individual `runs`. Give them an explicit `seeds` list or a `startSeed` and
`count`. Put shared simulation settings under `base`.

Use `buildSimGoldens(swarm)` to capture a baseline for a known scenario.
Call `checkSimGoldens(baseline, freshSwarm)` with a fresh run of the same kind.
Check `configMismatch` first. The `drifts` list identifies which seeds changed,
and `counts` distinguishes changes from missing or added runs. The optional
`weights` on the builder and `maxDriftWeight` on the checker control how much
drift you accept.
