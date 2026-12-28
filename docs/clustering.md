# Clustering

## Multiple processes (recommended first)

The simplest way to scale across CPU cores or hosts is to run several plain `node build` processes with [Redis](redis.md) behind a load balancer.

```bash
PORT=3001 node build
PORT=3002 node build
```

Plain `ctx.publish(topic, event, data)` calls work unchanged in this mode and relay across instances through the Redis bus.

## Multiple worker threads (`CLUSTER_WORKERS`)

svelte-realtime also works with the adapter's `CLUSTER_WORKERS` mode, which spawns N worker threads in one process. On Linux, workers share the port via `SO_REUSEPORT` and the kernel distributes incoming connections. On macOS and Windows, a primary thread accepts connections and routes them to workers via uWS child app descriptors.

```bash
CLUSTER_WORKERS=2 node build
```

Each worker thread has its own memory. Wherever these pages speak of several instances or servers, a worker thread counts as one.

### What each worker keeps for itself

Which worker a visitor reaches is chance, and a visitor who reconnects can reach another one. With one worker, as in development, everything below works without its option.

**Refused until the state is shared.** Going on would run something twice or lose data. Refused calls answer `UNAVAILABLE` unless the table says otherwise. Each worker logs [`deployment.capability.missing`](errors.md#diagnostic-deployment.capability.missing) once per missing capability for `live.lock`, `live.idempotent`, shared documents (`live.doc`, `live.map`, `live.array`) and room hosts (`owner: true`).

| Feature | Without a shared store | What shares it |
|---|---|---|
| [`live.lock`](concurrency.md#several-workers-or-servers) | Calls with a key are refused | `lock: createDistributedLock(redis)` |
| [`live.idempotent`](idempotency.md#several-workers-or-servers), also for calls from the [offline queue](offline-queue.md) | Calls with a key are refused | `store: createIdempotencyStore(redis)` |
| [`live.doc`, `live.map`, `live.array`](shared-documents.md#running-across-a-cluster) | No document opens | `platform.crdt = createCrdtCluster(redis)` |
| [Room hosts](rooms.md#room-ownership-owner-true) (`owner: true`) | No room has a host, and `ownerOnly` actions answer `FORBIDDEN` | `platform.redis` |
| [`live.aggregate`](aggregate-generations.md) with `forget: 'reset'` | The aggregate does not load, and the page gets `INTERNAL_ERROR`. The log names the option | `realtime({ aggregateGenerationStore })` |
| [`live.forget`](erasure-jobs.md#cluster-erasure) | Rejects with `FORGET_INCOMPLETE` and erases nothing | `startForgetCluster` in every worker |

**Goes on with what one worker knows.** Each worker logs [`deployment.workers.unshared`](errors.md#diagnostic-deployment.workers.unshared) once for each of these when it is first used, and for webhooks when it starts:

| Feature | Without a shared store | What shares it |
|---|---|---|
| [`live.push` and `live.notify`](push.md#cluster-routing) to a user or a session | Reach only connections of the same worker. For anybody else a push answers `NOT_FOUND` and a notify is dropped | `live.configurePush({ remoteRegistry })`, and `open` and `close` of the [registry's hooks](push.md#cluster-routing) in yours. For sessions, also set `sessionIdentify` on the extensions string-key registry |
| `live.push` and `live.notify` to a topic | Reach only subscribers on the same worker | `platform.topicBroadcast = createTopicBroadcast(redis)` |
| Members and lobby of a [room](rooms.md) | A page starts with the people and counts of its own worker. Somebody who reloads or closes one of two tabs can disappear from the lists of all pages while still in the room, and an open room from the lobby | [`platform.redis`](redis.md#share-room-lists-between-instances) |
| [`live.smooth`](smoothed-entities.md#coordinate-workers) | Each worker runs its own copy of the room, with its own ticks, bots and scores | `platform.smooth = createSmoothCluster(redis)` |
| [`ctx.setAlarm`](room-alarms.md#keep-alarms-across-restarts) | Another worker can neither move nor cancel the alarm. If a room sets its alarm on two workers, `onAlarm` runs twice, once at the older time | `configureAlarm({ store })` |
| [Undelivered webhooks](outbound-webhooks.md#dead-letter-queue) with `deadLetter: true` | Every worker lists and replays only its own | `deadLetter: createDeadLetter(redis)` |

**Counts or runs per worker, without a message:**

| Feature | What that means |
|---|---|
| [Cron jobs](cron.md) | Every worker runs every job, unless a `leader` is set |
| [`live.rateLimit`](rate-limiting.md), [`live.rateLimits`](rate-limiting.md#registry-level-rate-limiting), [upload limits](uploads.md#admission-limits), [`live.breaker`](circuit-breaker.md) | Every worker counts on its own. For calls there is a [limit in Redis](rate-limiting.md#global-rate-limiting-with-redis) |
| [`ctx.publishThrottled` and `ctx.publishDebounced`](throttle-debounce.md) | Every worker has its own timer, so pages can end with different last values when two workers publish to one topic |
| [`coalesceBy`](stream-options.md#coalesced-delivery) | With `sendCoalesced`, a worker can keep the latest pending value per socket, topic and key. Relayed updates also need `relayCoalesced` or they use ordinary fan-out even on the sending worker |
| `ctx.compensate` in a room | A worker knows only the states after actions that ran on it |
| [`introspect()`](introspection.md), [`live.metrics`](metrics.md) | Show the worker that answers. The adapter adds up its own metrics over all workers |
| [`shortCodes`](rooms.md#unguessable-join--share-codes-shortcodes) without `secret` | A code of one worker means nothing to another one. Set `secret` |

These lines come only with more than one I/O worker. With one I/O worker next to compute workers, all visitors share its memory. Only `live.lock` counts the compute workers too, because a cron job there can take the key of a call, and a push from a compute worker needs its option, because no visitor is connected there. A compute worker also has its own list of undelivered webhooks.

### Publishing

A publish needs no option. The event reaches the pages of every worker once, and the events of one worker arrive in the order it sent them. Each worker has its own memory, so keep a value that several workers change in a database or in Redis.

### Two workers at the same moment

Two visitors press a button at the same moment, each on another worker. Both events reach every page, but some pages can get them in the opposite order. A page that keeps the last event then shows the older value until the next event for it, or until it loads the stream again. A [bus](redis.md) does not change that, and separate processes behave the same.

Give such a value a number that only grows and name it with [`rowVersion`](merge-strategies.md#ordering-writes-to-one-row). Publish each save as `created`, also for a row that exists: it replaces the row on the page unless that one is newer. A page ignores an `updated` for a row it does not have, so an `updated` that arrives before the `created` of a new row would be lost. A single value becomes a list with one row:

<!-- doc-code: ambient names="live, db" -->
```js
export const counter = live.stream('count', async () => {
  return [{ id: 1, n: await db.counter.get() }];
}, { merge: 'crud', key: 'id', rowVersion: 'n' });

export const increment = live(async (ctx) => {
  const n = await db.counter.increment();
  ctx.publish('count', 'created', { id: 1, n });
  return n;
});
```

The page reads `counter.current[0].n`.

| Stream | When two workers change the same thing at the same moment |
|---|---|
| `merge: 'crud'` with `rowVersion`, each save published as `created` | Every page ends with the newest row |
| The same, `updated` | Right for a row that the page has. A page without the row ignores the event and can keep an older `created` that comes later |
| The same, `deleted` | A late `created` can bring the row back, because its version went with it. Publish the row as `created` with a mark such as `deleted: true` and a higher version, and hide marked rows in the page |
| `merge: 'crud'` without `rowVersion`, `merge: 'set'`, also in rooms and channels | Pages can keep the older value |
| [`live.flag()`](feature-flags.md) | Pages can keep the older value, unless the workers have a bus and share a replay store |
| `merge: 'latest'` | Every page has every event, not always in the same order |
| `merge: 'presence'` and `merge: 'cursor'` | The last event for a key stays. This is right as long as one worker publishes for each key |

A `created` also adds the row to a page that has not loaded it yet, for example in a list with `loadMore`.

Nothing can go wrong while each value is published from one worker at a time, for example by a [cron job](cron.md) with a leader. A stream with [`staleAfterMs`](stream-lifecycle.md#staleness-watchdog-and-per-stream-onerror) loads again after a quiet time and puts such pages right.

When a stream is declared where this can happen, each worker logs [`publish.order.unrelayed`](errors.md#diagnostic-publish.order.unrelayed) once.

### Numbers and reconnects

The relay between workers cannot carry sequence numbers, because each worker would count on its own. What that means for a stream:

| Stream | Without a bus | With [`realtime({ bus })`](redis.md) |
|---|---|---|
| Any stream without the options below | A page that was offline loads the stream again, as with one worker | The same |
| [`replay: true`](delta-sync.md#replay) | A page that was offline loads the stream again. Events are still stored | A page that was offline gets the events it missed, if all workers share the [replay store](delta-sync.md) in Redis or PostgreSQL |
| [`delta.fromSeq`](delta-sync.md#sequence-based-reconnect-with-deltafromseq) with `ctx.publish(..., { seq: row.seq })` | A page that was offline loads the stream again | The number arrives, and the page resumes from it |

If a replay store or a number needs a bus that is not there, each worker logs [`publish.sequence.unrelayed`](errors.md#diagnostic-publish.sequence.unrelayed) once. The adapter's replay plugin keeps events in the memory of one worker and refuses to start with several.

A source that hands each event to every worker by itself, such as a database listener in each of them, publishes with `{ seq: row.seq, relay: false }` and keeps its numbers without a bus.

`ctx.platform.publishWire` and `publishWireBatch` belong to the adapter and still need `{ seq: false }` with several workers.

### A number for each worker

All workers of a server share one environment, so an ID from `process.env` is the same in each of them. Where every worker needs its own, for example for [revocation](revoke.md#several-servers), give each one a number. When a worker stops or crashes, its replacement can take the number over.

```js
// src/lib/server/cluster.js
export default function primaryInit() {
  return { numbers: new SharedArrayBuffer(4 * 128) };
}
```

```js
// src/lib/server/worker-number.js
import { isMainThread } from 'node:worker_threads';

let number = isMainThread ? 0 : undefined;

/** A number that no other running worker of this server has. */
export function workerNumber(workerData) {
  if (number === undefined) {
    if (!workerData?.numbers) throw new Error('Set websocket.primaryInit to src/lib/server/cluster.js');
    const taken = new Int32Array(workerData.numbers);
    number = taken.findIndex((_, i) => Atomics.compareExchange(taken, i, 0, 1) === 0);
    process.once('exit', () => Atomics.store(taken, number, 0));
  }
  return number;
}
```

Set `websocket: { primaryInit: './src/lib/server/cluster.js' }` in the adapter options and call `workerNumber(workerData)` in the `init` hook, which receives `workerData`. Without `CLUSTER_WORKERS` the number is 0. With Vite 8, `svelte-adapter-uws` 0.6.0-next.99 needs `esbuild` as a development dependency to bundle this file. Later versions do not.

### Restarts and shutdown

Workers receive a health check every 10 seconds. A worker that fails to respond within 30 seconds is terminated and restarted. The retry delay grows exponentially from 100 ms to 5 seconds. After 50 unsuccessful restart attempts, the process exits.

On `SIGTERM` or `SIGINT`, the primary stops accepting connections and signals all workers to shut down. It waits for workers to finish requests and close WebSockets with code 1001 (Going Away) so clients can reconnect to another instance.

| Method | Cross-worker? | Notes in `live()` |
|---|---|---|
| `ctx.publish()` | Yes (relayed) | No option needed |
| `ctx.platform.send()` | N/A (single ws) | Safe for the calling connection |
| `ctx.platform.sendTo()` | **No** (local only) | Use with caution |
| `ctx.platform.subscribers()` | **No** (local only) | Use with caution |
| `ctx.platform.connections` | **No** (local only) | Use with caution |

`ctx.publish()` relays across workers, and across separate processes with [Redis](redis.md). For targeted messaging, prefer `publish()` with a user-specific topic over `sendTo()`.

### What server code sees of other workers

The relay between worker threads reaches open pages only. Server code on another worker sees an event only through a bus. Wire the [Redis bus](redis.md) between worker threads too, or run several processes with it, if your application uses `live.flag`, `live.aggregate` or a `live.derived` with dynamic sources.

| | Worker threads without a bus | Redis bus, pub/sub or sharded |
|---|---|---|
| Open pages | Get every event | Get every event |
| [`live.flag()`](feature-flags.md): `.get()` and the value a new page loads | Only values set on the same worker, unless the workers share a replay store | Every value |
| [`live.derived()`](derived-streams.md) with fixed sources | The worker that published computes the value for all pages | Every worker computes |
| `live.derived()` with dynamic sources | Only events published on a worker that has a page with this view open | Every event |
| [`live.aggregate()`](aggregates.md) | Each worker counts its own events and sends that count to all pages | Every worker counts every event |
| [`live.effect()`](effects.md) | Once, on the worker that published. With `leaderOnly` only if that worker leads | Once per worker, or once with `leaderOnly` |
| [`live.webhooks.outbound()`](outbound-webhooks.md) | Once, from the worker that published. With a leader only if that worker leads | Once per worker, or once with a leader. On a [sharded bus](redis.md#sharded-bus) only for topics that the worker follows |
