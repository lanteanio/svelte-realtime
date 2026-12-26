# Circuit breaker

Wrap a stream or RPC initializer with a circuit breaker from `svelte-adapter-uws-extensions`. An open breaker returns the configured fallback. Without one it throws `SERVICE_UNAVAILABLE` with a retry message. Every [worker](clustering.md#what-each-worker-keeps-for-itself) has its own breaker.

The breaker must provide a synchronous `guard()` or `isOpen()` at registration. Both APIs support optional `success()` and `failure(error)` callbacks. These may be async: Realtime does not wait for them and ignores a rejection.

```js
import { live } from 'svelte-realtime/server';
import { createCircuitBreaker } from 'svelte-adapter-uws-extensions/breaker';

const dbBreaker = createCircuitBreaker({ failureThreshold: 5, resetTimeout: 30000 });

export const items = live.stream('items',
  live.breaker({ breaker: dbBreaker, name: 'database', fallback: [] }, async (ctx) => {
    return db.items.list();
  })
);
```

## What counts as a failure

When `live.validated(schema, handler)` is passed directly to `live.breaker`, the schema runs before admission. Invalid input returns `VALIDATION` with its issues, even when a fallback is configured. Valid input reaches the handler in its transformed form. `guard()` admits each operation, including recovery probes.

A guard-based breaker counts unexpected throws and four `LiveError` codes as failures. Those codes are `SERVICE_UNAVAILABLE`, `INTERNAL_ERROR`, `INTERNAL` and `LOCK_EXECUTION_TIMEOUT`. For a dependency that is down, throw `SERVICE_UNAVAILABLE` in your own code. `UNAVAILABLE`, the answer of a server that stops or reloads, is neutral.

Other typed replies are neutral. Examples include application errors, capacity refusals, a lock waiter timing out and a peer answering `TIMEOUT` during `live.push`. If the caller disconnects first, a subsequent rejection or deadline is also neutral. So is an [upload](uploads.md#wrapping-an-upload) that ends before its handler.

How the breaker handles a neutral reply depends on the guard.

- If `guard()` returns a release function, the wrapper returns the probe slot without a verdict.
- Without a release function, the wrapper skips `failure()` if `isHealthy === true` at admission or settlement. Otherwise it records a failure so the probe can finish.

Legacy `isOpen()` breakers still count handler failures.

`live.breaker` counts a connected caller's RPC still running at its [server deadline](rpc-admission.md) as one failure, even if the handler never reads `ctx.abortSignal`. A later result leaves that verdict unchanged. A server timeout of zero disables this deadline.

## When the breaker opens

The first refusal after registration or an admitted operation emits one `breaker.open` event. Further refusals stay silent until the breaker admits another operation.

`openObservedAt` gives the epoch timestamp when the wrapper first saw the refusal. The optional `name` appears only in operator events and is trimmed to 120 characters.

## Streams during an outage

On a stream, the fallback fills a page that has nothing to show yet. It never replaces what is on the screen: a page with rows keeps them, together with `hasMore` and its place in the list. The exception is an answer for another topic, for example after a reconnect as another user: the old rows go and the fallback shows. The stream stays `connected` and asks again by itself, first after about 2 seconds and later at most 30 seconds apart, until the loader answers. While the breaker is open, these questions do not run the loader. A load that the breaker lets through as a test and that fails gets the same answer, and its error still reaches `onError`.

- `.load()` returns the fallback, so a page that runs `load()` again passes it to `hydrate()`. Rows that were on the page come back after one round trip, if the fallback is the same each time. See [SSR hydration](ssr-hydration.md).
- `loadMore()` rejects with `SERVICE_UNAVAILABLE` and changes nothing, so it can be called again.
- A reload through `invalidateOn` and a recomputation of `live.derived` publish nothing while the breaker holds them back. They run again on the server at the same intervals, so the change still reaches open pages. A `staleAfterMs` reload runs again after its usual time.
- Without a `fallback` the subscription is refused with `SERVICE_UNAVAILABLE`. The stream [asks again](reconnection.md#when-the-server-refuses-a-subscription) and shows the error if that takes longer than a few seconds. A failed reload waits for its next trigger.

This applies to a breaker around the loader, also through `pipe()`, `live.validated()` or the `init` of a room. A breaker that the loader calls for one part of its answer, such as `{ orders, recommendations: [] }`, returns its fallback with the other, fresh parts and nothing is repeated.

A fallback meant as a notice, such as `{ available: false }`, is therefore seen only by pages that had no value. To tell open pages about an outage, use [`health` and `degradation`](connection-state.md).

## Combine with idempotency

`live.idempotent(config, live.breaker(options, fn))` never stores a fallback. The caller gets it, and a retry with the same key runs `fn` once the breaker lets it through. This needs the breaker directly inside, also through other `live` wrappers. With a function, a proxy or a copy of your own in between, the answer is a result like any other and is stored, because your code has already run.

## Combine with an access check

Put the authorization predicate outside the breaker. A refused caller then never reaches it and never gets the fallback.

- For an RPC: `live.scoped(predicate, live.breaker(options, fn))`
- For a stream: `live.stream('items', live.scoped(predicate, live.breaker(options, loader)))`

`live.breaker` throws [`REALTIME-ERR-BREAKER-AROUND-SCOPED`](errors.md#realtime-err-breaker-around-scoped) at declaration when a `live.scoped` layer sits anywhere in the wrapper chain of `fn`. A scoped function that `fn` calls from its own body is not part of that chain. Its refusal reaches the breaker like any other error.
