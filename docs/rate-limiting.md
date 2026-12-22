# Rate limiting

## Per-function rate limiting

`live.rateLimit()` counts calls in a sliding window on each worker. For a shared limit across replicas, use `svelte-adapter-uws-extensions/redis/ratelimit`.

Set `points` and `window` to positive finite numbers. The window is in milliseconds. You can also supply a `key(ctx)` function and a `name`. The key is used at once, so `key` must be synchronous and return a string or a number, such as `ctx.user.id`: an async function is refused at declaration, and a call whose key is a promise or a plain object fails. An array or an id object with a text of its own works. When the key is `undefined` or `null`, all such callers share one limit, and development warns once. Any other option, including `interval` or `store`, throws at declaration.
<!-- doc-code: ambient names="live" -->
```js
export const sendMessage = live.rateLimit({ points: 5, window: 10000 }, async (ctx, text) => {
  const msg = await db.messages.insert({ userId: ctx.user.id, text });
  ctx.publish('messages', 'created', msg);
  return msg;
});
```

Each route has its own budget, also when the limiter sits behind a function of your own, such as `live(audited(live.rateLimit(...)))`. One limiter that a guard, a middleware or several handlers call keeps a single budget for all of them.

Put a burst limit inside a long one to have both. Each counts by itself, and the outer one counts the calls that the inner one refuses:

<!-- doc-code: ambient names="live, handler" -->
```js
export const send = live.rateLimit({ points: 100, window: 60_000 },
  live.rateLimit({ points: 1, window: 1_000 }, handler));
```

Create a limiter once, next to your handlers. One that you create inside a call, for example with other `points` for each plan, counts together with all others created around the same handler code with a `window` of about the same length. One that you create earlier and keep, for example for each connection, counts by itself, so a user who connects again starts afresh. That ends after a hundred limiters around the same handler code: later ones count together. Set a `name` (1 to 128 printable ASCII characters without spaces) to avoid both. Limiters with the same `name` share a budget wherever they are created. Give them the same `window`: a limiter with a short window ends the count of one with a long window. A `window` that is computed for each call, such as the time until midnight, ends its own count in the same way as it shrinks. Use a fixed `window` and put the date into `key` instead.

<!-- doc-code: ambient names="live, guard" -->
```js
export const _guard = guard(async (ctx) => {
  const points = ctx.user.pro ? 100 : 10;
  await live.rateLimit({ name: 'plan', points, window: 60_000 }, () => {})(ctx);
});
```

## Registry-level rate limiting

For the common case of "a default for everyone, with a few path overrides and a few exemptions" you can configure the registry once at startup with `live.rateLimits()`:

```js
// hooks.ws.js or any startup module
import { live } from 'svelte-realtime/server';

live.rateLimits({
  default: { points: 200, window: 10_000 },
  overrides: {
    'chat/sendMessage': { points: 50, window: 10_000 },
    'orders/create':    { points: 5,  window: 60_000 }
  },
  exempt: ['presence/moveCursor', 'cursor/move']
});
```

## Which limit applies

JSON and binary RPCs, upload starts and binary smooth commands use this order. Stream subscriptions are outside this limiter.

1. Skip paths in `exempt`.
2. An outermost `live.rateLimit(...)` bypasses the registry.
3. For an inner limiter below `live.scoped`, `live.validated`, `live.lock`, `live.idempotent` or `live.breaker`, charge the registry first. Early refusals and short circuits keep that charge. Calls reaching the limiter get a refund before the inner check. Only calls it admits count there.
4. Otherwise use `overrides[path]`, then `default`, then no limit.

Pass `null` to clear the registry.

## How many callers fit

Each worker keeps one window per limited path and caller, or per custom key. Guests and signed-in callers have 5,000 windows each, and `live.rateLimit()` uses the same table. When the table is full, a new caller gets `RATE_LIMITED` on the first call. Callers who already have a window are not affected.

If you expect more callers, raise `maxBuckets`:

```js
import { live } from 'svelte-realtime/server';

live.rateLimits({
  default: { points: 200, window: 10_000 },
  maxBuckets: 50_000
});
```

A window takes about 200 bytes for a signed-in caller and 500 bytes for a guest. With a tenant resolver, 1,000 more windows (or a fifth of `maxBuckets`, if that is less) stay open for tenants with fewer than 50 windows.

Every `live.rateLimits()` call replaces the whole config. A later call without `maxBuckets` goes back to 5,000.

Set `overflow: 'evict'` to admit a new caller by dropping a window instead. The limiter looks at up to 64 windows of the same pool and tenant and drops the least used one. It never drops a window that is used up. If it finds nothing to drop, it refuses the call.

A dropped window starts again at zero. Someone who can open many guest sockets, accounts or custom keys can use this to reset a limit before it is used up. Keep the default `'reject'` when a limit protects a login or a payment. The setting applies to every limit on the worker.

## Global rate limiting with Redis

Use the `beforeExecute` hook with the rate limit extension for one limit across all instances.

```js
import { realtime, createMessage, LiveError } from 'svelte-realtime/server';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createRateLimit } from 'svelte-adapter-uws-extensions/redis/ratelimit';

const redis = createRedisClient();
const limiter = createRateLimit(redis, { points: 30, interval: 10000 });
export const { open, close, unsubscribe, init, shutdown } = realtime();
export const message = createMessage({
  async beforeExecute(ws, rpcPath) {
    const { allowed, resetMs } = await limiter.consume(ws);
    if (!allowed)
      throw new LiveError('RATE_LIMITED', `Too many requests. Retry in ${Math.ceil(resetMs / 1000)}s`);
  }
});
```

### Share limits with binary commands

The example above covers JSON calls. To apply the same policy to binary smooth commands, pass the hook as `realtime({ message: createMessage(options) })` and export both `open` and `message` from that call.

Generated smooth views use JSON by default. For the fixed hook configuration, pass `binaryCommands: true` to `smooth(...)`. Pass the original context through any `open` wrapper.

Generated clients use JSON when the adapter lacks binding support, the mounted hook is unknown, or a custom hook dispatches through `handleRpc`. See [the smooth upgrade notes](0.6-upgrade.md#collaborative-state).
