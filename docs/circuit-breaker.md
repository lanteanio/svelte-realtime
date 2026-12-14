# Circuit breaker

Wrap a stream or RPC init function with a circuit breaker from `svelte-adapter-uws-extensions`. When the breaker is open, returns a fallback value or throws `SERVICE_UNAVAILABLE`.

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

A guard-based breaker counts unexpected throws and four `LiveError` codes as failures. These are `SERVICE_UNAVAILABLE`, `INTERNAL_ERROR`, `INTERNAL` and `LOCK_EXECUTION_TIMEOUT`. Other typed replies leave the failure count unchanged. Examples include application errors, capacity refusals, a lock waiter timing out and a peer answering `TIMEOUT` during `live.push`. If the caller disconnects first, a subsequent rejection or deadline is neutral.

When `guard()` returns a release function, a neutral reply returns the probe slot without a verdict. Without a release function, a guard that reports `isHealthy === true` at admission or settlement skips `failure()` on a neutral reply. Otherwise it records a failure so a probe can settle. Legacy `isOpen()` breakers still count handler failures.

Registration requires a callable `guard()` or `isOpen()`. Both APIs may provide `success()` and `failure(error)` callbacks. Without a fallback, an open breaker returns `SERVICE_UNAVAILABLE` with a retry message. The optional `name` appears only in operator events and is trimmed to 120 characters. One `breaker.open` event is emitted on the first refusal after registration or an admitted operation. `openObservedAt` is the epoch timestamp when this wrapper first observed that refusal.

`live.breaker` counts a connected caller's RPC still running at its [server deadline](rpc-admission.md) as one failure, even if the handler never reads `ctx.abortSignal`. A later result leaves that verdict unchanged. A server timeout of zero disables this deadline.

## Combine with an access check

Put the authorization predicate outside the breaker. A refused caller then never reaches it and never gets the fallback.

- For an RPC: `live.scoped(predicate, live.breaker(options, fn))`
- For a stream: `live.stream('items', live.scoped(predicate, live.breaker(options, loader)))`

`live.breaker` throws [`REALTIME-ERR-BREAKER-AROUND-SCOPED`](errors.md#realtime-err-breaker-around-scoped) at declaration when a `live.scoped` layer sits anywhere in the wrapper chain of `fn`. A scoped function that `fn` calls from its own body is not part of that chain. Its refusal reaches the breaker like any other error.
