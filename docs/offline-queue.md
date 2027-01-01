# Offline queue

Queue RPC calls when the WebSocket is disconnected and replay them on reconnect.

Turn it on with `configure({ offline })`:

```js
import { configure } from 'svelte-realtime/client';

configure({
  offline: {
    queue: true,        // enable offline queuing
    maxQueue: 100,      // drop oldest if queue exceeds this (default: 100)
    maxAge: 60000,      // auto-reject queued calls older than this (ms)
    beforeReplay(call) {
      // Return a falsy value (or nothing) to drop the call
      return Date.now() - call.queuedAt < 60000; // drop if older than 1 minute
    },
    onReplayError(call, error) {
      console.warn('Replay failed:', call.path, error);
    }
  }
});
```

## Include the queue in your build

The Vite plugin includes the queue when it sees offline configuration or cannot resolve the options it scans under `src/` and in dependencies that use this package.

The scan covers standard SvelteKit 2 and 3 browser builds, including the source behind Kit's generated entries, and any extra Svelte component extensions configured in `svelte.config.js` or `@sveltejs/vite-plugin-svelte` (such as `.md` or `.svelte.md` for mdsvex). Plain Markdown files that are not compiled as Svelte are not scanned. A dynamic import of `svelte-realtime/client` in a Svelte event handler keeps the queue, even when the options come from runtime data. It checks Vite's resolved browser inputs and keeps the queue when it cannot read the entry's source, when a browser build watches for changes, or when development file watching is disabled.

Use `realtime({ offline: true })` in `vite.config.js` to guarantee inclusion when a build plugin, unscanned code, or a runtime-generated option enables the queue. Set `offline: false` to omit it explicitly. A bundle without the queue rejects `configure({ offline })` before applying the options in that call.

## Queue limits and failures

A call made while disconnected returns a promise. It resolves when the call is replayed after reconnection.

| What happens | Result |
| --- | --- |
| The queue is full | The oldest call rejects with `QUEUE_FULL` and `onReplayError` is called. |
| A call is older than `maxAge` at replay | It rejects with `STALE`. |
| `beforeReplay` returns a falsy value | It rejects with `STALE`. |
| `beforeReplay` throws or returns a promise | It rejects with `STALE` and development builds warn once per replay. The filter must answer synchronously. A thrown error is the rejection's `cause`. |
| The server refuses it with `UNAUTHENTICATED` and the queue has a `persistKey` | It [waits for the sign-in](#when-the-session-has-ended). `onReplayError` is called. |
| The server answers `RATE_LIMITED` or `UNAVAILABLE` with `retryAfter` | The queue [waits and retries](#retrying-a-busy-server). |
| Its answer was lost before, and the server [may have forgotten](#recover-interrupted-replays) whether it ran | It rejects with `IDEMPOTENCY_KEY_EXPIRED` and `onReplayError` is called. |
| Its stored copy [can be neither updated nor deleted](#storage-failures) | It waits with `OFFLINE_STORE_FAILED`. `onReplayError` is called. |
| The server refuses it for another reason | It rejects with that error and `onReplayError` is called. [A busy server](#retrying-a-busy-server) is the exception. |
| The connection [closed for good](error-handling.md#connection-closed-for-good) | The promise rejects. `onReplayError` is not called. |

A call restored after a reload has no promise, so `onReplayError` is its only report. Without that hook the console says once per page that an edit was given up. If that callback makes a call while the queue is full, it can push out one more entry. Realtime keeps the callback from emptying the queue this way.

## Choose a replay order

| `replay` setting | Behavior |
| --- | --- |
| `'sequential'` (default) | One call at a time, oldest first. |
| `'concurrent'` or `'batch'` | Up to ten calls at a time. |
| Function | Receive copies oldest first and synchronously return an array in the order to send. |

A function may return original entries, copies retaining `resolve`, or JSON copies matched by `seq` and `idempotencyKey`. For example, `JSON.parse(JSON.stringify(queue))` works. Changing a copy only takes effect when you return it. Edit `path` or `args` to migrate a queued call to a renamed RPC. The original key stays.

## Dropping a call

Omitting an entry or returning `null` for it rejects that call with `STALE` and invokes `onReplayError`, as with a `beforeReplay` drop. An empty array drops everything. An `undefined` item warns in development and counts as an omission when other entries match.

Arguments must serialize as JSON. A cycle or `BigInt` in stored arguments drops the call before your function sees the remaining entries. Unserializable returned arguments drop the call unless a valid copy also appears. The serialization error is the `cause` of `STALE`.

## Invalid replay results

If your function throws, returns a promise or produces a non-array, Realtime warns in development and replays the original queue. This also happens when the array contains non-null items but none match a queued call, for example if a `map` callback forgot to return. Use `beforeReplay` to refuse a call.

## Recover interrupted replays

If the connection drops again while the queue is replaying, the replay stops there: the calls it cut off and the ones it had not sent yet stay queued as they were, their promises still pending, and `onReplayError` is not called for them (past `maxQueue`, the oldest are dropped with `QUEUE_FULL` as usual).

They replay in order once the connection is back (at once if it never went down, as after a device sleep), going through `maxAge` and `beforeReplay` again.

A call cut off this way may already have run on the server. Every queued call carries an idempotency key, so a handler wrapped in [`live.idempotent`](idempotency.md) answers the repeat with the first result instead of applying it twice. The repeat also says that the call was sent before. If the server [no longer knows](idempotency.md#how-long-a-key-is-remembered) whether it ran, it refuses the call with `IDEMPOTENCY_KEY_EXPIRED`, and `onReplayError` gets the edit so that the app can check.

**Without `live.idempotent` nothing stops a second run**, however short the interruption was. Wrap every handler that must not run twice. For the others, the hooks tell you: `call.sentAt` is the time the call was first sent, and it is only there if no answer came back.

<!-- doc-code: ambient names="configure" -->
```js
configure({
  offline: {
    queue: true,
    // Never repeat an edit that may have gone through.
    beforeReplay: (call) => call.sentAt === undefined
  }
});
```

A queued call keeps a copy of its arguments in the form the wire carries them (JSON), taken when the call is made. That copy is what replays, what is stored, and what `beforeReplay`, `onReplayError`, `onConflict` and a `replay` function see (a `Date` as its ISO string, a class instance as a plain object), so `save(form)` with a `$state` form replays the values it was called with even if the form changes before the reconnect.

Each queued call holds its own copy until it settles, so a large object saved over and over while offline is held once per call, up to `maxQueue`. A call whose arguments cannot be serialized (a `BigInt`, a cycle) is not queued.

## Simulating offline

`simulateOffline()` takes the connection down the way a dropped network does, without touching the browser: the socket closes, `status` reads `'disconnected'`, calls go to the queue above and streams wait to resubscribe.

Nothing reconnects until `resumeOnline()`, which reconnects at once; streams resubscribe and the queue replays as after any reconnect. The pause spends none of the adapter's reconnect budget and never ends in `'failed'`, so a demo's "Go offline" button or an app test can drive the offline path directly:

<!-- doc-code: ambient names="configure,save" -->
```js
import { configure, simulateOffline, resumeOnline } from 'svelte-realtime/client';

configure({ offline: { queue: true } });
simulateOffline();
const saved = save(draft); // queued, not sent
resumeOnline();            // reconnects; the call replays and `saved` resolves
```

## Durable persistence (survive a reload)

By default the queue lives in memory and dies with the tab. Turn on `persist` and queued mutations survive reloads and browser restarts - stored in IndexedDB, restored on the next load, and replayed on reconnect:
<!-- doc-code: ambient names="configure" -->
```js
configure({
  offline: {
    queue: true,
    persist: true,            // IndexedDB (in-memory fallback under SSR/node)
    persistKey: accountKey    // opaque per-account key, never an email or raw user id
  }
});
```

With `persist: true`, the queue picks IndexedDB when available and memory otherwise. To choose the storage yourself, import `createIndexedDbStore` or `createMemoryStore` from `svelte-realtime/client` and pass the result as `offline.persist`. `createIndexedDbStore()` opens IndexedDB lazily in the browser. `createMemoryStore()` keeps entries only for the life of that store, which is useful in tests.

## Sharing a queue across tabs

Use the same store and opaque `persistKey` in tabs that share an account. Durable browser stores, including wrappers that delegate to IndexedDB, write keys of the form `q:<persistKey>:<12 digits>:t<12 hex>`. The suffix identifies one tab's queue lifetime. Tabs can assign the same sequence number without replacing each other's work. The built-in memory store remains local.

On a secure origin, Web Locks serialize drains of a namespace across tabs in the same storage partition. Each tab checks which rows remain after it acquires the lock. On `pagehide` it releases the lock. Without Web Locks, tabs use a short BroadcastChannel arbitration window when available. That fallback is best effort. A suspended or busy tab can miss the window. An interrupted send can also reach the server before its row is deleted. Use `live.idempotent` for operations you cannot safely repeat.

A tab that replays another tab's entry sends the result or public error details to the original caller through BroadcastChannel. A waiting tab checks stored retry times when a peer has deferred a call. Replies are transient. A peer's verified `clearOffline()` reports `OFFLINE_CLEARED` to active callers. If a stored row disappears without a reply, the caller rejects with `OFFLINE_OUTCOME_UNKNOWN`. This can happen when storage is cleared, messaging is unavailable or the original page was suspended. Check the server state before retrying.

**Before downgrading**, drain the queue or explicitly erase unwanted calls using this version. The current reader accepts older keys. Version 0.6.0-next.93 and earlier ignore suffixed rows during replay and `clearOffline()`.

## Retrying a busy server

Each persisted call carries an idempotency key. The queue creates one if needed. Wrap server handlers in [`live.idempotent`](idempotency.md) so a replay can receive the previous result. Right before a stored call is sent for the first time, its stored copy is marked, so a page that closes or crashes before the answer arrives leaves that information to the next one. Calls that still wait for their turn carry no mark and run later. The queue waits for that write, so a slow custom store slows the upload down. With [several workers](clustering.md#what-each-worker-keeps-for-itself) or servers they need a [shared store](idempotency.md#several-workers-or-servers). Choose the slot and TTL with the [storage limits](capacity.md) in mind.

`IDEMPOTENCY_IN_PROGRESS`, `IDEMPOTENCY_CAPACITY` and an `OVERLOADED` from [RPC admission](rpc-admission.md) keep the stored row, key and pending caller. An `OVERLOADED` that a handler throws itself fails the call.

A `RATE_LIMITED` or `UNAVAILABLE` answer with `retryAfter` also keeps the call. For example, replay can reach a [rate limit](rate-limiting.md) after only a few edits. The queue waits and continues in order with the default replay setting. Without `retryAfter` these refusals fail the call. `FORBIDDEN` and `VALIDATION` always fail it. [Retention](#when-retention-runs-out), `maxAge` and `clearOffline()` still end the wait.

The queue pauses without invoking a conflict or replay-error callback. It waits for `retryAfter` with a one-second minimum. For admission and idempotency refusals without a hint, the delay starts at one second and doubles up to five minutes. After a reconnect the page still waits for the time the server named. With no hint it retries on reconnect.

The wait starts at refusal. Concurrent and batch modes also wait for calls sent alongside the refused call. Each refusal checks a total hold budget of 30 seconds. A slow companion call can take a round past that budget.

If a wait exceeds 30 seconds or would exhaust the remaining budget before it ends, the queue sets that call aside. `onReplayError` reports it and later calls proceed. The row and pending caller stay in place. The saved due time survives a reload.

The backoff for refusals without `retryAfter` lives only in memory and starts over after a reload.

## When the session has ended

If the session ends while the page is offline, and your `upgrade` hook lets visitors in without one, the page comes back as a guest. The server then refuses its edits with `UNAUTHENTICATED`. With a `persistKey` such an edit stays queued and stored, its caller goes on waiting, and `onReplayError` tells you to ask for the sign-in:

<!-- doc-code: ambient names="configure,accountKey,askForSignIn" -->
```js
configure({
  offline: {
    queue: true,
    persist: true,
    persistKey: accountKey,
    onReplayError(call, error) {
      if (error.code === 'UNAUTHENTICATED') askForSignIn();
    }
  }
});
```

The page cannot see who is signed in, and somebody else can sign in on the same device in another tab. So a reconnect that happens by itself never sends these edits, also not when the same person is back. It takes one of these steps:

- With `persist`, a page load after the sign-in sends them. Another tab with the same key that loads then does it too, and the callers of the first tab get their answers.
- On an open page, call `simulateOffline()` and `resumeOnline()` after the sign-in. If somebody else signed in, call `configure()` with their `persistKey` between the two. The edits then stay stored under the first key. Without that, `resumeOnline()` sends them as the new user.
- `close()` and `connect()` do not help. They keep stored edits back until the next page load and reject the ones in memory.

If the page is still a guest after one of these steps, `resumeOnline()` costs one call per function, or up to ten with `replay: 'concurrent'`, and a page load costs one per edit. Retention, `maxAge`, `beforeReplay` and `clearOffline()` still end the wait.

Without a `persistKey` nothing says whose edit it is, so it rejects. `FORBIDDEN` rejects as well. A guard that throws a plain error answers it to a guest who has an ID, so let it throw `new LiveError('UNAUTHENTICATED')` for guests.

## When retention runs out

A due call normally waits for any other hold. If its retention would expire first, send it ahead of the held call. Set aside a held call whose own retention would expire before its wait ends.

- A `retryAfter` beyond retention drops the call immediately as `STALE`.
- Shorten other waits, including the one-second minimum, for a last attempt up to five seconds before expiry. Use half the remaining time if shorter. Never retry before `retryAfter`.
- A late timer in a suspended tab can miss that attempt. The call expires. Refusal of the last attempt also drops it as `STALE`.

Replaying a set-aside call out of order leaves `gapDetected` set. Retention, scope and connection-close rules continue to apply.

## Isolate accounts and handle storage failures

**Use a stable opaque `persistKey` for each account.** Without one, user B can log in to the same browser profile and replay user A's stored mutations.

Changing `persistKey` or the store switches queues. Enabling or disabling persistence also switches queues, so configure it before accepting edits.

- Pending callers from the old scope reject with `OFFLINE_SCOPE_CHANGED`. Its rows stay available for the next time you open it.
- An RPC already sent can still complete on the server. Its result settles only its original stored row.
- The new scope restores its own rows and checkpoint before assigning sequence numbers to new calls.

After a page reload, restored mutations have no waiting promises. Their outcomes reach you only through `onReplayError` or `onConflict`.

### Storage failures

If IndexedDB is blocked or unavailable, for example in a private window or under storage pressure, the queue falls back to memory. Development builds warn. A failed write can still replay on reconnect, but a reload loses it and a [connection closed for good](error-handling.md#connection-closed-for-good) rejects it.

Before a stored call is sent for the first time, its copy has to say so. Otherwise a later page would take it for new and could run it twice. If the store refuses that change twice, the queue deletes the copy and sends the call from memory, like one whose write failed. If the copy cannot be deleted either, the call is not sent. It waits and is tried again, and after about 15 seconds `onReplayError` reports it with `OFFLINE_STORE_FAILED`. `offlinePersistence()` shows `degraded` in both cases.

A failed initial scan pauses persistence. The browser retries on `pageshow` or a later write after backoff. Reconfiguring persistence retries as a new scope and rejects old callers with `OFFLINE_SCOPE_CHANGED`. If a later scan fails during replay, this page sends its own calls with their idempotency keys. Restored copies wait for a later successful scan.

A custom `OfflineStore` implementing `{ getAll, put, delete, clear }` can replace IndexedDB. Its `put` must resolve after storage succeeds and reject on failure. Its `getAll` must reject if it cannot read the queue. Returning anything other than an array also counts as a failed read.

The built-in store lists keys first, then reads each value separately. If a mutation is unreadable, its row stays in storage for a later retry and its sequence number remains reserved. Other rows can still load, and new calls can still be saved.

For the same behavior in a custom store, implement both `keys(prefix): Promise<string[]>` and `get(key): Promise<any>`. With only `getAll`, the whole restore succeeds or fails together.

## Inspect persistence

Read `offlinePersistence()` from `svelte-realtime/client` to show persistence health in the app. It returns `{ status, unreadableRows, failedWrites }`: `disabled`, `restoring`, `ready`, `degraded` (an unreadable row/checkpoint or a failed mutation write or expiry deletion), or `memory` (storage is unavailable or ephemeral). The counts contain no row keys or mutation contents.

Failed writes cover the current scope; the built-in store also reports unreadable rows found in other namespaces during open-time retention cleanup. An unreadable row is retained and retried on the next restore; it is never automatically deleted as a corrupt value. Its missed replay also counts toward the upload checkpoint's gap detection. A failed keys-only scan disables writes to protect rows whose sequence numbers are unknown.

## Retention

Persisted mutations expire after seven days by default. Set `offline.retentionMs` to a positive finite duration to change this, including while the page stays open.

An expired edit is deleted and never sent. `onReplayError` gets it with `STALE`, also when it expired while the page was closed: then the next page with the same `persistKey` reports it. Expired edits of other accounts are deleted without a report.

Each time IndexedDB opens, it reads every namespace in one pass. One write transaction deletes the expired readable rows of other accounts, only when needed. The queue in use deletes its own and reports them. Each step times out after five seconds. Unreadable records stay degraded until explicitly erased.

Checkpoints renew their expiry on write. Expired checkpoints disappear once the namespace has no queued rows. A checkpoint without an expiry gets one at first open.

## Custom stores

The client removes expired rows from the active queue during restore. Custom stores own cleanup in inactive namespaces.

If another writer shares the namespace, implement `deleteExpired(key, { now, retentionMs }): Promise<boolean>`. Atomically recheck expiry before deleting. Return `true` after committed deletion, `false` for a fresh or missing row and reject on failed reads or writes.

Use the earlier of finite `expiresAt` (legacy rows use `queuedAt + seven days`) and `queuedAt + retentionMs`. Missing timestamps supply no age limit. Built-in stores delete conditionally. Without this method the client uses `delete` and assumes exclusive ownership.

For logout or local data erasure, stop accepting new edits and **await `clearOffline()` before switching accounts or disabling persistence**:

```js
import { clearOffline } from 'svelte-realtime/client';
await clearOffline();
```

It clears the active queue and checkpoint, rejects its pending callers with `OFFLINE_CLEARED`, waits for pending writes, and verifies storage deletion. `clearOffline({ persistKey: oldOpaqueKey })` erases another namespace in the currently configured store without emptying the active queue. With persistence disabled there is no configured store, so it resolves without erasing anything: configure the store that holds the old rows before clearing them.

A failed or unverifiable deletion rejects with `OFFLINE_CLEAR_FAILED`; handle that failure before claiming local data was erased. Calls created after clearing starts belong to the new queue.

Stop edits in every tab before erasing. A peer may still be writing or have a request in flight. A clear cannot undo a mutation already sent to the server. Switching accounts keeps stored rows for the previous account. Use explicit erasure when logging out if they should be removed.

## Upload checkpoint and consumer stores

```js
import { pendingMutations, uploading, offlineCheckpoint } from 'svelte-realtime/client';
```

Use the two readable stores to show upload progress.

- `pendingMutations` counts mutations waiting to be sent. Use it for a "3 pending edits" indicator. A replay removes calls from the count before sending them. If the connection drops, unsettled calls return to the count.
- `uploading` is `true` while a reconnect replays calls. Use it to pause local writes during an upload.

`offlineCheckpoint()` returns `{ lastUploadedSeq, gapDetected }`. The checkpoint persists alongside the queue.

- `lastUploadedSeq` is the highest enqueue sequence number that replayed successfully.
- `gapDetected` flags a successful upload with an earlier mutation that failed or was dropped in the same upload batch. Either call can settle first. A failure below a sequence number already uploaded also flags a gap. Consider refetching the affected data.

An upload batch includes the calls replayed on one reconnect and any later replays needed to finish after a disconnect or page close. A call that a full queue dropped, that expired while the page was closed or that a [final close](error-handling.md#connection-closed-for-good) rejected counts toward the next batch. If another tab replays the calls of this page, this page shows the checkpoint of that tab.

A call that fails as the last one of its batch sets no flag, since nothing went up after it. `onReplayError` reports each failure.

A later batch clears `gapDetected` only when it finishes without failures or interruptions and leaves the queue empty.

## Conflict resolution (replayed mutations)

When a REPLAYED mutation is rejected by the server with `LiveError('CONFLICT')` - the canonical app-thrown code for "the server state moved under this write" - the queue resolves it per policy instead of the plain error path:
<!-- doc-code: ambient names="configure" -->
```js
configure({
  offline: {
    queue: true,
    conflictResolution: 'custom',                  // 'server-win' (default) | 'lww' | 'custom'
    onConflict(call, error) {
      // Return an args array to re-issue ONCE with merged args; anything else drops.
      return [mergeArgs(call.args, error.data)];
    }
  }
});
```

- `'server-win'` (default): drop the local mutation - the server state stands. `onConflict` is notified (return value ignored).
- `'lww'`: re-issue the same call once - the local write wins by being applied last.
- `'custom'`: `onConflict(call, error)` decides (args array = one re-issue with merged args, taken as JSON; an array that cannot be serialized, or anything else = drop).

The queue retries at most once. A second `CONFLICT` drops the call.

In your server handler, check the version or last update time and throw `LiveError('CONFLICT')` if the precondition fails. CRDT documents bypass this policy because the type defines how to merge changes.
