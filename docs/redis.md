# Redis multi-instance

Pass `bus` and `leader` to `realtime()` in `src/hooks.ws.js`. Keep the same `src/live/*.js` handlers on one replica or many.

The bus relays RPC `ctx.publish` calls, cron ticks and the top-level `publish()` helper. It also relays updates from `live.effect`, `live.derived`, `live.aggregate` and `live.webhook`.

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

export function upgrade({ cookies }) {
  return validateSession(cookies.session_id) || false;
}
```

Keep `open`, and delegate to `hooks.init(ctx)` so the framework can arm
subscription authorization and start the subscriber.

## Share room lists between instances

`ctx.platform.redis` gives `live.room` and `live.multiplayer` one shared
list of members, owners and open rooms. Without it messages still reach every
instance, but the online list differs from one instance to the next.

Pass the extensions client itself so its `keyPrefix` applies to these keys.
Passing the raw `redis.redis` client keeps the previous unprefixed keys. If
you switch an existing deployment to a prefix, update all workers together.
The new namespace starts with empty lists until clients rejoin.

`createPresence` from the extensions is a separate list for rosters you manage
yourself. Rooms do not use it.

## Start and stop the subscriber

The returned `init(ctx)` awaits `bus.activate(ctx.platform)` when available.
If you wrap `init`, return or await its result. A failed subscription rejects
startup and Realtime calls `deactivate` when available to cancel retries.
The exported `shutdown` hook stops this subscriber after the drain. Existing
explicit activation of the extensions bus on the same platform is idempotent.

A bus that wraps values for serialization can expose `resolvePublishData(data)`
to return the original value for local effects, derived streams, aggregates
and room enumeration filters. Return unrelated values unchanged. The adapter
still receives the wrapped data. With older buses that omit this method,
observers receive whatever the bus passes to the platform, including any
wrapper it uses for explicit commit callbacks.

Health notifications are opt-in. To enroll a socket in the broadcast bus's
system channel, keep the Realtime `open(ws, ctx)` call and also call
`bus.hooks.open(ws, ctx)`. This uses a subscription slot. Ordinary
cross-instance delivery works without this extra subscription.

With `redis/sharded-pubsub`, activation alone follows no topic. Use the
bus's `subscribe` and `subscribeBatch` hooks to follow shard channels, and
call both the Realtime and bus hooks on `unsubscribe` and `close`. Preserve
the original subscription hooks when exporting them. If you have custom
authorization, follow only topics your application has authorized.

Single-replica is the same file with no config:

```js
// src/hooks.ws.js (single-replica)
import { realtime } from 'svelte-realtime/server';
export const { open, close, message, unsubscribe, init, shutdown } = realtime();
export function upgrade({ cookies }) {
  return validateSession(cookies.session_id) || false;
}
```

For process exit and development reloads, [export the shutdown hook](graceful-shutdown.md).

## Manual wiring

For a per-route bus, custom hook composition or conditional cluster setup, wire the hooks individually. When you supply a bus, `live.effect`, `live.derived` and `live.aggregate` use it automatically at publish time.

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
  setCronPlatform(platform);
  _activateDerived(platform);
}

export async function shutdown() {
  await leader.stop();
  await bus.deactivate();
}

export function upgrade({ cookies }) {
  return validateSession(cookies.session_id) || false;
}
```

`setBus(bus)` and `configureCron({ bus })` write the same backing state; pick whichever reads better at the call site. `getBus()`, `getPlatform()`, and `publish(topic, event, data)` are exported for diagnostics and for publishing from outside a framework handler (e.g. a `+server.js` HTTP endpoint).

No changes needed in your live modules either way. `ctx.publish` delegates to whatever composed platform reached the handler, so cluster relay is transparent to user code.

If you already run Postgres and don't need Redis, you can use the [LISTEN/NOTIFY bridge](postgres-notify.md) instead for cross-instance pub/sub.

## What the extensions handle

When you add the Redis extensions from [svelte-adapter-uws-extensions](https://github.com/lanteanio/svelte-adapter-uws-extensions), you get:

- **Cross-instance pub/sub** with echo suppression (messages from the same instance are dropped on receive) and microtask-batched Redis pipelines (multiple publishes in one event loop tick become a single Redis roundtrip)
- **Distributed presence** with heartbeat-based zombie cleanup - dead sockets are detected by probing `getBufferedAmount()`, and stale Redis entries are cleaned server-side by a Lua script after a configurable TTL (default 90s)
- **Replay buffers** with atomic sequence numbering via Lua `INCR` + sorted sets - per-topic ordering is strict, and gap detection triggers a truncation event before replaying what's available
- **Cross-instance rate limiting** via atomic Lua scripts that use `redis.call('TIME')` to avoid clock skew between app servers
- **Circuit breakers** with a three-state machine (healthy / broken / probing) - when Redis goes down, the breaker trips after a configurable failure threshold, local delivery continues, and a single probe request tests recovery before resuming full traffic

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
export function upgrade({ cookies }) { return validateSession(cookies.session_id) || false; }

export const message = createMessage({
  async beforeExecute(ws, rpcPath) {
    const { allowed, resetMs } = await limiter.consume(ws);
    if (!allowed)
      throw new LiveError('RATE_LIMITED', `Retry in ${Math.ceil(resetMs / 1000)}s`);
  }
});
```

Without a `platform` callback, `createMessage` auto-wraps with whatever `setBus(...)` wired - one source of truth, no double-wrap.
