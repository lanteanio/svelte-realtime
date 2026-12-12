# Cluster document sync

Install one coordinator on `platform.crdt` for `live.doc`, `live.map` and
`live.array`. Each instance owns a local Yjs replica. The coordinator relays
edits, asks peers for missing state after a cold load and coordinates snapshot
writes. For setup and persistence requirements, see [the document guide](../README.md#shared-documents).

## Atomic document admission

Two individually valid edits can exceed a limit when combined. A snapshot writer lease coordinates persistence after admission. It cannot decide which concurrent edit is allowed. Use one shared `admissionStore` per document namespace on all workers for a global decision. When `platform.crdt` is present, both validation and an explicit `maxDocumentBytes` independently require this option. Declarations with an explicit retained limit and no store fail at `realtime().init` or, for lazy declarations, at first sync. Use it in place of `persist` and keep the coordinator for prompt delivery.

```js
import { createRedisDocAdmissionStore, live } from 'svelte-realtime/server';

const admissionStore = createRedisDocAdmissionStore(redis, { namespace: 'labels_v1' });
export const labels = live.map({
  topic: 'labels',
  guard: ctx => Boolean(ctx.user),
  admissionStore,
  maxDocumentBytes: 65536,
  validate: (_ctx, doc) => doc.getMap('root').size <= 100
});
```

Use a dedicated durable, non-evicting Redis primary with an ioredis-compatible client. Snapshots have no expiry. Provide storage and topic-count limits separately. The Redis implementation uses a single-key atomic operation and stores Base64 for compatibility with string clients. Durability across failover depends on the Redis deployment. For other databases implement `load(topic, { signal })` returning the latest approved `Uint8Array` or null if absent, and `compareAndSet(topic, expected, next, { signal })` atomically replacing exactly those previously loaded bytes. Return true for a confirmed write, false for a conflict, and throw if the outcome is uncertain. Reads and conditional writes must be linearizable. Keep snapshots immutable.

Each edit checks the current shared snapshot, applies size limits and validates the isolated result at the origin. A conflict repeats the decision up to four total attempts. The worker serializes up to 32 operations per document with a ten-second deadline per active operation. A timeout cannot undo a write already submitted. After an uncertain acknowledgement the writer resyncs to discover the outcome. Receivers read approved storage on relay hints, sync replies and each mount or resync. A lost final hint heals on the next sync. Keep background reconciliation enabled or explicitly call `resync()`. Readers never reauthorize the origin's accepted edit under their own context.

Deploy identical validation rules, garbage collection settings, limits and storage on every worker. Restart workers to change policy. Only populate the store with approved full snapshots. For migration, pause writes, validate and import existing snapshots, then switch all workers together. The framework trusts these shared snapshots on read. Avoid running older writers against the same namespace. Workers using only the default retained limit still admit edits locally. Their replicas can diverge if concurrent edits together exceed that limit.

For erasure, fence new writes across the cluster and drain outstanding operations before deleting the durable snapshot. The application owns that deletion. The Redis store exposes `key(tenantQualifiedTopic)` for this purpose. Run the normal in-memory document erasure on every worker and reopen the affected views. Do not reuse the key while an earlier storage operation could still complete.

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

With durable storage, coordinate writers using `acquirePersistDetailed(topic)`.
Return `{ acquired, fresh }` so the first writer under a new lease merges the
previous snapshot and relays any recovered updates before replacing it.
The older `acquirePersist(topic)` boolean cannot signal that handover.
