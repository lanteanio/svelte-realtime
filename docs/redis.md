# Redis multi-instance

Pass `bus` and `leader` to `realtime()` in `src/hooks.ws.js`. Keep the same `src/live/*.js` handlers on one replica or many.

The bus relays RPC `ctx.publish` and [`ctx.signal`](signals.md) calls, cron ticks and the top-level `publish()` helper. It also relays updates from `live.effect`, `live.derived`, `live.aggregate` and `live.webhook`.

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createLeader } from 'svelte-adapter-uws-extensions/redis/leader';

const redis = createRedisClient();
const bus = createPubSubBus(redis);
const leader = createLeader(redis);

const hooks = realtime({
  bus,
  leader: leader.isLeader,
});
export const { open, close, message, unsubscribe, shutdown } = hooks;

export function init(ctx) {
  ctx.platform.redis = redis;
  return hooks.init(ctx);
}

export async function upgrade({ cookies }) {
  const session = await validateSession(cookies.session_id);
  if (!session) return false;
  return { id: session.userId, name: session.name };
}
```

Keep `open`, and delegate to `hooks.init(ctx)` so the framework can arm
subscription authorization and start the subscriber.

## Signals

Upgrade Realtime and the Redis extensions on all workers together. Both
Redis buses accept `__signal:<userId>` by default. Anyone who can publish on
the Redis channel can send a signal. Restrict publish access to trusted
workers. Explicit `allowSystemTopics: false` keeps signals within the process.
Remove that option to relay signals without opening other reserved topics.

On the sharded bus, [`enableSignals(ws)`](signals.md#across-redis-instances)
follows the user's topic automatically. Keep the Realtime `close` hook to
release it. With the default `shardKey`, each worker needs one shard
subscription per connected user with signals enabled. A pending subscription
counts toward the bus's topic limit. Remote delivery starts when Redis
confirms it.

With `svelte-realtime@0.6.0-next.93` and the updated extensions, explicitly
`await bus.activate(ctx.platform)` in `init` on every worker. The classic bus
then relays signals across instances. That Realtime release does not follow
signal topics on the sharded bus, so signals still use the adapter's relay
between workers in the same process.

## Share room lists between instances

`ctx.platform.redis` gives `live.room` and `live.multiplayer` one shared
list of members, owners and open rooms. Without it messages still reach every
instance, but the online list differs from one instance to the next.

Pass the extensions client itself so its `keyPrefix` applies to these keys.
Passing the raw `redis.redis` client keeps the previous unprefixed keys. If
you switch an existing deployment to a prefix, update all workers together.
The new namespace starts with empty lists until clients rejoin.

Rooms change these lists with Lua scripts. If your Redis limits commands with an
ACL, allow `EVAL`, `EVALSHA` and `SCRIPT`.

`createPresence` from the extensions is a separate list for rosters you manage
yourself. Rooms do not use it.

## Start and stop the subscriber

The returned `init(ctx)` awaits `bus.activate(ctx.platform)` when available.
If you wrap `init`, return or await its result. A failed subscription rejects
startup and Realtime calls `deactivate` when available to cancel retries.
The exported `shutdown` hook stops this subscriber after the drain. It does
not [release the lease of the leader](#when-a-server-stops). Existing
explicit activation of the extensions bus on the same platform is idempotent.

A bus that wraps values for serialization can expose `resolvePublishData(data)`
to return the original value for local effects, derived streams, aggregates
and room enumeration filters. Return unrelated values unchanged. The adapter
still receives the wrapped data. With older buses that omit this method,
observers receive whatever the bus passes to the platform, including any
wrapper it uses for explicit commit callbacks.

## When a server stops

The leader holds a lease in Redis. While no server holds it, [cron jobs](cron.md#when-the-leader-changes) wait, [outbound webhooks](outbound-webhooks.md#cluster-delivery-and-retries) are lost and watchers with `leaderOnly: true` skip their events.

- **Extensions after `0.6.0-next.66`** release the lease when the Redis client closes, which `createRedisClient` does on every clean stop. The examples on this page need no further line. With `autoShutdown: false` the lease is released when you call `redis.quit()`.
- **`0.6.0-next.66` and older, 0.5 included,** never release it by themselves. Add `onShutdown(() => leader.stop())` with `onShutdown` from `svelte-realtime/server`, or no server leads for 20 to 40 seconds after each deploy. In svelte-realtime 0.5, which has no `onShutdown`, call `await leader.stop()` in an exported `shutdown` function.

`onShutdown(() => leader.stop())` is useful with every version: it releases the lease right after the [drain](graceful-shutdown.md), before the client closes.

## Tell clients about a Redis outage

The client's [`health` and `degradation` stores](connection-state.md) follow
notices from the bus. They are opt-in and need two things on the server: a bus
with a `breaker`, and a call to `bus.hooks.open(ws, ctx)` next to the Realtime
`open`. Without both, `health` stays `'healthy'` during an outage.

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
import { createCircuitBreaker } from 'svelte-adapter-uws-extensions/breaker';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';

const bus = createPubSubBus(createRedisClient(), { breaker: createCircuitBreaker() });
const hooks = realtime({ bus });
export const { init, message, close, unsubscribe, shutdown } = hooks;

export function open(ws, ctx) {
  hooks.open(ws, ctx);
  bus.hooks.open(ws, ctx);
}
```

The extra call subscribes the socket to the bus's system channel, which uses a
subscription slot. Ordinary cross-instance delivery works without it. The
breaker opens after five failed Redis commands in a row by default. An instance
that only receives sends no commands, so its clients see no notice.

## Close connections on every server

The bus does not carry `live.revoke`. See [revocation on several servers](revoke.md#several-servers).

## Sharded bus

`createShardedBus` sends each topic over a Redis channel of its own, which pays
off in a [Redis Cluster with many topics](https://github.com/lanteanio/svelte-adapter-uws-extensions/blob/main/docs/extensions/sharded-pubsub.md#when-to-use-which-bus).
It takes the place of `createPubSubBus` and needs Redis 7:

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createShardedBus } from 'svelte-adapter-uws-extensions/redis/sharded-pubsub';

export const { open, close, message, unsubscribe, init, shutdown } = realtime({
  bus: createShardedBus(createRedisClient())
});
```

A worker receives only the topics it follows. Realtime follows the topic of
every stream and room that a page of this worker has open, and leaves it when
the last page does, so export `unsubscribe` and `close`. The first page of a
topic waits for the answer of Redis before its data is loaded. If Redis refuses
the topic, the page gets `UNAVAILABLE` and the server logs
[`reactive.source.follow-failed`](errors.md#diagnostic-reactive.source.follow-failed).
This works with [manual wiring](#manual-wiring) too.

### Topics that pages join without a stream

If your own code calls `platform.subscribe(ws, topic)`, for example in `open`,
add the hooks of the bus. They count for themselves, so a topic can also belong
to a stream:

<!-- doc-code: ambient names="realtime, bus" -->
```js
// src/hooks.ws.js
const hooks = realtime({ bus, subscribe: bus.hooks.subscribe });
export const { open, message, subscribe, init, shutdown } = hooks;

export function unsubscribe(ws, topic, ctx) {
  hooks.unsubscribe(ws, topic, ctx);
  return bus.hooks.unsubscribe(ws, topic);
}

export function close(ws, ctx) {
  hooks.close(ws, ctx);
  return bus.hooks.close(ws);
}
```

`bus.hooks.subscribe` allows every topic. If you have a `subscribe` check of your
own, for example for [topics that a page subscribes to itself](0.6-upgrade.md#topics-that-a-page-subscribes-to-itself),
call it only for the topics that the check allows.

### Watchers

`realtime({ bus })` loads watcher declarations at startup and follows the
sources of flags, effects, derived streams and aggregates. Each distinct source
costs one subscription per worker even when no page has it open. A failure to
follow these sources rejects startup. With manual `setBus` wiring, call
`bus.followBatch([...sources])` for them after `bus.activate(platform)`.

An ordinary watcher runs on each worker that receives the event. With
`leaderOnly`, every worker follows the static source so leadership can move.
Configure a leader callback on every worker for this restriction to apply.
Only the leader runs the effect or derived calculation and publishes the
aggregate output. Other workers also fold events into the aggregate so
they have current state on promotion.

A derived stream with dynamic sources follows them while a local view is
open. If the bus refuses a source, the join fails with `UNAVAILABLE`. Choose
static sources when a leader must compute even without a local view.
See [outbound webhooks](outbound-webhooks.md) for webhook-only sources.

## One server without Redis

Single-replica is the same file with no config:

```js
// src/hooks.ws.js (single-replica)
import { realtime } from 'svelte-realtime/server';
export const { open, close, message, unsubscribe, init, shutdown } = realtime();
export async function upgrade({ cookies }) {
  const session = await validateSession(cookies.session_id);
  if (!session) return false;
  return { id: session.userId, name: session.name };
}
```

For process exit and development reloads, [export the shutdown hook](graceful-shutdown.md).

## Manual wiring

For a per-route bus, custom hook composition or conditional cluster setup, wire the hooks individually. When you supply a bus, `live.effect`, `live.derived` and `live.aggregate` use it automatically at publish time.

Call `setBus(bus)` before each activation on every worker, including workers
that only send signals. Call `setBus(null)` before `await bus.deactivate()`
so connections from this activation cannot release a later subscription.
If sockets stay open across a restart or a change of bus, call
`enableSignals(ws)` again after the new subscriber starts.

```js
// src/hooks.ws.js (manual primitives)
export { unsubscribe } from 'svelte-realtime/server';
import { setBus, setCronPlatform, _activateDerived, configureCron, pushHooks, message } from 'svelte-realtime/server';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createLeader } from 'svelte-adapter-uws-extensions/redis/leader';

const redis = createRedisClient();
const bus = createPubSubBus(redis);
const leader = createLeader(redis);

setBus(bus);                          // process-wide bus; reactive seam + RPC auto-wrap + publish() helper all use it
configureCron({ leader: leader.isLeader });

export { message };
export const open = pushHooks.open;
export const close = pushHooks.close;
export async function init({ platform }) {
  platform.redis = redis;             // shared lists for live.room and live.multiplayer
  await bus.activate(platform);
  await setCronPlatform(platform);    // loads the modules with stream policies
  _activateDerived(platform);
}

export async function shutdown() {
  await leader.stop();
  setBus(null);
  await bus.deactivate();
}

export async function upgrade({ cookies }) {
  const session = await validateSession(cookies.session_id);
  if (!session) return false;
  return { id: session.userId, name: session.name };
}
```

Both `setBus(bus)` and `configureCron({ bus })` set the same bus. You only need one of them.

A custom `ClusterBus.wrap(platform)` can return a platform whose `publish`, `publishBatched` or `batch` method returns a promise of the adapter's admission result. Return that promise for queued `ctx.publish()` calls and list publishes so Realtime can observe a rejection. A rejected asynchronous relay on these routes is reported as [`publish.deferred.failed`](errors.md#diagnostic-publish.deferred.failed), independently of the handler result. A bus with only `publish` can omit the other two methods and Realtime sends list entries through `publish` individually. The built-in Redis buses return synchronously.

For diagnostics, read the current bus and platform with `getBus()` and `getPlatform()`. To send an event from outside a framework handler, such as a `+server.js` HTTP endpoint, call the exported `publish(topic, event, data)`.

No changes needed in your live modules either way. `ctx.publish` delegates to whatever composed platform reached the handler, so cluster relay is transparent to user code.

If you already run Postgres and don't need Redis, you can use the [LISTEN/NOTIFY bridge](postgres-notify.md) instead for cross-instance pub/sub.

## What the extensions handle

The Redis extensions from [svelte-adapter-uws-extensions](https://github.com/lanteanio/svelte-adapter-uws-extensions) handle delivery and recovery across instances.

| Feature | Behavior |
| --- | --- |
| Cross-instance pub/sub | Drops echoes from the same instance. A microtask groups publishes from one event loop tick into a single Redis pipeline and round trip. |
| Distributed presence | Heartbeats probe `getBufferedAmount()` to detect dead sockets. A server-side Lua script clears stale Redis entries after a configurable TTL (default 90 seconds). |
| Replay buffers | Lua `INCR` and sorted sets assign sequence numbers atomically for strict per-topic order. A gap triggers a truncation event before the available history replays. |
| Cross-instance rate limiting | Atomic Lua scripts use `redis.call('TIME')` so clock skew between app servers doesn't affect the limit. |
| Circuit breakers | After a configurable number of Redis failures, the breaker moves from healthy to broken. Local delivery continues. In the probing state, one request tests recovery before full traffic resumes. |

## Combined: Redis + rate limiting

For a `beforeExecute` rate limit, replace the factory's `message` with a
custom `createMessage`. Keep the factory's `init` and `shutdown` so it can
start and stop the subscriber.

```js
import { realtime, createMessage, LiveError } from 'svelte-realtime/server';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createLeader } from 'svelte-adapter-uws-extensions/redis/leader';
import { createRateLimit } from 'svelte-adapter-uws-extensions/redis/ratelimit';

const redis = createRedisClient();
const bus = createPubSubBus(redis);
const leader = createLeader(redis);
const limiter = createRateLimit(redis, { points: 30, interval: 10000 });

export const { open, close, unsubscribe, init, shutdown } = realtime({ bus, leader: leader.isLeader });
export async function upgrade({ cookies }) {
  const session = await validateSession(cookies.session_id);
  if (!session) return false;
  return { id: session.userId, name: session.name };
}

export const message = createMessage({
  async beforeExecute(ws, rpcPath) {
    const { allowed, resetMs } = await limiter.consume(ws);
    if (!allowed)
      throw new LiveError('RATE_LIMITED', `Retry in ${Math.ceil(resetMs / 1000)}s`);
  }
});
```

Without a `platform` callback, `createMessage` auto-wraps with whatever `setBus(...)` wired - one source of truth, no double-wrap.
