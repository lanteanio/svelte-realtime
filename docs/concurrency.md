# Concurrency control

`live.lock(keyOrConfig, fn)` serializes concurrent RPC calls that resolve to the same key. Composes with `live.validated`, `live.idempotent`, `live.rateLimit`, etc.
<!-- doc-code: ambient names="live" -->
```js
// Per-org leaderboard recompute: one in-flight per org, others wait for the result
export const recomputeLeaderboard = live.lock(
  (ctx) => `leaderboard:${ctx.user.organization_id}`,
  async (ctx) => {
    const rows = await db.expensive.recompute(ctx.user.organization_id);
    ctx.publish(`org:${ctx.user.organization_id}:leaderboard`, 'set', rows);
    return rows;
  }
);

// Static key (single global section)
export const rebuildSearchIndex = live.lock('search-index-rebuild', async (ctx) => {
  return rebuildIndex();
});

// Distributed lock via the extensions package
import { createDistributedLock } from 'svelte-adapter-uws-extensions/redis/lock';
const distributedLock = createDistributedLock(redis);

export const settleInvoice = live.lock(
  { key: (ctx, id) => `invoice:${id}`, lock: distributedLock },
  live.validated(InvoiceIdSchema, async (ctx, id) => settle(id))
);
```

The default lock serves waiters in FIFO order. Custom locks control their own ordering. A `null` / `undefined` / empty key bypasses the lock (the handler runs unguarded for that call). A resolved key containing a NUL character is refused with `VALIDATION` before acquisition in both tenant-scoped and unscoped calls. Custom lock implementations need a single method: `withLock(key, fn, opts?) -> Promise<result>`.

The default in-process lock allows 1000 queued callers per key. Further callers receive `LOCK_QUEUE_FULL` without running the handler. Set `maxWaitersPerKey` to a non-negative integer to adjust capacity; zero rejects any contention. Custom lock capacity belongs on that instance, so combining `lock` with `maxWaitersPerKey` is rejected. For multi-instance deployments, pass `lock: createDistributedLock(redis)` from the extensions package - any object exposing the `withLock(key, fn, opts?)` contract works.

## Bounded wait with `maxWaitMs`

Pass `maxWaitMs` (in the config-object form) to bound how long a queued caller will wait before giving up. On timeout the wrapper rejects with `LiveError('LOCK_TIMEOUT', ...)` so the client receives a typed error with `.code === 'LOCK_TIMEOUT'`. The default lock includes `params.key` and `params.maxWaitMs` in the reply. Keep sensitive data out of lock keys. The distributed lock keeps the key on the server and includes only an explicitly configured `maxWaitMs` in the reply parameters.
<!-- doc-code: ambient names="live" -->
```js
export const settleInvoice = live.lock(
  { key: (ctx, id) => `invoice:${id}`, maxWaitMs: 5000 },
  async (ctx, id) => settle(id)
);
```

A timeout ends only the wait. The current holder continues running.

For custom lock implementations, the option is forwarded as the third argument: `lockInst.withLock(key, fn, { maxWaitMs })`. Both the default lock and `createDistributedLock` honor this limit. Without it, the default lock waits indefinitely. The distributed lock retries with jitter and defaults to a five-second wait. You can override that default on the lock instance.

Timed-out waiters are removed immediately, even if the current holder never settles. With `live.metrics(...)`, `svelte_realtime_lock_waiters` reports the queued count and `svelte_realtime_lock_events_total{status}` counts `queued`, `acquired`, `queue_full`, `wait_timeout` and `execution_timeout` events. The `acquired` event counts queued callers that obtain the lock. Neither metric labels lock keys.

Set `maxExecutionMs` to give an acquired handler a cooperative deadline. Pass `ctx.lockSignal` to abort-aware work such as `fetch`. The deadline aborts that signal and rejects the caller with `LOCK_EXECUTION_TIMEOUT`; the key stays held until the handler actually settles, preserving mutual exclusion even when the handler ignores cancellation. The deadline starts on acquisition and also works with custom lock instances. Both timer options accept milliseconds from 0 through 2147483647.
