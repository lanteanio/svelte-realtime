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

The default lock serves waiters in FIFO order. Custom locks control their own ordering. A `null` / `undefined` / empty key bypasses the lock (the handler runs unguarded for that call). A resolved key containing a NUL character is refused with `VALIDATION` before acquisition in both tenant-scoped and unscoped calls. Custom lock implementations need a single method: `withLock(key, fn, opts?) -> Promise<result>`. A lock that can lose its key passes an `AbortSignal` to `fn`.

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

## Stop when the lock is lost

A distributed lock is a lease in Redis. When its holder cannot renew it in time, for example during a long pause or a failover, another worker takes the key while the first handler still runs. `ctx.lockSignal` tells the handler:
<!-- doc-code: ambient names="live" -->
```js
export const settleInvoice = live.lock(
  { key: (ctx, id) => `invoice:${id}`, lock: distributedLock },
  async (ctx, id) => {
    const rate = await fetch(ratesUrl, { signal: ctx.lockSignal }).then(r => r.json());
    ctx.lockSignal.throwIfAborted();   // check again before the write
    return settle(id, rate);
  }
);
```

The signal aborts as soon as the lock reports the loss, with the lock's error as its `reason`, or when `maxExecutionMs` elapses. A nested lock's signal also covers the locks around it. Every held lock has one, so the same handler works with the in-process lock, whose key cannot be lost. Without a key, when the lock is bypassed, `ctx.lockSignal` is undefined unless an outer lock is held. `ctx.abortSignal` is separate: it reports that the call timed out or its connection closed, not that the lock is gone.

A handler that ignores the signal runs to its end. The caller then gets an error although the work was done, and a second holder may have worked at the same time. So the lock is advisory: it keeps handlers apart that stop on the signal.

The signal cannot close the gap completely. A frozen process resumes in the middle of a write without having checked. When two writers must never overlap, let the destination decide with a fencing token, a number that grows with every holder. `createDistributedLock(redis, { fence: true })` passes one to the callback of `withLock`. Take that lock inside the handler, put the tenant into the key yourself, and write only if the row has not seen a higher number:
<!-- doc-code: ambient names="live, LiveError" -->
```js
export const settleInvoice = live((ctx, id) =>
  fencedLock.withLock(`${ctx.tenantId}:invoice:${id}`, async (signal, fence) => {
    signal.throwIfAborted();
    const updated = await sql`
      UPDATE invoice SET status = 'settled', fence = ${fence}
       WHERE invoice_id = ${id} AND fence < ${fence}`;
    if (updated.count === 0) throw new LiveError('CONFLICT', 'A newer holder settled this invoice');
  })
);
```

## Limit the running time with `maxExecutionMs`

Set `maxExecutionMs` to give an acquired handler a cooperative deadline. Pass `ctx.lockSignal` to abort-aware work such as `fetch`. The deadline aborts that signal and rejects the caller with `LOCK_EXECUTION_TIMEOUT`; the key stays held until the handler actually settles, preserving mutual exclusion even when the handler ignores cancellation. The deadline starts on acquisition and also works with custom lock instances. Both timer options accept milliseconds from 0 through 2147483647.
