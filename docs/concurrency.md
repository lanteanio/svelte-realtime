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

A resolved key of `null`, `undefined` or `''` lets the handler run without acquiring a lock. A key containing a NUL character fails with `VALIDATION` before acquisition, with or without tenant scoping.

The default in-process lock queues up to 1,000 callers per key in FIFO order. A queued call runs in its own `AsyncLocalStorage` context. When the queue is full, the next caller gets `LOCK_QUEUE_FULL` without running the handler.

Set `maxWaitersPerKey` to a non-negative safe integer to change the limit. Set it to `0` to reject any contention.

For several workers or servers, pass `lock: createDistributedLock(redis)` from the extensions package. Any custom lock providing `withLock(key, fn, opts?) -> Promise<result>` works. A lock that can lose its key passes an `AbortSignal` to `fn`.

Custom locks control their own ordering and capacity. Configure the limit on the instance. `live.lock` rejects a configuration that combines `lock` with `maxWaitersPerKey`.

## Several workers or servers

The default lock holds a key inside [one worker thread](clustering.md#what-each-worker-keeps-for-itself). With `CLUSTER_WORKERS` above 1, one caller in each worker would run at the same time, so a `live.lock` without the `lock` option refuses its calls there with `UNAVAILABLE` and does not run the handler. That includes cron jobs and effects. A call whose key is `null` still runs. Each worker reports [`REALTIME-ERR-DEPLOYMENT-CAPABILITY`](errors.md#realtime-err-deployment-capability) once with the reason `lock-workers`. Choose one:

- `lock: createDistributedLock(redis)` holds the key for all workers and servers.
- `lock: createLock()` from `svelte-adapter-uws/plugins/lock` keeps one lock in each worker, for work that only has to be saved once per worker. Pass `maxWaitersPerKey` (at least 1) to `createLock` then.

Several servers with one worker each are not recognized: there the default lock holds a key on one server only. Where a code, a balance or a stock count must not be used twice, also put a condition into the database write, or a unique index.

## Bounded wait with `maxWaitMs`

Set `maxWaitMs` in the configuration object to limit time spent in the queue. When the wait expires, the wrapper rejects with `LiveError('LOCK_TIMEOUT', ...)`. The client can check `.code === 'LOCK_TIMEOUT'`.

<!-- doc-code: ambient names="live" -->
```js
export const settleInvoice = live.lock(
  { key: (ctx, id) => `invoice:${id}`, maxWaitMs: 5000 },
  async (ctx, id) => settle(id)
);
```

The queue drops timed-out waiters immediately, even if the current holder never finishes. The timeout leaves the holder running.

Both built-in and distributed locks honor `maxWaitMs`. Custom locks receive it as the third argument in `lockInst.withLock(key, fn, { maxWaitMs })`.

| Lock | Default wait | Timeout reply |
| --- | --- | --- |
| In-process | Indefinite | Includes `params.key` and `params.maxWaitMs`. Keep sensitive data out of lock keys. |
| `createDistributedLock` | Five seconds with jittered retries. Override this on the instance. | Keeps the key on the server. Includes `params.maxWaitMs` only if explicitly configured. |

Enable `live.metrics(...)` to track waiting callers. Neither metric uses lock keys as labels.

- `svelte_realtime_lock_waiters` reports the number currently queued.
- `svelte_realtime_lock_events_total{status}` counts `queued`, `acquired`, `queue_full`, `wait_timeout` and `execution_timeout` events. Only queued callers that obtain the lock count toward `acquired`.

## Stop when the lock is lost

A distributed lock is a Redis lease. During a long pause or failover, the holder can miss a renewal and another worker can acquire the same key while the first handler still runs. Use `ctx.lockSignal` to stop work if you lose the lease.

<!-- doc-code: ambient names="live" -->
```js
export const settleInvoice = live.lock(
  { key: (ctx, id) => `invoice:${id}`, lock: distributedLock },
  async (ctx, id) => {
    const { lockSignal } = ctx;   // read it once, at the start
    const rate = await fetch(ratesUrl, { signal: lockSignal }).then(r => r.json());
    lockSignal.throwIfAborted();   // check again before the write
    return settle(id, rate);
  }
);
```

The signal aborts when the lock reports a loss or `maxExecutionMs` expires. On loss, the lock's error becomes the signal's `reason`. A nested lock's signal also covers its outer locks.

Every held lock provides this signal, even the in-process lock, which cannot lose its key. If a call bypasses the lock, `ctx.lockSignal` is undefined unless the caller holds an outer lock.

Read `ctx.lockSignal` once at the start of the handler and pass that signal on. An event listener or another callback that starts outside the handler reads undefined, or the signal of a different lock. On Node 22, work that continues after the handler has finished can read undefined too. The signal you read at the start keeps working in all of these places. A copy such as `{ ...ctx }` does not carry `lockSignal`.

If you call the locked function yourself with your own context object, the handler receives that same object. If the object is frozen or sealed, or already has a `lockSignal`, it stays unchanged and does not show the signal of the lock.

Use `ctx.abortSignal` separately to detect a call timeout or closed connection.

A distributed lock is advisory. If the handler ignores the signal, it can finish its work while a second holder is already running. The caller still receives an error.

A suspended process can resume in the middle of a write, after the last signal check. To prevent a stale write, have the destination check a fencing token, a number that increases with each new holder.

`createDistributedLock(redis, { fence: true })` gives the token to the `withLock` callback. Acquire the lock inside the handler and include the tenant in the key yourself. Here the database accepts the write only if its stored token is lower.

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

`maxExecutionMs` starts when the handler acquires the lock. It works with custom locks too. Read `ctx.lockSignal` at the start and pass it to operations that support cancellation, such as `fetch`.

When the deadline expires, the signal aborts and the caller receives `LOCK_EXECUTION_TIMEOUT`. The wrapper holds the key until the handler settles, even if the handler ignores cancellation.

Both `maxExecutionMs` and `maxWaitMs` accept values from 0 through 2147483647 milliseconds.
