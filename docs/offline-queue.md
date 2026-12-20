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

The scan covers standard SvelteKit 2 and 3 browser builds, including the source behind Kit's generated entries. A dynamic import of `svelte-realtime/client` in a Svelte event handler keeps the queue, even when the options come from runtime data. It checks Vite's resolved browser inputs and keeps the queue when it cannot read the entry's source, when a browser build watches for changes, or when development file watching is disabled.

Use `realtime({ offline: true })` in `vite.config.js` to guarantee inclusion when a build plugin, unscanned code, or a runtime-generated option enables the queue. Set `offline: false` to omit it explicitly. A bundle without the queue rejects `configure({ offline })` before applying the options in that call.

## Queue limits and failures

A call made while disconnected returns a promise. It resolves when the call is replayed after reconnection.

| What happens | Result |
| --- | --- |
| The queue is full | The oldest call rejects with `QUEUE_FULL` and `onReplayError` is called. |
| A call is older than `maxAge` at replay | It rejects with `STALE`. |
| `beforeReplay` returns a falsy value | It rejects with `STALE`. |
| `beforeReplay` throws or returns a promise | It rejects with `STALE` and development builds warn once per replay. The filter must answer synchronously. A thrown error is the rejection's `cause`. |
| The connection [closed for good](error-handling.md#connection-closed-for-good) | The promise rejects. `onReplayError` is not called. |

A call restored after a reload has no promise, so `onReplayError` is its only report. If that callback makes a call while the queue is full, it can push out one more entry. Realtime keeps the callback from emptying the queue this way.

## Choose a replay order

| `replay` setting | Behavior |
| --- | --- |
| `'sequential'` (default) | One call at a time, oldest first. |
| `'concurrent'` or `'batch'` | Ten calls at a time. |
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

A call cut off this way may already have reached the server. Every queued call carries an idempotency key, so a handler wrapped in `live.idempotent` can answer a repeat of a call it has finished with that call's result instead of applying it twice; [Idempotency keys](idempotency.md) says when a repeat finds that result.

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

Each persisted call carries an idempotency key. The queue creates one if needed. Wrap server handlers in [`live.idempotent`](idempotency.md) so a replay can receive the previous result. Choose the slot and TTL with the [storage limits](capacity.md) in mind.

`IDEMPOTENCY_IN_PROGRESS` and `IDEMPOTENCY_CAPACITY` keep the stored row, key and pending caller.

1. Pause the queue without a conflict or replay-error callback. Wait for `retryAfter` (at least one second), or double the delay from one second up to five minutes when no hint is given. A reconnect retries immediately.
2. Count the wait from the refusal. Concurrent and batch modes also wait for calls sent alongside it. Each refusal checks a 30-second total hold budget. A slow companion call can push a single round past that budget.
3. If a wait exceeds 30 seconds or would exceed the total, set the call aside. `onReplayError` reports it and later calls proceed. Keep the row and pending caller. Record its due time so even a page reload honors the wait.

Further refusals double the backoff up to five minutes. The backoff itself lives in memory. After a reload a repeated refusal can hold the queue again for about 15 seconds before the call is set aside.

## When retention runs out

A due call normally waits for any other hold. If its retention would expire first, send it ahead of the held call. Set aside a held call whose own retention would expire before its wait ends.

- A `retryAfter` beyond retention drops the call immediately as `STALE`.
- Shorten other waits, including the one-second minimum, for a last attempt up to five seconds before expiry. Use half the remaining time if shorter. Never retry before `retryAfter`.
- A late timer in a suspended tab can miss that attempt. The call expires. Refusal of the last attempt also drops it as `STALE`.

Replaying a set-aside call out of order leaves `gapDetected` set. Retention, scope and connection-close rules continue to apply.

## Isolate accounts and handle storage failures

- **`persistKey` prevents cross-user replay.** One browser profile, two logins: without a per-user key, user B's session would replay user A's stored mutations. Use a stable opaque key for each account. Changing `persistKey` or the store within a page switches queues: pending callers from the former scope reject with `OFFLINE_SCOPE_CHANGED`, and its stored rows remain available when that scope is opened again.

  The new scope restores its own rows and checkpoint before assigning sequence numbers to new calls. Enabling or disabling persistence also switches queues; configure it before accepting edits. An RPC already sent before the switch can still complete on the server, and its result settles only its original stored row.
- **Restored mutations have no promise holders** (the page reloaded); their outcomes surface through `onReplayError` / `onConflict` only.
- **Storage failures degrade, never break.** A blocked or broken IndexedDB (private windows, storage pressure) falls back to in-memory, with a warning in development: a mutation whose write failed still replays on reconnect, but it does not survive a reload, and a [connection closed for good](error-handling.md#connection-closed-for-good) rejects it.

  A failed initial scan pauses persistence. The browser retries on `pageshow` or a later write after backoff. Reconfiguring persistence retries as a new scope and rejects old callers with `OFFLINE_SCOPE_CHANGED`. If a later scan fails during replay, this page sends its own calls with their idempotency keys. Restored copies wait for a later successful scan.

  A custom store implementing `{ getAll, put, delete, clear }` (see `OfflineStore`) can replace IndexedDB entirely; its `put` resolves once the value is stored and rejects when it could not be, and its `getAll` rejects when it could not read (an answer that is not an array counts as a failed read).

The built-in store scans keys before reading values, so an unreadable mutation does not disable the other rows. Its sequence number stays reserved, the row stays stored for a later retry, and newer calls continue to persist. Custom stores can opt in with both `keys(prefix): Promise<string[]>` and `get(key): Promise<any>`; stores with only `getAll` retain the all-or-nothing restore behavior.

## Inspect persistence

Read `offlinePersistence()` from `svelte-realtime/client` to show persistence health in the app. It returns `{ status, unreadableRows, failedWrites }`: `disabled`, `restoring`, `ready`, `degraded` (an unreadable row/checkpoint or a failed mutation write or expiry deletion), or `memory` (storage is unavailable or ephemeral). The counts contain no row keys or mutation contents.

Failed writes cover the current scope; the built-in store also reports unreadable rows found in other namespaces during open-time retention cleanup. An unreadable row is retained and retried on the next restore; it is never automatically deleted as a corrupt value. Its missed replay also counts toward the upload checkpoint's gap detection. A failed keys-only scan disables writes to protect rows whose sequence numbers are unknown.

## Retention

Persisted mutations expire after seven days by default. Set `offline.retentionMs` to a positive finite duration to change this, including while the page stays open.

Each time IndexedDB opens, it reads every namespace in one pass. One write transaction deletes expired readable rows, including those from retired accounts, only when needed. Each step times out after five seconds. Unreadable records stay degraded until explicitly erased.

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

- `pendingMutations` - readable store with the live count of queued mutations waiting to be sent; the data source for a "3 pending edits" indicator. A replay takes its calls out of the count before it sends them, while `uploading` is true, and the ones a lost connection stops it from settling come back into it.
- `uploading` - readable store, `true` while a reconnect drain is replaying: the UI backpressure signal ("pause local writes while the upload pipe is busy").
- `offlineCheckpoint()` - `{ lastUploadedSeq, gapDetected }`: the highest enqueue seq that replayed successfully, and whether the upload order got a hole (consider refetching affected data). The gap opens when a mutation goes up while one queued before it failed or was dropped in the same upload batch, whichever of the two settled first, or when a mutation fails below one that already went up.

  An upload batch is the calls one reconnect replays, together with the replays that carry on one a lost connection or a page that closed cut off; a call the full queue drops counts in the batch that replays next. Persisted alongside the queue; `gapDetected` clears when a later upload batch goes up in full, with nothing failing, nothing cut off and nothing left queued.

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

One retry ever - a second CONFLICT drops. Server-side, apps encode their preconditions in the handler (a version check, an updated-at compare) and throw `LiveError('CONFLICT')` when they fail. CRDT documents never enter this path: merging is the type's own semantics.
