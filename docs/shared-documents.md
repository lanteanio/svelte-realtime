# Shared documents

`live.doc()` / `live.map()` / `live.array()` merge edits for collaborative state such as boards, forms, and text. Local edits apply immediately to a replica, and concurrent accepted edits converge.

The helpers share a namespace per tenant and one for the untenanted scope. Use one declaration for each document and disjoint topic ranges across workers and deployments. Duplicate literals, identical resolver source, and detectable worker-local overlaps are refused.

Set `maxUpdateBytes` (positive safe integer, defaults to the smaller of 256 KiB and the document limit) and `maxDocumentBytes` (safe integer of at least two bytes, defaults to 1 MiB) to set per-declaration limits. The document limit also covers pending state and snapshots loaded from persistence or other workers.

During sync the server tells the client the update limit and the adapter's configured WebSocket payload limit. If the reply omits them, the client uses 256 KiB for the update and 1 MiB for the encoded frame. A transaction or reconnect upload above either limit is discarded locally with `UPDATE_TOO_LARGE` before it is sent. The view's `lastRefusal` exposes this error and the authority's `UPDATE_TOO_LARGE`, `DOCUMENT_TOO_LARGE`, and `MALFORMED_UPDATE` refusals. The affected replica reloads accepted state.

In development, a document keeps its replica across a hot reload when the
topic string or resolver source stays the same. Editing the resolver source
creates a new declaration. If it resolves to an old name, sync returns
`UNAVAILABLE` while the previous replica is mounted or saving. Close the
old connections and let persistence finish. The document channel retries
while connected. Configure persistence before changing resolvers if you
need edits to survive unloading the last replica.

The server declares a document like any other live export:

```js
// src/live/board.js
import { live } from 'svelte-realtime';

export const board = live.map({
  topic: (ctx, boardId) => 'board:' + boardId,
  guard({ user }) {
    const role = roleFor(user);
    return { read: role !== null, write: role === 'editor' || role === 'owner' };
  },
  persist: {
    load: (topic) => db.loadSnapshot(topic),          // bytes or null for a new doc
    store: (topic, bytes) => db.saveSnapshot(topic, bytes)
  }
});
```

And the component mutates the store directly - no transaction objects, no flush, no await:

```svelte
<script>
  import { board } from '$live/board';

  let { boardId, selected } = $props();
  const cards = $derived(board.map(boardId));
  $effect(() => {
    const current = cards;
    return () => current.destroy();   // on unmount and when boardId changes
  });

  function rename(id, title) {
    cards.set(id, { ...cards.get(id), title });   // applies locally now, merges everywhere
  }
</script>

<input value={cards.get(selected)?.title ?? ''} disabled={cards.readOnly}
       oninput={(e) => rename(selected, e.target.value)} />

{#each [...cards.entries()] as [id, card] (id)}
  <Card {...card} />
{/each}
```

The three declarations differ only in what the component-side factory returns. The generated `$live` factory uses `svelte-realtime/doc` to acquire each view.

In components, call the factory to mount a view and import `DocView` from that subpath for a shared `instanceof` check. `live.map` gives the keyed container directly (`get` / `set` / `delete` / `entries` / `keys` / `size`); `live.array` gives the ordered container (`at` / `push` / `insert` / `delete` / `length` - positions are stable under concurrent insert/delete because every element carries its own identity); `live.doc` gives the root handle for documents that mix shapes:

```js
const doc = board.doc(boardId);
const layers = doc.array('layers');   // ordered
const meta   = doc.map('meta');       // keyed
const title  = doc.text('title');     // collaborative text (concurrent character edits)
doc.transact(() => { meta.set('a', 1); meta.set('b', 2); });  // one atomic wire update
```

All named containers share the topic's single update stream. Reads are rune-backed and granular - a write to one map key re-renders only readers of that key - and multiple components mounting the same document share one replica through a reference-counted cache, so `destroy()` is safe to call per component.

## Local edits and reconnects

- **Local-first by construction.** Reads never await the network (the page renders offline); a write returns synchronously and the template re-renders against the just-written value in the same tick. Accepted updates merge everywhere. A size refusal discards optimistic changes the server has yet to accept and reloads the document on the current connection.
- **Reconnect and offline are one mechanism.** On every connection open the store runs one idempotent exchange: it tells the server what it has (a compact state vector), receives exactly the missing changes, and uploads exactly what the server lacks. The local replica IS the offline queue - the exchange uploads pending changes within the negotiated limits, and overlapping updates merge idempotently. Any lost frame in between (backpressure, anything) is detected as a dependency gap and self-heals through the same exchange.

## Document permissions

Return `{ read, write, comment }` from `guard` for each connection and document. A boolean sets all three rights. Missing rights default to false, so `{ read: true }` creates a viewer. The `comment` flag is carried separately and grants no editing capability. Without a guard anyone connected can read and write. Production warns once.

The server checks current permissions at sync and before every inbound write. Keep guards cheap, side-effect free and up to date. A pending write repeats its check after a sync refusal. A superseded mount, declaration or permission invalidates pending checks.

The client refreshes displayed access on sync. Disable inputs when `readOnly` is set. Mutators on a read-only mount throw.

## Mount limits

Each connection can hold 128 distinct mounts per document and 1,024 across documents. Pending distinct IDs count until sync settles. Repeated IDs share a reservation and resync uses the existing slot.

Excess syncs fail with `RATE_LIMITED`. Close unused stores to free slots. Other mounts of the same document stay active. Closing the connection releases them all.

## Persistence and sync

- **Persistence is two hooks on a framework schedule.** `load` runs once per cold document (simultaneous joiners coalesce onto one call); `store` receives the compacted full state - debounced 2s after the last edit, forced at least every 10s under sustained editing, compacted every 200 updates, and flushed once when the last subscriber leaves, so an edit-then-disconnect is never lost. Knobs: `debounceWait`, `debounceMaxWait`, `snapshotEvery`, `persistOnEmpty`, `onError`. Omit `persist` entirely for an in-memory document.

  Snapshot size or format refusals have typed codes on budget-aware authorities. For unexpected loading or adapter-plugin failures, inspect the server RPC `onError` cause and correlate the request ID with the operational event.
- **Status is on the store**: `synced` (this connection completed its exchange), `degraded` (the exchange is failing and retrying - also folded into the shared `health` store), `access`, `readOnly`. Documents survive dev-server hot reloads with their unsaved edits intact. An edited guard, validator, store or persistence hook applies at once. `maxUpdateBytes`, `maxDocumentBytes`, `gc` and the persistence schedule keep their values until the dev server restarts, and the console names the document when its limits changed.
- **The wire is negotiated.** Document frames ride the binary wire per connection (`crdt.protocol:1`) and degrade transparently to JSON envelopes; updates ride a reliable no-reply send (never the volatile drop tier - a dropped edit would desync the document, a buffered one merely arrives late).

Values are plain JSON values with replace-on-write semantics (`m.set(k, { ...m.get(k), title })`); nested collaborative structures are sibling named containers on the same document, not nested values. Presence (who is here, where their cursor is) stays a sibling concern - pair a document with `live.multiplayer()` / the cursor plugin; ephemeral state never belongs in the document.

## Document limits and validation

The default client update limit is 256 KiB and the default retained document limit is 1 MiB. Set `maxUpdateBytes` and `maxDocumentBytes` in bytes. An omitted update limit is capped at the document limit. The retained limit includes pending edits. The negotiated WebSocket frame limit also applies, including the cost of representing bytes as numbers on JSON connections. Configuration overrides and validation require an adapter with `features.documentBudget`, such as `0.6.0-next.99`.

Use `guard` for access and `validate` to decide whether to accept the resulting content. The same options work on `live.doc`, `live.map` and `live.array`. This single-worker example accepts a small list of display labels.

```js
import { live } from 'svelte-realtime/server';

export const labels = live.map({
  topic: 'labels',
  guard: ctx => Boolean(ctx.user?.id),
  maxUpdateBytes: 4096,
  maxDocumentBytes: 65536,
  validate(ctx, candidate) {
    const labels = candidate.getMap('root');
    return labels.size <= 100 && [...labels.values()].every(
      value => typeof value === 'string' && value.length <= 60
    );
  }
});
```

## Validate an edit

Validation runs synchronously on an isolated Yjs document. Returning `false` refuses the edit with `VALIDATION`. Return `true` or no value to accept. Throw a `LiveError` for an application refusal.

Unexpected exceptions stay on the server and the writer receives `INTERNAL`. The third argument gives the tenant-qualified topic and source. An ordinary `persist.load` snapshot is validated with a null context and source `load`. A submitted edit uses the writer context and source `client`. Keep the callback pure and do not retain the candidate. Waiting edits from a mount are merged into one candidate update per turn so rapid bursts commit together without dropping frames. Transient `OVERLOADED`, `UNAVAILABLE` or missing-earlier-edits replies trigger a state-vector resync that preserves local edits, while content and size refusals (`VALIDATION`, `UPDATE_TOO_LARGE`, `DOCUMENT_TOO_LARGE`, `MALFORMED_UPDATE`) discard optimistic changes, reload the accepted version and expose `lastRefusal`.

Validation and incremental store admission reuse an isolated per-document checking replica and commit only the incremental update. On Windows x64, Node 24.13.1 with the next.99 adapter, six alternating rounds of `node bench/doc-admission.mjs --shared` measured median single-key edit latency of 6.73 us (local) / 19.68 us (local + `validate`) on a 4 KiB map, 7.11 us / 21.25 us on a 1 MiB map, and 19.00 us (`admissionStore`) / 22.65 us (`admissionStore` + `validate`) on a 1 MiB map before network or database latency (sending ~25 bytes per edit to the store). Benchmark your actual `validate` callback at your write rate.

When `platform.crdt` is present, `validate` also needs [atomic storage](crdt-cluster.md#atomic-document-admission) on every worker. Without it the first sync fails with `UNAVAILABLE`, the server reports `deployment.capability.missing` with the declaration's name and `onError` receives the error.

`maxDocumentBytes` works on a cluster with `persist` alone. Each worker then counts its own replica. Two edits accepted at the same moment on different workers can fit separately and exceed the limit together. Each worker refuses the other's edit and the replicas differ from then on. The receiving worker reports this as `doc.cluster.peer-refused` and counts it in `svelte_realtime_doc_peer_refusals_total`. Use atomic storage when all workers have to agree on one limit.

## Running across a cluster

Each socket can hold up to 128 mounts per document and 1,024 across documents. Up to 1,024 sync requests can wait for admission on a socket. The server rejects excess requests with `RATE_LIMITED`. Destroy a channel when the view closes, even during the first sync, to release the mount.

Document channels reconcile in the background every 30 seconds so a dropped final update can converge without another edit or reconnect. Configure all generated `live.doc()`, `live.map()`, and `live.array()` channels in `vite.config.js` with `realtime({ crdt: { reconcileIntervalMs: 10000 } })`. Use `0` to disable background reconciliation; invalid values retain the adapter default. Finite intervals are capped at `2147483647` ms before reaching the adapter. Text views acquired from a document use that document's channel and cadence.

On a single process, documents are correct out of the box. Behind a load balancer, two people editing one document land on different instances - so clustered deployments must wire the CRDT coordinator from the extensions package, or the instances will not converge and each will overwrite the others' persisted snapshot:

```js
// hooks.server.js (or wherever you wire the Redis bus)
import { createCrdtCluster } from 'svelte-adapter-uws-extensions/redis/crdt';

platform.crdt = createCrdtCluster(redisClient);   // alongside platform.redis / platform.presence
```

See [cluster document sync](crdt-cluster.md) for the coordinator contract
and how to opt into typed state vectors and replies with `binaryBytes: true`.

## Persistence and ownership

For documents using ordinary persistence, the document layer detects `platform.crdt` and routes through it automatically: every instance keeps its own replica and serves its own subscribers (no extra hop), edits relay to peers within their retained limits, and a cold-joining instance pulls the latest from a live peer. One instance at a time writes a topic's snapshot (a per-topic lease), and it writes its replica's full state at write time, so instances never store divergent snapshots side by side.

When the lease moves to another instance, the new writer first merges the stored snapshot into its replica and passes what that adds to its subscribers and peers, so an edit that only the previous writer held (its relay was lost) survives the handover.

That merge needs a coordinator that reports fresh leases (`acquirePersistDetailed`); with one that only offers `acquirePersist`, the new writer replaces the stored snapshot with the state its peers agreed on, and such an edit is lost. Without it the document family still works - it just runs single-instance, which is correct on one process and divergent across a cluster.

The stores use rune classes and require Svelte 5.
