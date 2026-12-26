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

With more than one worker, `live.lock` needs its [`lock` option](concurrency.md#several-workers-or-servers). Without it, its calls are refused.

### Publishing

Publish as with one worker. The event reaches the pages of every worker once, and the events of one worker arrive in the order it sent them.

<!-- doc-code: ambient names="live, db" -->
```js
export const increment = live(async (ctx) => {
  const n = await db.counter.increment();
  ctx.publish('count', 'set', n);
  return n;
});
```

Each worker has its own memory. Keep a value that several workers change in a database or in Redis, as above. Two workers that publish to one topic at the same moment can reach two pages in different order. For rows, [`rowVersion`](merge-strategies.md) lets the page keep the newer one.

The relay between workers cannot carry sequence numbers, because each worker would count on its own. What that means for a stream:

| Stream | Without a bus | With [`realtime({ bus })`](redis.md) |
|---|---|---|
| Any stream without the options below | Works the same. A page that was offline loads the stream again | Works the same |
| [`replay: true`](delta-sync.md#replay) | A page that was offline loads the stream again. Events are still stored | A page that was offline gets the events it missed, if all workers share the [replay store](delta-sync.md) in Redis or PostgreSQL |
| [`delta.fromSeq`](delta-sync.md#sequence-based-reconnect-with-deltafromseq) with `ctx.publish(..., { seq: row.seq })` | A page that was offline loads the stream again | The number arrives, and the page resumes from it |

If a replay store or a number needs a bus that is not there, each worker logs [`publish.sequence.unrelayed`](errors.md#diagnostic-publish.sequence.unrelayed) once. The adapter's replay plugin keeps events in the memory of one worker and refuses to start with several.

A source that hands each event to every worker by itself, such as a database listener in each of them, publishes with `{ seq: row.seq, relay: false }` and keeps its numbers without a bus.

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
| [`live.webhooks.outbound()`](outbound-webhooks.md) | Once, from the worker that published. With a leader only if that worker leads | Once per worker, or once with a leader. On a sharded bus only for topics that the worker follows |

Each worker keeps its own list of room members. Set [`platform.redis`](redis.md#share-room-lists-between-instances) so `live.room` and `live.multiplayer` show one list, even on a single machine with several workers.

A room host (`owner: true`) needs that shared list. With several workers and no `platform.redis`, no room has a host and `ownerOnly` actions answer `FORBIDDEN`; each worker logs the reason once. See [room ownership](rooms.md#room-ownership-owner-true).
