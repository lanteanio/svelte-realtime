# Cluster document sync

Install one coordinator on `platform.crdt` for `live.doc`, `live.map` and
`live.array`. Each instance owns a local Yjs replica. The coordinator relays
edits, asks peers for missing state after a cold load and coordinates snapshot
writes. For setup and persistence requirements, see [the document guide](../README.md#shared-documents).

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
