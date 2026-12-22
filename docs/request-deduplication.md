# Request deduplication

Identical RPC calls made within the same microtask are automatically coalesced into a single request.

```js
// These two calls happen in the same microtask - only one request is sent
const [a, b] = await Promise.all([
  getUser(userId),
  getUser(userId) // same call, same args - reuses the first request
]);
```

Calls made with [`.with({ idempotencyKey })`](idempotency.md) are merged only if the key and the arguments are the same. With other arguments each call is sent, and `live.idempotent` refuses the later one with `IDEMPOTENCY_KEY_REUSED`.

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
