# Request deduplication

Identical RPC calls made within the same microtask are automatically coalesced into a single request.

```js
// These two calls happen in the same microtask - only one request is sent
const [a, b] = await Promise.all([
  getUser(userId),
  getUser(userId) // same call, same args - reuses the first request
]);
```

This also merges two actions that only happen to look alike: `addPoint(); addPoint();` adds one point. If each call counts, use `.fresh(...)` or put something into the arguments that differs, such as an ID. Calls in a `batch()` are never merged, and neither are two clicks, because each click is a task of its own.

Calls made with [`.with({ idempotencyKey })`](idempotency.md) are merged only if the key and the arguments are the same. With other arguments each call is sent, and `live.idempotent` refuses the later one with `IDEMPOTENCY_KEY_REUSED`. The same fields in another order count as other arguments in the browser, so both calls are sent, but as equal on the server: the handler runs once and both get its answer.

Merged calls with different `timeout` options share the request, and each waits for its own time. The request goes on until the last one gives up. In the [offline queue](offline-queue.md) the time of each caller begins when the call is sent.

To bypass deduplication and force a fresh request:

```js
const result = await getUser.fresh(userId); // always sends a new request
```

## Parallel calls in tests

A stress test such as `Promise.allSettled(Array.from({ length: 25 }, () => buyProduct('phone')))` sends one request, not 25. All 25 promises get the same answer and the server sees one purchase.

In development the client warns once per function and session. Use `.fresh(...)` when you want separate requests.

```
[svelte-realtime] coalesced two or more identical calls to 'shop/buy' within one microtask - only one wire request was sent and all callers received the same response. ... If you wanted N parallel requests (stress test, fan-out), call `.fresh(...args)` on the rpc to bypass dedup. Warned once per path per session.
```
