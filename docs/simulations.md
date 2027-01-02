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
  const fresh = await run(options);
  assert.equal(fresh.summary.ok, true, 'failing seeds: ' + fresh.summary.failingSeeds);
  const report = checkSimGoldens(baseline, fresh);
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
- `checks` counts what `runLiveSim` compared. Assert that it is above zero in a
  scenario of your own: a run that compares nothing has no violations either.
- `unansweredStreams` counts the subscriptions that were refused or got no answer.
  Nothing is compared with them, so assert the number you expect.
- Await one run before starting the next; an overlapping `runLiveSim` or
  `runSmoothSim` throws.
- Omitting `seed` selects `DEFAULT_LIVE_SEED` or `DEFAULT_SMOOTH_SEED`.
  `FIXED_EPOCH` is the simulation clock's reference time in milliseconds.

## What a live run checks

- `api.expect(actual, expected, label)` compares an RPC result.
- `api.authoritative(topic, state)` names the rows that every subscriber of the
  topic has to show at the end, including those that came from the loader. Without
  it, rows that all subscribers miss alike go unnoticed. A topic that nobody
  subscribed to is a `live.stream-unobserved` violation.
- Two subscribers of a topic must receive the same events in the same order. This
  is more than the same rows at the end, because a publish reaches all of them or,
  with `chaos`, none. So subscribe all clients of a topic before the first publish
  and keep them until the end. Otherwise the run reports `live.stream-divergence`.

Two values are equal if they are of the same kind and have the same content:

- The order of fields in an object does not matter, and neither does its class or
  a field that is `undefined` or a function. The order of rows does.
- A date, or anything else with a `toJSON`, counts as what it returns. So a date
  equals its ISO string, as the browser receives it.
- A map, a set, an error, a regular expression and binary data equal only a value
  of their own kind. Entries of a map or set can be in any order. An error is
  compared by name, message, cause and fields such as `code`. To check only its
  code, pass `error.code`.
- A promise, or an instance of a class without readable fields, equals only itself.
  A forgotten `await` is therefore reported.

Await every call you check: `api.expect` throws once the run has ended.

## Compare several seeds

`runLiveSimSwarm(options)` and `runSmoothSimSwarm(options)` return a `summary`
and individual `runs`. Give them an explicit `seeds` list or a `startSeed` and
`count`. Put shared simulation settings under `base`. `summary.ok` is false if a seed
failed or did not reproduce, or if no seed ran. `summary.uncheckedSeeds` of a live
swarm names the seeds that compared nothing.

Use `buildSimGoldens(swarm)` to capture a baseline for a known scenario.
Call `checkSimGoldens(baseline, freshSwarm)` with a fresh run of the same kind.
Check `configMismatch` first. The `drifts` list identifies which seeds changed,
and `counts` distinguishes changes from missing or added runs. `newFailures` lists
seeds that are not in the baseline and failed. With a `checkRatio`, a seed whose
replay gave another outcome counts as drift, or as a new failure. The report compares
with the baseline only: a failure that the baseline contains passes, so check
`summary.ok` as well. The optional `weights` on the builder and `maxDriftWeight` on
the checker control how much drift you accept.
