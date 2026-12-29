# Erasure jobs

## Cluster erasure

Use a fixed roster of 2 to 128 stable worker names. Include every process that can hold user state, including replicas with no detectable cluster signal. Configure the same declarations, tenant rules, shared stores and [aggregate generations](aggregate-generations.md) on each one. The worker name comes from your supervisor. Start each consumer after configuration and before serving traffic.

```js
// src/lib/server/erasure.js
import { createRedisForgetClusterStore, startForgetCluster } from 'svelte-realtime/server';
import { redis } from '#lib/server/redis.js';

const store = createRedisForgetClusterStore(redis.redis, {
  namespace: 'accounts_prod',
  workers: ['east_1', 'east_2']
});

export const startErasure = () => startForgetCluster({ store, worker: process.env.WORKER_SLOT });
```

The store calls Redis itself, so it takes the ioredis client. `redis.redis` is that client when `redis` comes from `createRedisClient` of the extensions.

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
import { startErasure } from '#lib/server/erasure.js';

const hooks = realtime();
export const { open, close, message, unsubscribe, shutdown } = hooks;

export async function init(ctx) {
  await hooks.init(ctx);
  await startErasure();
}
```

Then, in a trusted handler and after stopping the user's access and writes:

<!-- doc-code: ambient names="live, userId, tenantId" -->
```js
const result = await live.forget(userId, { tenantId });
console.log(result.job, result.workers);
```

Export the `shutdown` hook of `realtime()`. On a normal stop it saves the loaded [shared documents](shared-documents.md) and gives the slot back, before your own `onShutdown` handlers run, so the next start gets it. After that this server stores no document any more. Start the successor of a slot only when the old process is gone. If a document cannot be saved or the store does not answer within 5 seconds, the stop goes on and the slot stays held, because this server could still write erased data.

An erasure no longer reaches this server when your `onShutdown` handlers run. Do not save user data there, such as the totals of an aggregate. Save it before you call the `shutdown` hook of `realtime()`.

`vite dev` ends on Ctrl+C without the `shutdown` hook. So a development server always takes its slot over.

### After a crash

A crashed process keeps its slot, because nobody else can know whether it is gone. The next start is refused and names the slot and its holder. Take the slot over like this:

<!-- doc-code: ambient names="store" -->
```js
import { startForgetCluster } from 'svelte-realtime/server';

const worker = process.env.WORKER_SLOT;
await startForgetCluster({ store, worker, replace: await store.owner(worker) });
```

You may start like this every time, but only if your supervisor guarantees that the old process of the slot is gone and never starts two for one slot. If two running processes have the same slot, the later one takes it, and an erasure is then confirmed although the earlier one still holds the user's data.

### Worker threads

With `CLUSTER_WORKERS` all threads read the same `WORKER_SLOT`, and each needs a slot of its own. Name one slot per thread and let each thread claim one:

```js
// src/lib/server/cluster.js, set as websocket.primaryInit in the adapter options
export default function primaryInit() {
  const workers = ['east_1', 'east_2', 'east_3', 'east_4'];
  return { workers, taken: new SharedArrayBuffer(4 * workers.length) };
}
```

```js
// src/lib/server/thread-slot.js
/** The roster and the slot of this thread. Call it once in `init({ workerData })`. */
export function claimSlot({ workers, taken }) {
  const states = new Int32Array(taken);
  const index = states.findIndex((_, i) => Atomics.compareExchange(states, i, 0, 1) === 0);
  if (index < 0) throw new Error('No free erasure slot');
  return { workers, worker: workers[index] };
}
```

Create the store with these `workers` and start with this `worker`. A thread that crashed keeps its slot, so restart the whole process and take the slots over as above. Without `CLUSTER_WORKERS`, `workerData` is `null`. With Vite 8, `svelte-adapter-uws` 0.6.0-next.99 needs `esbuild` as a development dependency to bundle `cluster.js`. Later versions do not.

### Storage and receipts

The Redis client must support the ioredis `eval` convention. Use private, access-controlled storage with durable writes, no eviction and backups managed under your retention policy. Configure persistence and failover to preserve acknowledged writes. The keys share one Redis Cluster hash slot. A pending intent contains the raw identity, tenant, JSON cascade, shared step names and optional generation token. Keep this namespace separate from application data and client-accessible topics. Never send its contents over the bus. The final confirmation removes that payload. Completed receipts expire after `receiptTtlSeconds` (default 86400). A permanent set retains one opaque UUID per request for deduplication, and a permanent hash one digest and two times per erased document, so that [old copies in open pages](right-to-erasure.md#what-open-pages-see) stay out. Budget for their growth. Admission stops at `maxPending` unfinished requests (default 1000).

With the Redis and PostgreSQL stores, a repeated call for the same user, tenant and cascade joins the open job, even from a slot that has finished or when the queue is full. Object key order does not matter. Array order and shared step names do. The first request sets the origin, time and generation token. Joining leaves its retry schedule intact. Keep writes fenced, since steps that already succeeded do not run again. After all confirmations a new call starts a new job. Custom stores can implement `beginOrJoin` to return the matching UUID or admit a new request atomically. With only `begin`, every call is separate. Finish jobs opened by older workers before upgrading the roster together. The new lookup covers requests admitted by `beginOrJoin`.

The origin commits the intent before any purge. Every slot has a durable queue. Workers catch up on startup and poll every `pollIntervalMs` (default 250). A request whose step failed stays queued and is tried again after one second, then after twice as long each time, up to once an hour; it is never dropped. On the 24th failure the worker reports [`forget-cluster.needs-attention`](errors.md#diagnostic-forget-cluster.needs-attention) once with the job UUID and slot. The count is local to the worker and resets on process restart. Call `await cluster.drain()` for an immediate pass after reconnect or after you repaired the cause: it tries every open request at once, as a restart does. Until then a document whose stored copy could not be deleted stays closed on that worker. The origin slot also handles the shared steps. With documents in the cascade, every worker drops its replicas, waits for a save that is still running and then calls `purgeUser` too, so a copy that another worker saved in the meantime is deleted as well. A worker records completion only after all of its steps confirm. Use idempotent shared stores because a process can die between purging and recording its receipt. Keep the same store object if pausing and resuming a consumer in a live process so it retains per-document and per-window progress.

Success includes `job`, combined counts and a `workers` object keyed by slot. Each completed receipt includes the incarnation UUID, counts and surface breakdown. The optional audit hook runs once on confirmed return. Missing coordination, an unavailable store, a failed step or a missing confirmation gives `FORGET_INCOMPLETE`. On the server, inspect `error.job` and `error.workers` when present. Receipts can be `pending`, `failed` or `completed`. A timeout limits the caller's wait and leaves outstanding operations running. The default `timeoutMs` is 10000 for startup, explicit drains, status and coordinated calls. Set transport deadlines for the underlying stores too.

Check `await cluster.status(error.job)` before starting another job. A lost write reply can hide a committed intent. A null result means no receipt is available, including after expiry. It proves neither success nor cancellation. Investigate storage failures and restore unavailable workers. Background completion does not invoke an earlier caller's hook. Save the final receipts in your own audit system. Use a fresh job only for a new erasure.

To leave without stopping the process, stop serving and drain writers before `await cluster.close()`. Never replace a live or merely disconnected process. Startup rejects if catch-up cannot complete, names the open job and gives the slot back. Correct the cause before allowing traffic. Changing the roster requires quiescing the deployment, completing open work, retiring old processes and using a fresh namespace.

If you must give up an open job, keep writes fenced, stop serving traffic and close every consumer with `await cluster.close()`. The store refuses abandonment while any slot is held. Only after confirming that a crashed process is gone, release its stale slot with `await store.leave(slot, previous)`, using the UUID from `await store.owner(slot)`. From trusted maintenance code, call `await store.abandon(job)` on the same store. Save the reason and any receipts in your audit log first.

A result of `true` removes the intent, queues and receipts for this job and keeps the UUID retired. A result of `false` means no open job matched. Abandonment neither completes nor reverses an erasure. Status then returns `null`. Resolve the remaining erasure obligations before restoring traffic.

The clocks of the servers have to agree within a minute, or a page can bring back an erased document. While the store cannot be reached, pages that hold a copy cannot open a document on a new connection, also one that was never erased. They keep their edits and send them once the store is back. Empty pages open, reported as [`doc.erasure.unknown`](errors.md#diagnostic-doc.erasure.unknown).

Keep writes fenced until all confirmations arrive. Erase application data, including durable document and aggregate snapshots, before restoring state. Receipts cover the configured workers and framework surfaces. They cannot detect an omitted replica or prevent application code from restoring stale data. Supply a custom `ForgetClusterStore` only if it preserves the same durable admission, immutable roster, ownership checks, ordered pending reads, deduplication and receipt guarantees. Implement the optional `markErased` and `erasure` too: without them each worker remembers erased documents in memory only.

## Worker jobs

The remaining sections describe single-process calls and explicit `scope: 'worker'` calls. Coordinated calls use the cluster store for their own jobs. They are separate from `configureForget({ jobs })`, `listForgetJobs`, `resumeForgetJobs` and `abandonForgetJob`.

A failed or interrupted erasure must not be forgotten, so `configureForget({ jobs: true })` (in-memory; passing it again keeps the configured store) or `configureForget({ jobs: store })` (a `ForgetJobStore` that survives restarts) records every admitted `live.forget` as a job. The job is recorded before any surface is touched - if that write fails the call rejects with `FORGET_JOB_FAILED` and erases nothing - and the outcome afterwards. With a job store configured, `tenantId` is required.

Every call is its own job under a random UUID, so the reference reveals nothing about the user. The reference is `res.job` on success, the non-enumerable `job` property of a rejection (never part of `details`, so an error rethrown to a client does not carry it), and the `job` attribute of `forget.incomplete`.

## Shared steps and in-memory steps

An erasure has two kinds of steps.

- **Shared steps** - the durable store (`configureForget({ store })`) and a dead-letter store other than the built-in one. Their data is shared, so any process can finish them. The job store tracks these, and a job's status describes them: `completed` means every shared step is done.
- **In-memory steps** - push, presence, rate limits, idempotency, smooth state, live aggregates, named CRDT documents and the built-in in-memory dead-letter store. Their data lives in one process, so only that process can erase it. The job store does not track them. For `cascade.crdt`, `surfaces.crdtDocs` reports the number of loaded in-memory replicas dropped on this worker (`0` when no matching replica is currently loaded in memory; durable persistence deletion remains the application's responsibility).

In-memory erasure is per process. When a job store is configured, the process that ran `live.forget` keeps the in-memory steps that failed, with what it needs to run them, and retries them by itself - after a delay that doubles from one second to an hour - whatever the store says about the job, and goes on doing so after the job store is cleared. Without a job store a failed in-memory step is only reported; call `live.forget` again. Progress is kept per holder where a step reaches other users' data: each aggregate (each window of one) and each document of each declaration. The first run records which holders exist (aggregates by output topic, documents by declaration and name); a retry runs only those of them that failed. It never runs one that succeeded, so an aggregate reset or a document dropped earlier, which holds other users' data by now, is left alone, and never one that appeared since (an aggregate registered or renamed after a reload, a declaration whose authority loaded later), which holds only data written after the erasure. A failed holder that has since gone away is set aside like one that can never succeed. A holder that can never succeed as configured - an aggregate without an erasure policy, a document declaration without `drop` - is reported once and set aside (`blocked`) without touching the others; the job's in-memory work is exhausted at once when nothing else is left. The other in-memory steps erase only the user's own entries and are safe to repeat. `listForgetJobs()` on that process shows the owed steps in each job's `local` field. A job the store has no record of is listed with `status: null` ahead of the store's rows, in the order this process recorded it, within the listing's `limit`; its times come from the process clock and the store's rows from the store clock, so the two are not sorted together. A process that exits takes its memory with it, and with it both the data and the steps it still owed.

For application-managed fan-out, `live.forget(userId, { tenantId, scope: 'worker' })` erases in-memory state on the calling worker and runs the shared steps. Its result says nothing about another worker's in-memory state.

Record each erasure intent durably before delivering it to workers. In your worker handler call `live.forget(userId, { tenantId, scope: 'worker' })`, passing the same `aggregateErasure` token everywhere when you configure a generation store. Record each worker's result and have workers reconcile the intent log at startup, after reconnect, and periodically. Realtime reports this call's shared and in-memory steps. The application owns the worker roster, receipts, and cluster-wide completion.

For prompt delivery, you can publish an unscoped wake-up on a topic denied to clients and use a static `live.effect` without `debounce` on every worker. A tenant-scoped publish uses a different wire topic. The extension bus sends wake-ups at most once, while the adapter's built-in cross-worker relay only reaches sockets. Use the intent log to recover missed wake-ups.

## Listing and resuming

`listForgetJobs({ status, limit })` lists jobs with their status (`pending`, `failed`, `exhausted`, `completed`, `abandoned`), attempt count, timestamps, `retryAt`, total rows removed, last failure code and surfaces, and the in-memory steps this process still owes (`local`). An open job holds the raw user id; a finished one does not.

`resumeForgetJobs({ id, limit, exhausted, onForget })` runs open work again: first the in-memory steps this process owes whose retry time has come (results with `steps: 'local'`), then the jobs whose shared steps are due (`steps: 'shared'`) - failed ones past `retryAt`, with a delay that doubles per attempt from one second up to an hour, and pending ones whose run let its lease expire - earliest due first. With `id` it runs that job whatever its retry time. Run it at startup and on a schedule, or let `configureForget({ resumeIntervalMs })` run it on an interval. The two differ in what [`onForget` reports](#audit-erasures-that-finish-later). A run first claims the job, so a job another live run holds reports `skipped`, and two runs never work on one job together. The stored `cascade` is validated against the job's tenant scope. An existing tenant-scoped job can resume with the original logical document names in `cascade.crdt`, including a literal `@t/` prefix, while `@s/` is reserved (`cascade.sharedCrdt` accepts logical shared document names without `__`, `@t/`, or `@s/`). An untenanted job naming an `@t/` document in `cascade.crdt` fails with `INVALID_REQUEST` and stays listed without running the durable steps.

A run holds its job under a lease of one minute, renewed every 20 seconds for as long as it goes on, with one renewal in flight at a time; the lease only runs out when the process dies or its renewals stall. A run still going after 15 minutes is reported as `forget.run-overdue`, and again every 15 minutes, by the monotonic clock; it keeps its job, so no second run starts on it. If the run is stuck, abandon the job: `abandonForgetJob(id)` asks the store to cancel the run, and on the process running it also cancels the run at once; elsewhere the run's next renewal answers that it was cancelled. The cancelled run starts no further step, its pending store calls are abandoned (the durable store's `purgeUser` receives an `AbortSignal` it may honor), it rejects with `FORGET_CANCELLED`, and the job ends abandoned. A run that already finished every step completes instead, whichever process abandoned it. This holds for a stalled run whose lease ran out too, as long as no other run claimed the job: the lease is still its own, so it learns of the cancellation at its next renewal or outcome write. The job's user id, audit hash and cascade are deleted as soon as the cancellation is recorded, whether or not the run is still alive. A job whose run died stays listed as `pending`, with nothing user-derived, until the next `resumeForgetJobs` on any process marks it abandoned. Should that happen while the run is only stalled, the run is still told it was cancelled when it wakes, and ends with `FORGET_CANCELLED` even if it had finished every step.

A run that stalls past its lease can find its job taken over: another process claimed it and runs it now. The stalled run's next renewal answers that it no longer holds the lease, and the run just stops: it starts no further shared step, the same `AbortSignal` fires, it records no outcome and abandons nothing, and it rejects with `FORGET_INCOMPLETE`, unless its shared steps had already finished or failed before it learned of the loss, in which case it settles as they did (resolves, or rejects with `FORGET_STORE_FAILED`), still without recording an outcome. The run that holds the lease finishes the shared steps; the stalled run's in-memory steps still belong to its process, which keeps and retries the failed ones as usual. Only `abandonForgetJob` cancels a job.

### Audit erasures that finish later

`onForget` belongs to the call that passed it. If that call rejects, the erasure can still be finished later in the background. Neither the `resumeIntervalMs` timer nor the retries of in-memory steps that each process does by itself then call the hook or emit an event.

To record these completions, leave `resumeIntervalMs` out and run the retries yourself with a hook:
<!-- doc-code: ambient names="resumeForgetJobs,recordErasure,reportError" -->
```js
const timer = setInterval(async () => {
  try {
    await resumeForgetJobs({
      onForget: record => { recordErasure(record).catch(error => reportError(error, record)); }
    });
  } catch (error) {
    reportError(error);
  }
}, 30_000);
```

The hook runs for each job whose shared steps this call completes, never for in-memory steps. The record it gets has no job reference. To match it with the call that failed, save the `userIdHash` that `listForgetJobs()` shows for `error.job` as long as the job is open. The `results` of the call list every job it ran by its reference, also those with in-memory steps. A completed job does not run again, so if your write fails, keep the record and store it later. The hook can run twice for one erasure when the job store fails to record the completion (`forget.job-unrecorded`).

For in-memory steps save `error.job` whenever `live.forget` rejects. The erasure is finished when `listForgetJobs()` in the same process shows the job as `completed` with `local: null`, and no `forget.local-dropped` event has said that the process gave up on in-memory steps. A listing returns the oldest jobs first, 100 by default and at most 1000 with `limit`. Look up newer references with `get({ id })` of your job store, which shows the status but not the `local` steps. `resumeForgetJobs({ id })` runs the in-memory steps that this process still owes for one job and lists them in `results` with `steps: 'local'`. Check within the retention window of the store.

After a restart of that process its memory is gone, and `completed` in a durable store is enough. The in-memory job store loses its jobs with a restart: call `live.forget` again for what was not finished. Your own erasure request has to keep the user ID until then. The audit trail keeps the job reference or `userIdHash`, never the user ID.

## Jobs that cannot finish

A job whose shared steps fail on 24 runs stops running by itself: it becomes `exhausted`, stays listed with its last error, and `forget.job-exhausted` reports it. Its documents then [stay closed](right-to-erasure.md#remove-shared-documents) on the process that ran `live.forget` until you act. In-memory steps that fail on 24 tries likewise stop and are reported as `forget.local-exhausted`. Exhausted in-memory work is kept for a day, then dropped with `forget.local-dropped`; `configureForget(null)` drops it at once, while work still being retried goes on. Fix the cause, then run `resumeForgetJobs({ exhausted: true })` to resume every exhausted job and this process's exhausted in-memory steps (blocked holders included), or `resumeForgetJobs({ id })` for one. To give a job up, call `abandonForgetJob(id)`: it drops the job's user id at once and the in-memory steps this process owes for it, and marks the job `abandoned`; a job whose lease a run holds is cancelled as described above and marked `abandoned` when that run stops or the next resume finds its lease expired. `configureForget(null)` drops exhausted in-memory work too, reported as `forget.local-dropped` with `reason: 'reset'`. A shared step whose store has since been removed from the configuration fails on every run until the store is configured again or the job is abandoned.

## Retention

An open job holds the raw user id, the cascade and the audit hash, because a resume needs them. A completed or abandoned job keeps nothing user-derived: its user id, cascade, step list and audit hash are deleted, leaving the reference, tenant, status, counts and timestamps. The audit trail belongs in your `onForget` hook, under your own retention, together with [what finishes later](#audit-erasures-that-finish-later). A durable store deletes completed and abandoned jobs after a retention window of its own; 30 days is a reasonable upper bound. Keep the window for abandoned jobs well above any run stall you expect: once the record of a job a cancellation abandoned is deleted, a stalled run that wakes is answered `false` by `renew` and reports `FORGET_INCOMPLETE` instead of `FORGET_CANCELLED`. Set `hashKey` whenever jobs are on: without it the audit hash of an open job is an unkeyed SHA-256 that anyone with the store can match against candidate user ids.

## Time bounds

A replay-backed presence cleanup can commit a room-owner change before live delivery fails. When the buffer confirms the write, an explicit erasure retry reads the current owner and sends a live `set` without appending the committed change again. When storage cannot confirm the write, the retry appends the current value to replay. If the first write committed and the owner is unchanged, history can contain two `set` events with the same value. Use providers that return structured receipts. Older boolean results cannot confirm a replay-backed owner cleanup.

Every store call a run waits on - the job record, each surface, the durable store and the outcome write - can be bounded with `configureForget({ timeoutMs })`, with or without a job store; without it (the default) an erasure waits as long as the store takes. A call that does not answer in time fails its surface, so a hung store cannot hold `live.forget` forever and does not keep the other surfaces from running. A durable purge that commits after its timeout still announces the owner changes it reports. The call itself keeps running in the store, so every surface must tolerate a late finish.

When the job record cannot be confirmed - `begin` rejects, perhaps after the store committed it and the reply was lost, or times out - the call rejects with `FORGET_JOB_FAILED` and erases nothing. The process then abandons the record should it exist or land later, trying when the call fails, when a late reply arrives and at its next resume, so a refused erasure does not run afterwards. Only if the process exits before that does the recorded job run later like any other, completing the erasure that was asked for.

## In-memory store

`createForgetJobStore({ max })` holds at most `max` jobs (default 10000) and times leases by the process clock. A new job makes room by dropping the oldest job that will not run by itself again: completed or abandoned first, then exhausted ones, each reported as `forget.job-evicted`. A pending or failed job is never dropped: while every held job is one, `live.forget` rejects with `FORGET_JOB_FAILED` before erasing anything, so no erasure goes unrecorded. Resume or abandon open jobs to make room. The store lives in one process and does not survive a restart. Each process separately keeps the in-memory steps it owes for at most 10000 jobs; past that it drops its oldest exhausted job to make room, and when none is exhausted it does not keep the new job's steps. Either way `forget.local-dropped` reports it; a job still being retried is never dropped.

## Store contract

A store that must survive restarts implements these methods, each atomic per job `id`; every method may return a promise. The shared steps themselves - the durable store's `purgeUser` and a shared dead-letter store's `purgeUser` - must tolerate concurrent calls for the same user, since every worker's job runs them, possibly at the same time. With a job store, the durable store's `purgeUser(tenantId, userId, cascade, { signal })` receives an `AbortSignal` that fires when the job is abandoned or the run loses its lease to another run; a store may stop early on it. Times come from the store's own clock - Redis `TIME`, PostgreSQL `now()` - never from the caller, so process clocks do not decide leases. A lease belongs to one run and lasts until the store-clock time `leaseMs` after it was granted or last renewed; the run keeps it, even past that time, until another run claims the job.

| Method | Contract |
| --- | --- |
| `begin({ id, runId, leaseMs, userIdHash, tenantId, userId, cascade, shared })` | Create a `pending` job with `attempts: 1` and `rowsAffected: 0`, open steps `shared`, and the lease of `runId` for `leaseMs`. Durable before it resolves. Reject when `id` exists. |
| `renew({ id, runId, leaseMs })` | When `runId` holds the lease and no cancellation was asked for, extend it to `leaseMs` from now and resolve `true`. When `runId` holds the lease and a cancellation was asked for, or the job was abandoned through a cancellation while `runId` held it (`cancelledRunId`), change nothing and resolve `'cancelled'`: the run stops and abandons the job (or completes it, had it finished every step and the job is still open). When `runId` does not hold the lease (another run claimed the job, or it is finished or unknown), change nothing and resolve `false`: the run stops its shared steps and records nothing. The two answers must stay distinct, since only the first ends the job. |
| `claim({ id, runId, leaseMs, exhausted })` | When the job is `pending` or `failed` - or `exhausted` and `exhausted` is true - and no unexpired lease holds it: give the lease to `runId` for `leaseMs`, set `pending`, increment `attempts`, set `updatedAt`, and resolve `{ userId, userIdHash, tenantId, cascade, attempts, shared }`. A job whose cancellation was asked for and that no unexpired lease holds is abandoned (as `abandon` does) and resolves `null`; it is never claimed. Otherwise resolve `null` and change nothing. A failed job is claimable before its `retryAt`. |
| `complete({ id, runId, rowsAffected })` | Only when `runId` holds the lease, whether or not a cancellation was asked for: set `completed`, `completedAt` and `updatedAt`, add `rowsAffected`, clear `error`, release the lease, delete `userId`, `userIdHash`, `cascade` and the step list, resolve `true`. When the job was abandoned through a cancellation while `runId` held it, change nothing and resolve `'cancelled'`. Otherwise resolve `false`. |
| `fail({ id, runId, code, failedSurfaces, sharedDone, rowsAffected, retryAfterMs, exhausted })` | Only when `runId` holds the lease: remove `sharedDone` from the open steps, add `rowsAffected`, set `error: { code, failedSurfaces }` and `updatedAt`, release the lease, keep `userId` and `cascade`, and set `failed` with `retryAt` `retryAfterMs` from now - or, with `exhausted`, `exhausted` (never due again, claimable on request). When a cancellation was asked for, abandon the job instead (as a sweep does, keeping `runId` as `cancelledRunId`) and resolve `'cancelled'`; resolve `'cancelled'` too when the job was already abandoned through a cancellation while `runId` held it. Otherwise resolve `true` after a recorded failure and `false` when `runId` does not hold the lease. |
| `abandon({ id, runId })` | When the job is pending, failed or exhausted and no run holds its lease (it was released, or `runId` holds it): set `abandoned`, release the lease, delete `userId`, `userIdHash`, `cascade` and the step list, resolve `true`. When another run holds the lease, expired or not - a run keeps an expired lease until another run claims the job: record a cancellation, delete `userId`, `userIdHash` and `cascade` at once (the run holds its own copy; status, lease and step list stay), and resolve `'cancelled'` - `renew` then answers `'cancelled'` to that run, which stops and abandons the job, while `complete` and `fail` still close it. A cancelled job no unexpired lease holds is abandoned by the next `claim` or `due`, instead of being claimed or returned. Every abandon through a cancellation (by `claim`, `due` or `fail`, or by the holder's own `abandon({ id, runId })` of a cancelled job) keeps the run id that held the lease as `cancelledRunId`, so that run is answered `'cancelled'` rather than `false` afterwards. Resolve `false` for an unknown or finished job. An abandoned job is never claimed. |
| `get({ id })` | The job as `list` shows it, or `null` when the store holds no record of it. |
| `list({ status, limit })` | Jobs oldest `createdAt` first, optionally one status, at most `limit`, without `userId`, `cascade` or the step list. |
| `due({ limit, exhausted })` | Pending jobs whose lease expired and failed jobs past `retryAt`, earliest due first, then `createdAt`; with `exhausted`, the exhausted jobs with no unexpired lease instead, oldest first. At most `limit`. Every cancelled job with no unexpired lease is abandoned, not returned, independent of `limit`, so none stays pending. |
| Retention | Delete completed and abandoned jobs after a retention window the store chooses. |

In PostgreSQL `user_id`, `user_id_hash` and `cascade` are nullable columns: a finished job drops them, and a cancellation nulls them on a row that is still pending. `claim` is one statement: `UPDATE forget_jobs SET lease_run_id = $runId, lease_until = now() + $leaseMs * interval '1 millisecond', status = 'pending', attempts = attempts + 1, updated_at = now() WHERE id = $id AND (status IN ('pending', 'failed') OR ($exhausted AND status = 'exhausted')) AND (lease_run_id IS NULL OR lease_until <= now()) RETURNING ...` - completed and abandoned jobs never match. The claim statement adds `AND NOT cancel_requested`, and `claim` and `due` first abandon cancelled jobs no unexpired lease holds (`cancel_requested AND (lease_run_id IS NULL OR lease_until <= now())`, which also catches a lease that `fail` released). `abandon` records `cancel_requested` and nulls `user_id`, `user_id_hash` and `cascade` when `lease_run_id IS NOT NULL AND lease_run_id IS DISTINCT FROM $runId`, and `fail` abandons the job instead when `cancel_requested` is set. Every abandon through a cancellation sets `cancelled_run_id = lease_run_id`; `renew`, `complete` and `fail` answer `'cancelled'` when `status = 'abandoned' AND cancelled_run_id = $runId`. `renew`, `complete` and `fail` add `AND lease_run_id = $runId`; `renew` reads `cancel_requested` in the same statement to answer `'cancelled'` instead of extending the lease. In Redis each method is one script that reads `TIME` and works on the job hash and a due sorted set; in Redis Cluster a script must only touch keys in one slot, so give the job hashes and the due set one hash tag (for example `forget:{jobs}:<id>` and `forget:{jobs}:due`).

An outcome a store does not record (it throws, times out, or answers `false` because the run no longer holds the lease) leaves the job open and emits `forget.job-unrecorded`; the job is due again once the run's lease expires.
