# Idempotency keys

Use `live.idempotent(config, fn)` when an RPC might be retried after a
reconnect, a tab reload or offline replay. With the same key and arguments,
a retry gets the cached result without running the handler again.
Microtask deduplication alone covers only calls made in the same tick.

```js
// Server: server-derived key (Stripe-style)
import { live } from 'svelte-realtime/server';

export const createOrder = live.idempotent(
  { keyFrom: (ctx, input) => `order:${ctx.user.id}:${input.clientOrderId}` },
  live.validated(OrderSchema, async (ctx, input) => {
    return db.orders.insert({ ...input, userId: ctx.user.id });
  })
);
```

```js
// Client: make the ID once per order and keep it with the draft, outside the
// click handler. A second click or a retry has to send the same ID, otherwise
// the order is created again.
import { createOrder } from '$live/orders';

export const newDraft = (sku) => ({ clientOrderId: crypto.randomUUID(), sku, quantity: 1 });

export const submit = (draft) => createOrder(draft);
```

Make `clientOrderId` a required field of `OrderSchema`. Without it, all orders of a user would share one key.

If the arguments carry no ID of their own, leave out `keyFrom` and send the key next to them:

```js
// Server: the client supplies the key
import { live } from 'svelte-realtime/server';

export const charge = live.idempotent(
  {},
  live.validated(PaymentSchema, async (ctx, input) => stripe.charge(input))
);
```

```js
// Client: again one key per payment, made outside the click handler
import { charge } from '$live/payments';

export const newPayment = (amount) => ({ key: crypto.randomUUID(), input: { amount } });

export const pay = (payment) => charge.with({ idempotencyKey: payment.key })(payment.input);
```

## Choose and reuse a key

Realtime uses `keyFrom(ctx, ...args)` when defined, then the client envelope's `idempotencyKey`. Without a key the wrapper does nothing.

| Result | Next step |
| --- | --- |
| Successful handler and commit | Reuse the key with the same arguments to get the cached result. |
| Handler throws before commit | The slot is released. The next caller runs the handler again. |
| A `live.breaker` around the handler answers with its `fallback` | The caller gets the fallback and the slot is released. See [circuit breaker](circuit-breaker.md#combine-with-idempotency). |
| `IDEMPOTENCY_COMMIT_UNKNOWN` | The handler already ran. A lost acknowledgement can hide a durable commit. The claim is not released. With a durable store it expires `acquireTtl` (60 seconds by default) after acquisition or the last successful renewal. A later retry runs the handler again unless the commit landed. Reconcile the effect before retrying. |
| `IDEMPOTENCY_RESULT_NOT_KEPT` | The handler ran once, but the store could not keep its answer: it was larger than the store's `maxResultBytes` or has no JSON form. Only the first call was given it. The handler is not run again. Read the result from your own data. |
| `IDEMPOTENCY_KEY_EXPIRED` | The call was sent before and its answer was lost, and the server cannot know any more whether it ran. The handler is not run again. Look the effect up in your own data, then start a new operation with a fresh key if it is missing. See [how long a key is remembered](#how-long-a-key-is-remembered). |
| `IDEMPOTENCY_KEY_REUSED` | The request payload changed. Send the original arguments or start a new operation with a fresh key. Fingerprints ignore object key order. |

## How long a key is remembered

A result is kept for 48 hours, or for `ttlSeconds`. A `store` is given this time with every call, so its own default does not apply. The in-process store also loses its results when the server restarts, and it knows nothing of another process, such as the old server that still runs for a moment during a deploy. If a second run would do harm, pass a Redis or PostgreSQL store.

A browser can repeat a call later than that. Its [offline queue](offline-queue.md#recover-interrupted-replays) keeps stored edits for seven days. So with a Redis or PostgreSQL store, a call from the queue is remembered for as long as the queue can repeat it, up to seven days. Calls made online keep the 48 hours, and a `ttlSeconds` of your own applies to every call.

When the client sends a call again because the answer was lost, it says so. If the server has no result and may have lost one, it refuses the call with `IDEMPOTENCY_KEY_EXPIRED` instead of running the handler a second time. An edit that waited offline and was never sent runs however old it is.

- **How the server knows.** Before the offline queue sends calls, it asks the server for a mark and stores it with each call. The mark holds the time of the server, a random name of its process and a short check value of the signed-in user. A repeat brings it back, so the clock of the device does not matter. Only a call that was first made online has no mark: if the page is closed before the repeat, the next page goes by that clock. The server counts the last hour of the time above (or the last tenth, if that is shorter) as past it, in case the clocks of two servers differ.
- **The in-process store** refuses a repeat of a call that was first sent to another process, before its result was replaced by newer ones of the same caller, or before any `live.forget`.
- **Another user.** Results are kept apart by user, so a call that went up as one user is not repeated as another. If the session has ended meanwhile, the answer is `UNAUTHENTICATED`, and a queue with a `persistKey` [waits for the sign-in](offline-queue.md#when-the-session-has-ended).
- **Keys of your own.** The client knows a repeat by its key: that of the queue, or the one you pass to `.with({ idempotencyKey })` in the same page and in a build with the offline queue. If you store the key yourself and send it again after a reload, or if the key only exists in `keyFrom`, a repeat after the time above runs again. Where that must not happen, such as with a payment, put a unique index on the key as well.

## Storage and capacity

The in-process store shares 10,000 slots between running calls and cached results, divided by tenant and identity. At its own limit a caller can replace its oldest cached envelope result. A `keyFrom` result can be shared and is never replaced.

At a store, tenant or reserve limit, or with nothing replaceable, a new key gets `IDEMPOTENCY_CAPACITY` before execution. Cached results stay. See the [capacity model](capacity.md) for `retryAfter` and eviction rules.

For [several workers or servers](#several-workers-or-servers), pass `store: createIdempotencyStore(redis)` from `svelte-adapter-uws-extensions/redis/idempotency` or use `svelte-adapter-uws-extensions/postgres/idempotency`.

The durable stores have two limits that the in-process store does not have, so a development setup does not show them.

- **Answer size.** They keep an answer of at most `maxResultBytes` (262,144 by default) that has a JSON form. The first call still gets a larger answer, and the handler does not run again; a retry gets `IDEMPOTENCY_RESULT_NOT_KEPT`. Return an id or a count instead of the rows. A retry gets the same code for an answer without a JSON form, such as a BigInt, which cannot be sent to the browser in the first place.
- **Claim time.** `acquireTtl` (60 seconds by default) limits the time between renewals. With a renewable Redis or PostgreSQL slot, `live.idempotent` keeps the claim while the handler runs and the result is being stored. A retry can still time out waiting for the result. If the worker stops, the pending key becomes available within one `acquireTtl` of its last successful renewal. Set the interval long enough to cover database delays and event-loop pauses. A missed deadline can let another worker run the handler again.

A custom store can supply both `renewAfterMs` (a positive integer in milliseconds)
and `renew(): Promise<boolean>` on an acquired slot. The server schedules one
timer per such call, counting from the start of acquisition and then the start of
each renewal. Only extend the current, unexpired owner. Return `false` to stop
renewing if ownership is lost. After a rejected renewal the server tries again
on the same slot and relies on the conditional commit to confirm the result.
Timers stop on completion or failure. With older stores, including extensions
through `0.6.0-next.66`, set `acquireTtl` above the longest call.

Store keys now start with `rpc2:`. They separate the tenant, RPC path, caller and request key without NUL bytes, so PostgreSQL can store them as text. Anonymous calls, authenticated calls and application-defined `keyFrom` values use separate namespaces. Treat the full stored key as opaque.

**Upgrading from 0.5 or from `0.6.0-next.93` and earlier causes a one-time cold miss per durable key.** Rolling back does the same. Old records expire on their normal schedule. During a rolling deploy, old and new workers cannot reuse each other's results. A retry routed to the other version can repeat the effect. Drain outstanding retries before switching workers or enforce uniqueness at the point where the effect commits.

## Several workers or servers

The default store knows only the calls of [one worker thread](clustering.md#what-each-worker-keeps-for-itself). With `CLUSTER_WORKERS` above 1, a retry can reach another worker and would run the handler again. A `live.idempotent` without the `store` option therefore refuses calls with a key there: they answer `UNAVAILABLE` and the handler does not run. A call without a key still runs. Each worker reports [`REALTIME-ERR-DEPLOYMENT-CAPABILITY`](errors.md#realtime-err-deployment-capability) once, when it loads the file, with the reason `idempotency-workers`. Choose one:

- `store: createIdempotencyStore(redis)`, or the PostgreSQL store, shares the results between all workers and servers.
- `store: workerIdempotencyStore` from `svelte-realtime/server` is the default store by name. It keeps the results in each worker, for work that may run once in each.

Several servers with one worker each are not recognized: there a retry that reaches another server runs the handler again. Where that must not happen, such as with a payment, also put a unique index on the key.

## Concurrent requests and isolation

With the in-process store, a duplicate waits for the active handler and
shares its result. This works even if `ttlSeconds: 0` or a concurrent
`live.forget` prevents caching. If a breaker answers with its fallback, the
waiting duplicates get that fallback too and nothing is cached. If the handler
throws, one waiting duplicate runs it again.

When a store reports a pending slot, Realtime polls with backoff for up
to five seconds, including follow-up reads. The original handler keeps
running. Retry `IDEMPOTENCY_IN_PROGRESS` with the same key and payload.

Each RPC path and tenant gets separate slots, and so does each cron job, alarm and unsubscribe hook. This also holds when the wrapper sits behind a function of your own, such as `live(audited(live.idempotent(...)))`.

A wrapper that several routes call from their handlers needs a `name`, unless a module in `src/live` exports it. All of them then share its results:

<!-- doc-code: ambient names="live, charge" -->
```js
// Both routes charge an order once.
const chargeOnce = live.idempotent({ name: 'charge', keyFrom: (ctx, orderId) => orderId }, charge);

export const checkout = live(async (ctx, orderId) => chargeOnce(ctx, orderId));
export const retryPayment = live(async (ctx, orderId) => chargeOnce(ctx, orderId));
```

Without a `name` such a wrapper belongs to the route that ran it first. A call through another route fails before `charge` runs, with an error that names both. The same goes for a wrapper in a guard or a middleware of several routes, for a handler exported under an old and a new path, for one that a handler reaches by passing its `ctx` to another export, and for one that your code also runs outside of a route, with a context of its own. Each process only knows the routes it has served, so call all of them once in development.

The wrapper in an export of a `src/live` module gets the path of that export as its name when the module runs. Handlers elsewhere that call the export `charge` of `src/live/orders` all use the results of `orders/charge`, in every worker and also before anybody has called `charge` itself. The actions and `init` of a room count as exports too. If several exports have the same wrapper inside, an export that is the wrapper itself counts first, otherwise the last one in the registry.

A wrapper that the module imports from another folder gets no name this way. If `src/live/orders` exports it inside a declaration and a handler of `src/live/shop` calls it, both routes keep results of their own, and an equal key runs once in each. Set its `name` to share them. Do the same for a wrapper that is loaded with `await import()` or created on first use: its name could differ between workers.

A wrapper that is created anew for each call is not refused. It keeps separate results for each route, so create it once or name it. Use a `name` as well when one route calls two different wrappers with equal keys. Two wrappers directly around each other, or with other `live` wrappers between them, need none. With a function of your own between them, give them different names if their keys can be equal: the inner one would wait for the outer one until the call times out. Realtime reports a wrapper that needs one as [`idempotency.name.missing`](errors.md#diagnostic-idempotency.name.missing).

- Authenticated envelope keys also include caller identity. An envelope key containing ASCII control characters fails with `INVALID_REQUEST`.
- Anonymous envelope keys share a segment separate from authenticated callers. Generate a random UUID per intent.
- With `keyFrom`, include `ctx.user` in your key for per-user isolation. Omit it for intentionally shared work such as an organization-wide daily job.

> **Choosing a key.** Use `keyFrom` for `live.idempotent` and `key` for `live.lock` (a string or a function). If you mix up the options, registration throws an error naming the right helper.
>
> ```
> [svelte-realtime] live.idempotent: unknown config field 'key'. Allowed: keyFrom, name, store, ttlSeconds, ttl. Hint: live.lock uses 'key' but live.idempotent uses 'keyFrom' (the names diverged historically).
> ```

| Option | Default | Description |
|---|---|---|
| `keyFrom` | - | `(ctx, ...args) => string \| null \| undefined`. A `null`/`undefined` result runs the handler without the cache; the envelope key is used only when `keyFrom` is not set |
| `store` | in-process | Any object exposing `acquire(key, ttlSec)` matching the extensions store contract |
| `name` | the RPC path | Name to keep results under. Wrappers with the same name share them. 1 to 128 printable ASCII characters without spaces |
| `ttlSeconds` | `172800` (48h), [longer for the offline queue](#how-long-a-key-is-remembered) | Non-negative integer TTL in seconds. `0` skips the cache write. With the in-process store, duplicates that arrive while the first call runs share its result; later calls run the handler again |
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
