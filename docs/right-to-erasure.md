# Right to erasure (`live.forget`)

Call `live.forget(userId, opts)` from trusted server code after checking authorization. [Revoke access first](revoke.md) to prevent new activity, [on every server](revoke.md#several-servers) if you run more than one. Realtime erases framework state and purges the durable stores you configure.

- Supply `tenantId` if you use a tenant resolver, a `configureForget` store or a webhook dead-letter store. Use `tenantId: null` for untenanted state.
- On a cluster, [start a durable erasure consumer on each worker](erasure-jobs.md#cluster-erasure) before serving requests. A call waits for all workers and includes `job` and `workers` alongside the counts.
- Missing coordination or unconfirmed work rejects with `FORGET_INCOMPLETE`. Choose `scope: 'worker'` only when your application handles delivery.

```js
import { live } from 'svelte-realtime/server';

// In an admin handler, after your own authz check:
const res = await live.forget(targetUserId, {
  tenantId: ctx.tenantId,                  // server-trusted; never read straight off the wire
  onForget: ({ userIdHash, tenantId, rowsAffected }) =>
    auditLog.write({ action: 'erasure', userIdHash, tenantId, rowsAffected })
});
// res = { ok: true, at, rowsAffected, surfaces: { push, presence, rateLimit,
//         idempotency, smooth, webhookDeadLetter, aggregateCohorts, durable,
//         crdtDocs?, ownerSuccessions? } }
```

## What gets erased

| State | Cleanup |
| --- | --- |
| Push | Remove the user and every session across their sockets. |
| Presence | Clear grace timers, remove locally known cluster memberships and release room ownership. |
| Rate limits and idempotency | Clear buckets and use the per-user index to drop cached results. |
| Smoothed entities | Remove subscriber and RTT state, cross-instance surrogates, interest data including the reported location, the movement history when the entity key is the identity, and [the person's own entity](#entities-in-livesmooth-rooms). |
| Webhook dead letters | Purge events identified by the configured user extractor. |
| Aggregates with `forget: 'reset'` | Reset the entire reducer, windows, buckets, contributors and held output for all users. |

Your application must also delete its own stored and previously delivered data. Browsers, telemetry, backups and unregistered stores need separate cleanup. Follow the [deployment privacy checklist](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/privacy/v1/ropa-dpa-transfer-checklist.md).

## Entities in `live.smooth` rooms

The entity of a person ends with their connection. On one server, and for somebody connected to the server that runs the room, `live.forget` leaves it in the room until their page closes. For somebody connected to another server it removes the entity at once, for all viewers.

A page that stays open can join again as a new participant, so [revoke access first](revoke.md). Entities that your application made with `world.ensure` stay until it removes them.

With `snapshot: true` the person also leaves the saved state in Redis. It can still hold them for up to 30 seconds by default (`snapshotTtlMs` of the coordinator) in three cases: the room was already empty before the erasure, they were the last one in it and closed their page on the server that runs the room, or `svelte-adapter-uws-extensions` is `0.6.0-next.66` or older. If the server that runs the room dies during the erasure, it can take up to 70 seconds with the default values.

## Confirm completion and retry failures

After local cleanup, Realtime awaits `purgeUser`. In worker scope, a durable failure rejects with `LiveError('FORGET_STORE_FAILED')`. Use `configureForget({ timeoutMs })` to bound each call. A timeout fails that store's cleanup. Owner changes from a late commit are still announced.

An in-memory failure rejects with `FORGET_INCOMPLETE` after attempting the remaining surfaces and durable store. This includes a dead-letter store without `purgeUser` or a document authority without `drop`.

The `forget.incomplete` event lists failed surfaces without user IDs or exception payloads. `onForget` runs only when the call it was passed to completes, not when a [job finishes later](erasure-jobs.md#audit-erasures-that-finish-later). It may be async: `live.forget` does not wait for it, and a failure in it is ignored, so retry inside the hook if the audit record must not be lost. Fix failed cleanup and retry. Identity deletes are idempotent even after a lost Redis reply.

## Room membership and ownership

Pending cleanup keeps scrubbed retry targets within the presence-ref limit. The user cannot rejoin affected rooms until cleanup succeeds.

- For memberships held here, peers receive tenant-scoped presence and cursor removals. Each membership retains its own storage and publishing platform, even without an erasure platform. Missing or failed publication is retryable. Owner succession waits for replay publication.
- A durable store receives the Redis client that writes room presence and ownership in the fourth argument, as `options.roomStore`. Use its `redis` client and `key(name)` function together for those two room families. Other stores keep their own namespaces. Nothing is passed when no platform has Redis.
- `createForgetStore` from `svelte-adapter-uws-extensions` uses this writer in versions after `0.6.0-next.66`. It then erases the rooms of this application and no others, also when `platform.redis` and the store hold different objects for the same Redis. `0.6.0-next.66` ignores it and always looks at unprefixed room keys. With that version and a client that has a `keyPrefix`, keep the raw client on `platform.redis`.
- Remote-only rooms need the durable store. It removes presence and cursor rows, but connected peers keep these entries until resubscription. Realtime publishes owner changes reported by the store through the erasure platform or the platform captured at startup.

## Protect audit records

The optional `onForget` hook receives `userIdHash`, the first 32 hexadecimal characters of SHA-256 over the user ID by default. This unkeyed identifier matches the idempotency identity fingerprint. It is pseudonymous: records are linkable and predictable IDs can be recovered by hashing candidates.

To prevent matching without a secret, set `configureForget({ hashKey: auditKey })` once or pass `hashKey` to `live.forget`; the identifier becomes the first 32 hex characters of HMAC-SHA-256 over the same ID.

Use a cryptographically random secret of at least 32 bytes, supplied as a UTF-8 string or `Uint8Array` (including `Buffer`); strings are used literally, without hex/base64 decoding. Invalid keys fail before any erasure, even without a hook.

A per-call key overrides the configured key; omission inherits it, and explicit `null` chooses the unkeyed hash. `configureForget({ hashKey: null })` clears only the key; `configureForget(null)` clears all forget settings.

Keep the key separate from audit logs, in server-side secret storage, and share it only across processes that need matching identifiers. A key is copied at configuration, and each erasure captures its identifier before cleanup starts.

Rotation changes future identifiers; record a non-secret key version in your own audit envelope if you need to distinguish periods. Keyed identifiers remain stable and linkable for the same ID and key (also across tenants), and no longer match unkeyed idempotency fingerprints. Protect access to the records and set a finite audit retention period in either mode.

If you re-expose the result to untrusted clients, map it to a fixed shape first: a `0`-vs-`N` `rowsAffected` would otherwise reveal whether a user exists.

## Configure durable storage

Single-instance apps can erase framework-owned state without a durable store.

Every aggregate must declare `forget: 'reset'` for personal reducer data or `forget: 'retain'` when its reducer state, snapshots and outputs contain no personal data; a missing policy rejects with `FORGET_INCOMPLETE`. A rejected aggregate erasure preserves its pending hydration and output. Coordinated erasure includes every registered worker's aggregates. A durable purge alone cannot clear in-memory aggregates. Applications also erase their own stored and previously delivered data.

For a cluster, wire the durable layer once - `createForgetStore` composes the backend stores you already use:

```js
import { configureForget } from 'svelte-realtime/server';
import { createForgetStore } from 'svelte-adapter-uws-extensions/forget-store';

configureForget({
  store: createForgetStore({ registry, idempotency, presence, cursor }, { redis }), // redis: the client on platform.redis
  platform
});
```

Stores whose payloads are app-defined (sessions, dead-letter, replay buffers, task inputs) take a `forgetUserId(payload)` extractor so they can find the user; without it they are a documented no-op. Return the id as text, for example `String(row.authorId)` for a number. `null`, `undefined` and an empty string mean that the record belongs to nobody. The built-in dead-letter store also takes a finite number or a bigint as its text, so `live.forget('42')` finds a record whose extractor returned `42`. It reports any other value once as [`erasure.forget-user-id.invalid`](errors.md#diagnostic-erasure.forget-user-id.invalid) and keeps the record without a user.

A room with `owner: true` puts every change of its owner into the replay store as well, as `{ key: <user id>, reason }` on the topic `<room>:owner`. Hand the store you put on `platform.replay` to `createForgetStore` as well, even if your own events hold no user ids. `svelte-adapter-uws-extensions` after `0.6.0-next.66` erases these entries without an extractor, also in shared rooms and from before the update. Your extractor reads only your own events:

<!-- doc-code: ambient names="configureForget,createForgetStore,createReplay,cursor,idempotency,platform,presence,redis,registry" -->
```js
const replay = createReplay(redis, {
  forgetUserId: ({ data }) => data?.authorId
});
configureForget({ store: createForgetStore({ registry, idempotency, presence, cursor, replay }, { redis }), platform });
```

With `0.6.0-next.66` or earlier the extractor has to read the owners too: `({ topic, data }) => (topic.endsWith(':owner') && data?.key) || data?.authorId`. Owners of [shared rooms](shared-surfaces.md#participant-identity-and-erasure) who belong to a tenant then stay until `size` or `ttl` drops them.

PostgreSQL replay records the user when it stores an event. During erasure it also scans every row without a user and asks `forgetUserId` who owns it. This removes matching events from before you set the extractor, provided it can read their old format.

The in-memory webhook dead-letter store follows the same contract: `configureWebhooks({ deadLetter: createDeadLetterStore({ forgetUserId: ({ data }) => data.authorId }) })` stamps each retained event with its authoring user at capture time so forget can drop them; the purge matches only records whose topic is in the forgotten tenant's scope.

To keep a failed or interrupted erasure from being lost, record every call as a resumable job; the [erasure job contract](erasure-jobs.md) covers `configureForget({ jobs })`, `listForgetJobs()`, `resumeForgetJobs()` and `abandonForgetJob()`, and how in-memory erasure is retried per process.

## Return values from `purgeUser`

Return a total, an object of per-store counts or `{ rowsAffected, ownerSuccessions }`. A plain count leaves local succession in place for rooms this worker holds.

Use the envelope for rooms owned by the erased user but held only on other workers. Each `ownerSuccessions` entry supplies `{ topic, owner, reason }` with the room's wire data topic.

Realtime publishes to each room's `:owner` topic through replay. Live subscribers see the successor and resuming clients can retrieve it. `surfaces.ownerSuccessions` counts these updates. The room's `onOwnerChange` hook does not fire for these changes, because the worker that runs the erasure may not have loaded the room.

With `platform.redis`, a tab that is still open on another server does not bring the user back into the lists of a room. A visit that begins after the erasure does, unless another tab of the user is still open on the same server. On a Redis Cluster, a join that was sent before the erasure but reaches Redis only after it counts as a new visit.

## Remove shared documents

`live.doc`, `live.map` and `live.array` combine contributions into a shared state. You cannot remove a single author's edits from that merged state. Identify the affected documents in your application and name them in the cascade to drop each document in full.
<!-- doc-code: ambient names="live" -->
```js
await live.forget(targetUserId, {
  cascade: { crdt: ['notes:42', 'board:7'] }   // whole-document drops
});
```

Erasure destroys the loaded server replicas without persisting them. `surfaces.crdtDocs` counts the replicas actually dropped and is zero if none were loaded.

The document reloads from your persistence on its next open, so delete the persisted copies as part of your application's erasure: in `purgeUser`, or after `live.forget` has answered. A copy that you delete earlier can come back with a save that is running. `live.forget` waits for such a save, for at most `timeoutMs` of `configureForget` or 60 seconds, and rejects with `FORGET_INCOMPLETE` if it has not ended by then. Call it again, or with [erasure jobs](erasure-jobs.md#worker-jobs) wait until `listForgetJobs` shows no open `local` step, before you delete the copy yourself. Let the `guard` refuse the document until the erasure is complete and the copy is deleted: open pages sync again at once, and who opens it earlier loads the old copy. While `live.forget` runs on a worker, documents of the cascade open there only after it has answered. After five seconds a sync gets `UNAVAILABLE` and the page tries again. If `purgeUser` fails, they stay closed there with [cluster erasure](erasure-jobs.md#cluster-erasure) or a [job](erasure-jobs.md#worker-jobs), until the job is completed or abandoned or another `live.forget` has deleted the copy. After another process has finished the job this can take 30 seconds more. Without jobs they open again at once, so call `live.forget` once more. A restart opens them too. `persist.load` and `persist.store` receive the key `@t/<tenantId>/<logicalName>` for tenant documents and the logical name alone in the untenanted scope.

### What open pages see

A page keeps its own copy of a document, and that copy must not bring the content back.

- **Connected pages** clear their view when the replica is dropped and sync again. `lastRefusal` has the code `UNAVAILABLE` and the message `Reopen the document after erasure`.
- **Pages that were offline** are refused when they sync again and start over in the same way. What they wrote offline into the erased document is lost, because it cannot be separated from the old content.
- **Pages that were still loading the document** keep what was typed into them so far.
- **Pages built with an earlier version** do not tell the server when they last synced. Once a document was erased, their copy is refused at every reconnect unless it is empty. Reload them.
- Other documents keep their offline edits.

The server remembers when it erased which document as a digest of the name and two times. With [cluster erasure](erasure-jobs.md#cluster-erasure) and `createRedisForgetClusterStore`, all workers share this, also those that start later. The entries never expire.

Everywhere else a process keeps it in memory, and a restart forgets it. A page that was offline at the erasure and comes back after the restart then uploads its old copy. So that this cannot happen, put a generation into the name, for example `'notes:' + id + ':' + generation`. Raise it with each erasure and let the `guard` refuse older ones. A process keeps up to 50,000 erased documents. Beyond that it forgets the oldest, and then refuses every page that last synced before that erasure, also for other documents.

### Names of documents

Pass the original logical names in `cascade.crdt`. Realtime prepends the selected tenant to the whole name, including a literal `@t/` prefix. With `tenantId: null`, a name starting with `@t/` is refused with `INVALID_REQUEST`. The durable erasure store receives the tenant and logical names separately.

There is deliberately no `anonymize` mode: for durable rows the row delete is the only clean erasure, and aggregate privacy controls do not establish that arbitrary reducers contain no personal data.
