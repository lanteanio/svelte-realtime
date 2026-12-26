# Cluster document sync

Install one coordinator on `platform.crdt` for `live.doc`, `live.map` and
`live.array`. Each instance owns a local Yjs replica. The coordinator relays
edits, asks peers for missing state after a cold load and coordinates snapshot
writes. For setup and persistence requirements, see [the document guide](shared-documents.md).

## Atomic document admission

Two individually valid edits can exceed a limit when combined. A snapshot writer lease coordinates persistence after admission. It cannot decide which concurrent edit is allowed. Use one shared `admissionStore` per document namespace on all workers for a global decision. It is optional for `maxDocumentBytes`. Without it every worker counts its own replica and reports an edit that another worker accepted and it cannot hold. `validate` requires it when `platform.crdt` is present. Use it in place of `persist` and keep the coordinator for prompt delivery.

```js
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createRedisDocAdmissionStore, live } from 'svelte-realtime/server';

const redisClient = createRedisClient({ url: process.env.REDIS_URL });
const admissionStore = createRedisDocAdmissionStore(redisClient, { namespace: 'labels_v1' });
export const labels = live.map({
  topic: 'labels',
  guard: live.access.owner(),
  admissionStore,
  maxDocumentBytes: 65536,
  validate: (_ctx, doc) => doc.getMap('root').size <= 100
});
```

Use a dedicated durable, non-evicting Redis primary. `createRedisDocAdmissionStore` accepts either an `ioredis` client (`eval` and optional `evalsha`) or the client object returned by `createRedisClient` (automatically applying its key prefix). Documents have no expiry; provide storage and topic-count limits separately. Each document lives in one Redis hash: commits append only the incremental Base64 update under one atomic script and compact into a single `base` snapshot once pending updates outweigh the base snapshot (at least 16 KiB) or reach 512 commits. Durability across failover depends on the Redis deployment.

For other databases, implement `DocAdmissionStore`:
- `load(topic, { since, signal })`: return `null` if absent, or `{ revision, complete, updates }`. When `since` matches a known revision, return `complete: false` with only the `Uint8Array` updates after `since`; otherwise return `complete: true` with updates that reconstruct the full document.
- `commit(topic, { expected, revision, update, snapshot }, { signal })`: atomically append `update` and advance the revision to `revision` only when the stored revision equals `expected` (`null` for a new document). Call `snapshot()` lazily if the backend needs a compacted full state. Return `true` for a confirmed write, `false` for a revision conflict, and throw if the outcome is uncertain. Reads and commits must be linearizable.

Queued edits from a mount are merged into one candidate update per turn and admitted together against the latest revision, releasing the RPC call slot on enqueue so rapid edit bursts cost one commit round trip per batch instead of dropping frames. A revision conflict re-reads only the missing updates and retries with randomized backoff after two conflicts until the ten-second batch deadline. Transient `OVERLOADED`, `UNAVAILABLE` or missing-earlier-edits replies ask the client to resync via state-vector upload without discarding local edits; content, structural and size refusals (`VALIDATION`, `UPDATE_TOO_LARGE`, `DOCUMENT_TOO_LARGE`, `ROOT_TYPES_LIMIT_EXCEEDED`, `UPDATE_TOO_COMPLEX`, `MALFORMED_UPDATE`) discard optimistic state, reload accepted state and populate `lastRefusal`. Receivers pull only unseen updates from storage on relay hints, sync replies and mount/resync. A lost final hint heals on the next sync; keep background reconciliation enabled or call `resync()`. Readers never reauthorize the origin's accepted edit under their own context.

Deploy identical validation rules, garbage collection settings, limits and storage on every worker. Restart workers to change policy across a cluster. Only populate the store with approved full snapshots. To migrate existing persisted snapshots, pause writes, seed each topic with `seed(topic, snapshot)` (which returns `false` without overwriting an existing entry), and then switch all workers together:

```js
import { createRedisDocAdmissionStore } from 'svelte-realtime/server';

async function migrateSnapshot(redisClient, topic, existingSnapshot) {
  const store = createRedisDocAdmissionStore(redisClient, { namespace: 'labels_v1' });
  await store.seed(topic, existingSnapshot);
}
```

For erasure, fence new writes across the cluster and drain outstanding operations before deleting the durable key. The application owns that deletion. The Redis store exposes `key(tenantQualifiedTopic)` for this purpose. Then erase the document with `live.forget` on every worker, which [resets open pages](right-to-erasure.md#what-open-pages-see). Use [cluster erasure](erasure-jobs.md#cluster-erasure) for it: with `scope: 'worker'` calls the workers do not share when a document was erased, so for a minute after its own erasure a worker ignores edits of it from workers that erased it earlier or not at all. It asks them for these edits afterwards. A worker that starts later accepts old copies. Do not reuse the key while an earlier storage operation could still complete.

## Migrating a coordinator

**Unreleased.** The first Realtime release containing this change accepts both
`Uint8Array` and `number[]` in all three inbound handlers. Upgrade every
Realtime worker before switching an existing provider to typed vectors.
Older workers can mistake a typed vector for a request for the entire document.

Existing coordinators that send arrays continue to receive arrays. To receive
typed updates, cold-load state vectors and sync replies, set `binaryBytes: true`
on a coordinator that accepts `Uint8Array` on all three methods. For example,
the Redis coordinator from the extensions package accepts both representations.

```js
import { createCrdtCluster } from 'svelte-adapter-uws-extensions/redis/crdt';

const crdt = Object.assign(createCrdtCluster(redisClient), { binaryBytes: true });
Object.assign(platform, { crdt });
```

A typed vector passed to `onSyncRequest` requests a typed response to that call
even if `binaryBytes` is absent. This includes a zero-length typed vector used
for a local snapshot read. A coordinator whose reply method requires an array
must keep supplying array vectors. No feature negotiation changes the JSON
client protocol. Its `diff` and `sv` fields remain arrays.

## Provider contract

The server exports `CrdtCluster`, `CrdtClusterHandlers` and `CrdtClusterBytes`
from `svelte-realtime/server`. Treat byte buffers as read-only. Preserve the
declaration key and the resolved topic together, including any tenant scope.

| Coordinator receives | Realtime handler on the receiving instance |
| --- | --- |
| `relayUpdate(declKey, topic, bytes)` | `onUpdate(declKey, topic, bytes)` merges the peer edit locally without relaying it again. |
| `requestSync(declKey, topic, stateVector)` | `onSyncRequest(declKey, topic, stateVector, fromInstance)` computes what the requester lacks. |
| `sendSyncReply(declKey, topic, bytes, toInstance)` | `onSyncReply(declKey, topic, bytes)` merges the targeted diff and delivers only new state to local subscribers. |

Realtime supplies the callbacks through `onMessage(handlers)`. The coordinator
can call `handlers.hasTopic(declKey, topic)` to check for a loaded replica
without encoding a snapshot or loading the document. Requests for an unheld
topic receive no reply. For a held topic, Realtime calls `sendSyncReply`
synchronously when a diff is available. A coordinator reading its own state
can capture that reply before `onSyncRequest` returns.

For [snapshot persistence](shared-documents.md#persistence-and-ownership),
Realtime prefers `persistWithLease(topic, persist, hooks)`. Keep the lease
renewed through the following calls and release it when they settle.

1. Call `persist.load(topic, { signal })` when present on a fresh lease or
   when `hooks.alwaysLoad` is true. Pass a non-null result to `hooks.merge`.
2. Read `hooks.getState()` after the merge. For a non-null state, await
   `persist.store(topic, state, { fence, signal })`. Supply a positive safe
   integer fence and the same signal as for the load.
3. Abort the signal if ownership is lost and skip any remaining calls.
   Return `{ acquired, fresh, fence, stored, aborted }`. Set `aborted` even
   if the store completed after lease loss. Let hook failures reject and
   release the lease then too. Realtime rejects after 60 seconds if storage
   never answers.

Older coordinators can return `{ acquired, fresh }` from
`acquirePersistDetailed(topic)` to trigger the merge on a new lease.
The `acquirePersist(topic)` boolean cannot signal that handover.
With any of these methods, a refusal keeps the replica for retry. Once nobody
has the document open, Realtime asks again every second with
`svelte-adapter-uws` releases after `0.6.0-next.99`, and after
`debounceMaxWait` with older ones. Every waiting worker eventually needs a
turn to save its own edits and unload.
