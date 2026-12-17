# Idempotency keys

Microtask deduplication only collapses calls within the same tick. For durable safety against retries that span reconnects, tab reloads, or offline replay, wrap the handler with `live.idempotent(config, fn)`. Identical calls (by key) return the cached result without re-running the handler.

```js
// Server: server-derived key (Stripe-style)
import { live } from 'svelte-realtime/server';

export const createOrder = live.idempotent(
  { keyFrom: (ctx, input) => `order:${ctx.user.id}:${input.clientOrderId}`, ttlSeconds: 48 * 3600 },
  live.validated(OrderSchema, async (ctx, input) => {
    return db.orders.insert({ userId: ctx.user.id, ...input });
  })
);
```

```js
// Client: envelope-supplied key (uuid per intent)
import { createOrder } from '$live/orders';

const intentId = crypto.randomUUID();
const order = await createOrder.with({ idempotencyKey: intentId })(payload);
```

## Choose and reuse a key

Realtime uses `keyFrom(ctx, ...args)` when defined, then the client envelope's `idempotencyKey`. Without a key the wrapper does nothing.

| Result | Next step |
| --- | --- |
| Successful handler and commit | Reuse the key with the same arguments to get the cached result. |
| Handler throws before commit | The slot is released. The next caller runs the handler again. |
| `IDEMPOTENCY_COMMIT_UNKNOWN` | The handler already ran. A lost acknowledgement can hide a durable commit. The slot stays intact. Reconcile the effect before retrying. |
| `IDEMPOTENCY_KEY_REUSED` | The request payload changed. Send the original arguments or start a new operation with a fresh key. Fingerprints ignore object key order. |

## Storage and capacity

The in-process store shares 10,000 slots between running calls and cached results, divided by tenant and identity. At its own limit a caller can replace its oldest cached envelope result. A `keyFrom` result can be shared and is never replaced.

At a store, tenant or reserve limit, or with nothing replaceable, a new key gets `IDEMPOTENCY_CAPACITY` before execution. Cached results stay. See the [capacity model](capacity.md) for `retryAfter` and eviction rules.

For multiple instances, pass `store: createIdempotencyStore(redis)` from `svelte-adapter-uws-extensions/redis/idempotency` or use `svelte-adapter-uws-extensions/postgres/idempotency`.

The stored key is built from the RPC path, the tenant and your key, plus the caller for an envelope key. When a release changes how that key is built, the [changelog](../CHANGELOG.md) says so, and old and new instances do not share durable results across the change: during a rolling deploy a retry that reaches the other version runs the handler again, and results stored before the upgrade are not found after it.

## Concurrent requests and isolation

A duplicate waits for the active handler in memory and receives its result, even when `ttlSeconds: 0` or a concurrent `live.forget` keeps that result out of the cache. If the active handler throws, one waiting duplicate runs the handler. For stores that report a pending slot, Realtime polls with backoff for up to five seconds, including follow-up reads. Retry `IDEMPOTENCY_IN_PROGRESS` with the same key and payload. The original handler continues.

Each RPC path and tenant gets separate slots.

- Authenticated envelope keys also include caller identity. An envelope key containing ASCII control characters fails with `INVALID_REQUEST`.
- Anonymous envelope keys share a segment separate from authenticated callers. Generate a random UUID per intent.
- With `keyFrom`, include `ctx.user` in your key for per-user isolation. Omit it for intentionally shared work such as an organization-wide daily job.

> **Choosing a key.** Use `keyFrom` for `live.idempotent` and `key` for `live.lock` (a string or a function). If you mix up the options, registration throws an error naming the right helper.
>
> ```
> [svelte-realtime] live.idempotent: unknown config field 'key'. Allowed: keyFrom, store, ttlSeconds, ttl. Hint: live.lock uses 'key' but live.idempotent uses 'keyFrom' (the names diverged historically).
> ```

| Option | Default | Description |
|---|---|---|
| `keyFrom` | - | `(ctx, ...args) => string \| null \| undefined`. A `null`/`undefined` result runs the handler without the cache; the envelope key is used only when `keyFrom` is not set |
| `store` | in-process | Any object exposing `acquire(key, ttlSec)` matching the extensions store contract |
| `ttlSeconds` | `172800` (48h) | Non-negative integer TTL in seconds. `0` skips the cache write. With the in-process store, duplicates that arrive while the first call runs share its result; later calls run the handler again |
| `ttl` | - | Alias for `ttlSeconds` (in seconds). Setting both to different values throws at registration |

`__rpc().with({ ... })` composes options on the same surface:

```js
// Compose idempotency + per-call timeout
await createOrder.with({ idempotencyKey: id, timeout: 60_000 })(payload);
```

| `.with({})` option | Description |
|---|---|
| `idempotencyKey` | Carried in the envelope for `live.idempotent` (ASCII control chars rejected with `INVALID_REQUEST`; isolated between anonymous and authenticated callers) |
| `timeout` | Per-call timeout in ms; overrides the function declaration and global `configure({ timeout })` default. Sleep-detect threshold scales with the override |

Declare client budgets with `live(fn, { timeout })`; per-call overrides win over function and app defaults. See [client timing](client-timing.md) for precedence, stream/upload semantics, and build-time option requirements.
