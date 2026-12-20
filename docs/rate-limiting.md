# Rate limiting

## Per-function rate limiting

`live.rateLimit()` counts calls in a sliding window on each worker. For a shared limit across replicas, use `svelte-adapter-uws-extensions/redis/ratelimit`.

Set `points` and `window` to positive finite numbers. The window is in milliseconds. You can also supply a `key(ctx)` function. Any other option, including `interval` or `store`, throws at declaration.
<!-- doc-code: ambient names="live" -->
```js
export const sendMessage = live.rateLimit({ points: 5, window: 10000 }, async (ctx, text) => {
  const msg = await db.messages.insert({ userId: ctx.user.id, text });
  ctx.publish('messages', 'created', msg);
  return msg;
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
