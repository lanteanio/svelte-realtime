# Shared documents

`live.doc()` / `live.map()` / `live.array()` merge edits for collaborative state such as boards, forms, and text. Local edits apply immediately to a replica, and concurrent accepted edits converge.

The helpers share a namespace per tenant and one for the untenanted scope. Use one declaration for each document and disjoint topic ranges across workers and deployments. Duplicate literals, identical resolver source, and detectable worker-local overlaps are refused.

Set `maxUpdateBytes` (positive safe integer, defaults to the smaller of 256 KiB and the document limit) and `maxDocumentBytes` (safe integer of at least two bytes, defaults to 1 MiB) to set per-declaration limits. The document limit also covers pending state and snapshots loaded from persistence or other workers.

During sync the server tells the client the update limit and the adapter's configured WebSocket payload limit. If the reply omits them, the client uses 256 KiB for the update and 1 MiB for the encoded frame. Edits that exceed a limit together [go up in parts](#large-uploads).

`svelte-adapter-uws` releases after `0.6.0-next.99` refuse to open a stored document that takes Yjs too long to build (`UPDATE_TOO_COMPLEX`), because the whole worker would stand still meanwhile. This can happen to a guestbook or a feed where thousands of people inserted at the same place without seeing each other. Double `maxSamePositionInserts` (default 256) of that declaration until the document opens. Each doubling allows one document to block the worker for twice as long, by default for one to two seconds. The limit then also gives each edit that many more comparisons.

These releases also add three limits with fixed values that `live.doc`, `live.map` and `live.array` cannot change:

- A document holds at most 1,024 distinct root types (`ROOT_TYPES_LIMIT_EXCEEDED`). Store rows in one shared root map keyed by id, for example `doc.map('cards').set(id, card)`, instead of creating a root container per row.
- An edit that would fill the last 512 bytes of `maxDocumentBytes` is refused (`DOCUMENT_TOO_LARGE`), below a limit of 128 KiB the last 1/256 of it. That room is left for edits another worker accepted at the same moment. An edit that makes the document smaller always fits.
- One update may make Yjs copy at most 268,435,456 array values (`UPDATE_TOO_COMPLEX`). Yjs copies the rest of a long run of plain values at every place where an update changes it, so deleting every other one of 30,000 numbers in one transaction is refused. Values next to each other count as one place, so a large paste or import does not. Split such a change into several transactions while connected, or keep the records in a map.

Edits made offline or before the first sync can upload [in parts](#large-uploads). Each part fits `maxUpdateBytes`. The resulting document, including pending state, must fit `maxDocumentBytes`. The client groups whole transactions when it can. A larger transaction can span several parts. If validation rejects a part, earlier parts stay and the client discards the rejected part and those after it. The view's `lastRefusal` exposes client-side size refusals and the authority's `UPDATE_TOO_LARGE`, `DOCUMENT_TOO_LARGE`, `ROOT_TYPES_LIMIT_EXCEEDED`, `UPDATE_TOO_COMPLEX`, and `MALFORMED_UPDATE` refusals. The affected replica reloads accepted state.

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
doc.transact(() => { meta.set('a', 1); meta.set('b', 2); });  // one atomic wire update up to maxUpdateBytes
```

Named containers share one update stream per topic. Rune-backed reads track individual map keys, so a change re-renders only components reading that key.

Components that mount the same document share a cached replica. The cache counts references, so each component can safely call `destroy()` when it unmounts.

## Text fields

A text field on `doc.text` has to do more than write its value: send only what changed, and put the caret back when somebody else types. For `notes`, a `live.doc` with one document per note:

```svelte
<script>
  import { notes } from '$live/notes';

  let { noteId } = $props();
  const doc = $derived(notes.doc(noteId));
  const text = $derived(doc.text('body'));
  $effect(() => {
    const current = doc;
    return () => current.destroy();
  });

  let field;
  let known = '';        // the shared text when the field last matched it
  let missed = [];       // changes of others while an input method composes
  let latest = '';       // the shared text after those changes
  let composing = false;

  // The part in which two texts differ. An emoji has two halves, and both
  // stay on the same side of the cut.
  function difference(from, to) {
    const shorter = Math.min(from.length, to.length);
    let start = 0;
    while (start < shorter && from[start] === to[start]) start++;
    if (/[\ud800-\udbff]/.test(from[start - 1] ?? '')) start--;
    let same = 0;
    while (same < shorter - start && from.at(-1 - same) === to.at(-1 - same)) same++;
    if (/[\udc00-\udfff]/.test(from[from.length - same] ?? '')) same--;
    return { start, end: from.length - same, content: to.slice(start, to.length - same) };
  }

  // Where a range is after the change of somebody else.
  function follow(range, change) {
    const move = (position, stay) => {
      if (position < change.start || (stay && position === change.start)) return position;
      if (position < change.end) return change.start + change.content.length;
      return position + change.content.length - (change.end - change.start);
    };
    return { start: move(range.start, range.start === range.end), end: move(range.end, true) };
  }

  // The user typed: send only what changed.
  function edited() {
    if (composing) return;
    // A cancelled composition has no edit to locate the caret.
    if (field.value === known && missed.length) {
      const range = { start: field.selectionStart, end: field.selectionEnd };
      const { start, end } = missed.reduce(follow, range);
      field.value = known = latest;
      field.setSelectionRange(start, end);
      missed = [];
      return;
    }
    const { content, ...own } = difference(known, field.value);
    const { start, end } = missed.reduce(follow, own);
    if (end > start || content) {
      doc.transact(() => {
        if (end > start) text.delete(start, end - start);
        if (content) text.insert(start, content);
      });
    }
    if (missed.length) {
      field.value = text.value;
      field.setSelectionRange(start + content.length, start + content.length);
    }
    missed = [];
    known = latest = text.value;
  }

  // The text changed: show it and keep the caret and the selection.
  function show(value) {
    if (composing) {
      missed.push(difference(latest, value));
      latest = value;
      return;
    }
    if (field.value !== value) {
      const change = difference(field.value, value);
      const { start, end } = follow({ start: field.selectionStart, end: field.selectionEnd }, change);
      field.value = value;
      if (document.activeElement === field) field.setSelectionRange(start, end);
    }
    missed = [];
    known = latest = value;
  }
  $effect(() => show(text.value));
</script>

<textarea
  bind:this={field}
  disabled={!doc.access?.write}
  oninput={edited}
  oncompositionstart={() => (composing = true)}
  oncompositionend={() => { composing = false; edited(); }}
></textarea>
```

`doc.access` is `null` until the server has answered, and stays `null` when the guard refuses the page. The field is disabled that long, so nobody types text that is never saved. `doc.readOnly` is still `false` then.

The browser's own undo knows nothing of the edits of others. After one of them it may restore older text or do nothing.

**Offsets count UTF-16 units**, as `selectionStart` and `String.length` do. Most emoji have two or more. `insert` and `delete` accept an offset inside an emoji without an error, and then everybody reads a replacement character (U+FFFD) in its place. `delete(1, 2)` on two emoji destroys both. Take offsets from the field or keep both halves together as the example does.

## Local edits and reconnects

- **Read and write offline.** The page reads from its local replica without waiting for the network. A write returns synchronously and the template updates in the same tick. Accepted edits merge across replicas. A size refusal discards unaccepted changes and reloads the document on the current connection.
- **Sync on connect.** The replica doubles as the offline queue. Whenever a connection opens, the client sends a compact state vector. It downloads missing changes and uploads edits the server lacks.

  Repeating the exchange is safe. Overlapping changes merge once. If a frame goes missing, for example under backpressure, a dependency gap triggers the same exchange.
- **An edit the server changed comes back.** The server can accept an edit in another form than the page sent, for example together with an earlier one that was waiting for it. The page then gets the accepted form as everybody else does. An edit that is accepted as it is goes to the others only.

### Large uploads

After an outage, or when a user pastes faster than the server decides, the server can lack more than one update may hold. The client then uploads in parts of at most `maxUpdateBytes` each. The `maxDocumentBytes` limit applies to the resulting document, including pending state. The sum of the part sizes can be larger. It sends one part, asks what the server has and goes on from there, so a part that got lost is sent again and the order stays. If something in front of the document, such as your own limiter, keeps refusing a part, the client sends it again after 1, 2, 4 and up to 30 seconds, and at once after a reconnect. It does not give up. What the user types meanwhile goes along.

- A part is made of whole transactions. `validate`, the store and other people only see the document as the user had it at some time. The exception is a server that has lost a document that is not stored. It gets it back in parts that follow no transaction, and if `validate` refuses one of them, that part and the rest are gone from the page too.
- If a part is refused, the parts before it stay. The client discards that part and everything after it, and `lastRefusal` says why.
- Until all parts are up, the view is `degraded`, or not yet `synced` after a reconnect. Closing or reloading the page in that time loses the rest. When only the component unmounts, the client sends the rest at once, and the server decides on it as if the view were still there. That does not help before the first answer after a reconnect, and with `validate` or `admissionStore` only for up to 2 MiB.

One transaction above `maxUpdateBytes`, such as a large paste, goes up in several updates as well. It is not atomic then: others see it arrive in steps, and `validate` checks each step. What the transaction deletes goes last. While a large text is replaced, others see the new text grow beside the old one, and if a step is refused, the old one is still there, next to what came before that step. In rich text that others edit at the same time, a few characters next to a cut can keep a format too many. Raise `maxUpdateBytes` if large transactions have to stay whole.

So `maxUpdateBytes` does not keep a paste small. Check its length in the page before the edit, and use `maxDocumentBytes` or `validate` for what the server must not accept.

The client discards such a transaction with `UPDATE_TOO_LARGE` before any of it is sent if the document has no room for it beside what it replaces, or if a single value in it, such as one large map value, exceeds the limit. Edits before it are kept.

With `svelte-adapter-uws` up to 0.6.0-next.99 the client uploads everything as one update and discards all of it above the limit.

## Document permissions

Return `{ read, write, comment }` from `guard` for each connection and document. A boolean sets all three rights. Missing rights default to false, so `{ read: true }` creates a viewer. The `comment` flag is carried separately and grants no editing capability. Without a guard anyone connected can read and write. Production warns once.

A refused page gets `UNAUTHENTICATED` without a signed-in user and `FORBIDDEN` with one. This also applies when the guard throws a plain `Error`; throw a `LiveError` to choose code and message. If the check of a write throws a plain `Error`, for example because a database is down, the edit stays on the page and is sent again.

The server checks current permissions at sync and before every inbound write. Keep guards cheap, side-effect free and up to date. A pending write repeats its check after a sync refusal. A superseded mount, declaration or permission invalidates pending checks. Closing a view does not: the guard still decides on what the view sent before, and a view that the same page opens right after waits for that. By default this holds for [64 edits at once](rpc-admission.md): if more of them wait for the guard when the view closes, the rest is lost, and the page does not report it. Nor does closing the tab: the guard still decides on the edits it has been asked about, by default up to 32 at a time. Edits that still wait for one of these places when the tab closes are lost. If the guard throws or `admissionStore` fails after the view or the tab has closed, that edit is lost too. After `live.revoke` or another close with 1008, 4401 or 4403 an edit that still waits for its guard is not written. One that the guard allowed before is. While its view is open, an edit that is not taken is never dropped in silence: the page sets `lastRefusal`, or it is `degraded`, syncs and sends the edit again. A guard that does not answer holds up a sync and the edits behind it for 10 seconds. After that the client sends the edit again, and the guard is asked again.

The client refreshes displayed access on sync. Disable inputs when `readOnly` is set. Mutators on a read-only mount throw.

## Mount limits

Each connection can hold 128 distinct mounts per document and 1,024 across documents. Pending distinct IDs count until sync settles. Repeated IDs share a reservation and resync uses the existing slot.

Up to 1,024 sync requests can wait for admission on each socket. Excess requests fail with `RATE_LIMITED`. Close unused stores to free slots. Other mounts of the same document stay active. Closing the connection releases them all.

## Persistence and sync

- **Persistence is two hooks on a framework schedule.** Simultaneous joiners share one cold `load`. A [cluster writer](#persistence-and-ownership) also loads the snapshot to merge it. The server calls `store` with the full state 2s after the last edit, at least every 10s under sustained editing, every 200 updates, when the last subscriber leaves and in the [`shutdown` hook](graceful-shutdown.md) before your `onShutdown` handlers. Configure `debounceWait`, `debounceMaxWait`, `snapshotEvery`, `persistOnEmpty` and `onError`. Omit `persist` for an in-memory document.

  Snapshot size or format refusals have typed codes on budget-aware authorities. For unexpected loading or adapter-plugin failures, inspect the server RPC `onError` cause and correlate the request ID with the operational event.
- **Status is on the store**: `synced` (this connection completed its exchange), `degraded` (the exchange is failing and retrying, or the server said that it lacks an edit, until it has confirmed that it has all - also folded into the shared `health` store), `access`, `readOnly`. Documents survive dev-server hot reloads with their unsaved edits intact. An edited guard, validator, store or persistence hook applies at once. The three limits, `gc` and the persistence schedule keep their values until the dev server restarts, and the console names the document when its limits changed.
- **Transport.** Each connection negotiates binary document frames (`crdt.protocol:1`) with a fallback to JSON envelopes. Updates use a reliable send without a reply. Buffering may delay an edit, but dropping one on a volatile channel would leave replicas out of sync.
- **Large documents open in parts.** The browser client drops messages above 1 MiB, so a sync answer above 512 KiB is split. The server keeps one copy per mount until the last part, the end of the mount or 30 seconds without a request for a further part. One more sync then brings what others changed in the meantime. A connection can hold 16 MiB of copies and all connections of a server 256 MiB together. When those are taken, whoever holds more copies than the newcomer would then have gives one up, the largest holder first, and its client starts that sync again. It keeps the copies that are furthest along. A signed-in user counts across connections, a guest per connection. Nobody loses their only copy, and a crowd that opens several documents each gets them one after another. If that does not make enough room, or a connection is at its own limit, further syncs get `OVERLOADED` and are repeated. One answer can carry up to 8 MiB. A document that cannot be sent is refused with `DOCUMENT_TOO_LARGE` or `ROOT_TYPES_LIMIT_EXCEEDED` and `{ limit, actual }`: the view sets `lastRefusal`, is `degraded`, and asks again only after `resync()` or a reconnect. The same goes for a stored document that the server refuses to open, also with `UPDATE_TOO_COMPLEX`, `MALFORMED_UPDATE` or, from `validate`, `VALIDATION`. Show `lastRefusal.message` while `synced` is false. The server log names the declaration and what to change, once for each document.
- **Many guests can still fill the 256 MiB.** For example, when 260 guest connections each request one copy of about 1 MiB, another user opening a document above 512 KiB can get `OVERLOADED`. No guest has a second copy to give up. To limit connections from one address, set `websocket.upgradeAdmission.maxConnectionsPerIp` in `svelte-adapter-uws`. The limit applies per worker and is off by default. People behind the same router share it.
- **Documents by many authors open quickly.** Yjs can take seconds to build such a document from one update, for example a guestbook where everybody puts an entry in front of the others, and the page stands still meanwhile. With `svelte-adapter-uws` releases after `0.6.0-next.99` the server tells the page when it should build the document in pieces instead. In our measurement a guestbook of 12,000 entries stopped the page for 0.2 s instead of 2 s. With `validate` the server builds a copy for the check and does that in pieces as well. There is nothing to configure, and other documents open as before.
- **Deleting a long list.** With `svelte-adapter-uws` releases after `0.6.0-next.99`, the server and open pages merge the deleted items in one pass, even when you delete the container that held the list. The copy passed to `validate` does the same. Observers can read `doc.gc` during format cleanup without losing access to the deleted text.

A write replaces the entire plain JSON value. To change only the title, use `m.set(k, { ...m.get(k), title })`. Give nested collaborative structures their own named containers on the same document.

Keep temporary information such as presence and cursor positions out of the document. Pair it with `live.multiplayer()` or the cursor plugin.

## Document limits and validation

| Option | Default | Counts |
| --- | ---: | --- |
| `maxUpdateBytes` | 256 KiB | One update. A larger edit goes up in several, so this does not keep a paste small. When omitted, the default is capped at the document limit. |
| `maxDocumentBytes` | 1 MiB | The retained document, including pending edits. |
| `maxSamePositionInserts` | 256 | Inserts at one place that a new one is compared with. Raise it when a stored document is refused with `UPDATE_TOO_COMPLEX`. |

Set the first two in bytes. The negotiated WebSocket frame limit also applies. On JSON connections, allow for the extra space to encode bytes as numbers.

To override limits or validate edits, choose an adapter with `features.documentBudget`, such as `0.6.0-next.99`.

Use `guard` for access and `validate` to decide whether to accept the resulting content. The same options work on `live.doc`, `live.map` and `live.array`. This single-worker example accepts a small list of display labels.

```js
import { live } from 'svelte-realtime/server';

export const labels = live.map({
  topic: 'labels',
  guard: live.access.owner(),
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

### Large documents and other visitors

Opening or syncing a large document, or editing one that tens of thousands of people have written to, takes the server some milliseconds, and nobody else on that worker is served meanwhile. The server therefore does such work in turns:

- After 20 ms of document work it serves everybody else first and then goes on.
- A connection whose documents have kept the server busy for 200 ms shares a quarter of the time with others like it, or gets nearly all of it while the server has nothing else to do. Its edits arrive in order and none is lost, but other people can see them later, and edits that wait are applied as one update. It gets the 200 ms back at 1 % of the time.
- Up to 2 MiB of edits wait for one connection and 64 MiB for a worker. Further ones are answered with `OVERLOADED`, stay in the editor and arrive with its next sync.
- `guard` is asked again after a sync has waited.

During longer pauses, the server checks for spare time. Node reports how busy the event loop was. On Bun, where those counters stay at zero, the server checks how much CPU time the worker thread used during the pause.

There is nothing to configure, and small edits never wait on a server with room. One piece of work is not interrupted: loading a document of 1 MiB from storage took about 0.15 s in our measurement. A lower `maxDocumentBytes` keeps that short.

`svelte-adapter-uws` releases after `0.6.0-next.99` also close a connection with `4429` when it [keeps everybody else waiting](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/errors.md#adapter-err-loop-held) with more than 8 MiB of messages. That is for floods of messages, and turns are for few messages with much work. A large paste reaches neither limit: the client sends it in parts and waits for an answer to each.

With `validate` or `admissionStore`, edits have [a queue of their own](#validate-an-edit) that lets others through as well, and only opening and syncing follow the rules above.

## Validate an edit

Validation runs synchronously on an isolated Yjs document. Returning `false` refuses the edit with `VALIDATION`. Return `true` or no value to accept. Throw a `LiveError` for an application refusal.

Keep the callback pure and do not retain the candidate. Its third argument identifies the tenant-qualified topic and the source. A `persist.load` snapshot uses a null context and source `load`. If it is refused there, the document stays closed and `lastRefusal` has the code `VALIDATION`, with the message and `params` of your `LiveError`. Only `UNAVAILABLE` and `OVERLOADED` keep their code, and the page asks again after a second. `onError` gets the error you threw. An edit uses the writer's context and source `client`.

The server combines a mount's waiting edits into one candidate per turn. Rapid bursts can commit together without dropping frames. After 20 ms the other writers of the document get their turn, so a long burst can take several commits.

An edit that builds on one the server never received is answered with `UNAVAILABLE`. The client syncs and uploads what is missing, also while the user types on.

After a refused edit the server copies the document again to decide the next one. The refused edits of one connection may cost 100 ms in a row and a tenth of the time after that, over all documents and mounts it has open. Past that, its edits are answered with `UNAVAILABLE`, stay in the editor and arrive with a later sync. That sync sends them together. If one of them is refused then, the client discards the update it is in and everything after it. A writer whose edits are refused again and again in such a heavy document therefore loses more of their own later edits. Other connections go on. At most they wait for one new copy, which takes about a tenth of a second for a document of 14,000 small values.

Edits that wait for their decision take up to 2 MiB for each writer and 4 MiB for each document. Further ones are answered with `OVERLOADED` and arrive with a later sync.

| Result | What the writer sees |
| --- | --- |
| Unexpected exception | The error stays on the server. The writer receives `INTERNAL_ERROR`. |
| Transient admission failures (`OVERLOADED`, `UNAVAILABLE`) or missing earlier edits | A state-vector resync preserves local edits. An application `LiveError` with the same code still refuses the edit. |
| `VALIDATION`, `UPDATE_TOO_LARGE`, `DOCUMENT_TOO_LARGE`, `ROOT_TYPES_LIMIT_EXCEEDED`, `UPDATE_TOO_COMPLEX` or `MALFORMED_UPDATE` | The client discards optimistic changes, reloads the accepted version and exposes `lastRefusal`. |

The adapter also answers `UPDATE_TOO_COMPLEX` when an update arrives before its predecessor and the document has no room left for updates that wait. The client then keeps its changes, syncs and sends them again in order. If the same happens after two syncs in a row, the refusal stands and the row above applies.

Validation and incremental store admission reuse a separate checking replica per document. Only the incremental update commits. For a single-key edit the store received about 25 bytes in this benchmark.

| Map size and write path | Median edit time | With `validate` |
| --- | ---: | ---: |
| 4 KiB, local | 6.73 us | 19.68 us |
| 1 MiB, local | 7.11 us | 21.25 us |
| 1 MiB, `admissionStore` | 19.00 us | 22.65 us |

These are six alternating rounds of `node bench/doc-admission.mjs --shared` in a checkout on Windows x64, Node 24.13.1 and the next.99 adapter. They exclude network and database latency. Measure your own `validate` callback at your expected write rate.

When `platform.crdt` is present, `validate` also needs [atomic storage](crdt-cluster.md#atomic-document-admission) on every worker. Without it the first sync fails with `UNAVAILABLE`, the server reports `deployment.capability.missing` with the declaration's name and `onError` receives the error.

`maxDocumentBytes` and the adapter's root-type limit work on a cluster with `persist` alone. Each worker then counts its own replica. Two edits accepted at the same moment on different workers can fit separately and exceed a size or root-type limit together. Each worker refuses the other's edit and the replicas differ from then on. The receiving worker reports this as `doc.cluster.peer-refused` and counts it in `svelte_realtime_doc_peer_refusals_total`. Use atomic storage when all workers have to agree on one limit.

## Running across a cluster

The [mount limits](#mount-limits) also apply during the first sync. Destroy the channel as soon as the view closes to free its slot.

Every 30 seconds, document channels reconcile in the background. This catches a missing final update even if nobody edits again or reconnects. A text view shares its document's channel and interval.

Set `realtime({ crdt: { reconcileIntervalMs: 10000 } })` in `vite.config.js` to check every 10 seconds across generated `live.doc()`, `live.map()` and `live.array()` channels.

- Use `0` to disable background checks.
- Invalid values keep the adapter default.
- Finite intervals are capped at `2147483647` ms before reaching the adapter.

One worker needs no extra coordination. Several servers, and several worker threads of one server (`CLUSTER_WORKERS` above 1), each keep a copy of the document, and two people can edit it on different ones. Connect the CRDT coordinator from the extensions package so the copies converge.

- **Several workers without it:** no document opens. The first sync answers `UNAVAILABLE`, and each worker reports [`REALTIME-ERR-DEPLOYMENT-CAPABILITY`](errors.md#realtime-err-deployment-capability) once with the reason `crdt-workers`. Each worker would otherwise save its own copy over what the others wrote.
- **Several servers without it** are not recognized. They can overwrite each other's persisted snapshots.

```js
// hooks.server.js (or wherever you wire the Redis bus)
import { createCrdtCluster } from 'svelte-adapter-uws-extensions/redis/crdt';

platform.crdt = createCrdtCluster(redisClient);   // alongside platform.redis / platform.presence
```

See [cluster document sync](crdt-cluster.md) for the coordinator contract
and how to opt into typed state vectors and replies with `binaryBytes: true`.

## Persistence and ownership

Each worker serves its own replica and relays edits to peers. With `persist` and a coordinator that offers `persistWithLease`, the worker takes a lease for each write. It merges the stored snapshot into its replica and sends recovered edits to local subscribers and peers. It then writes the current full state. The Redis coordinator renews the lease during storage, releases it when the write settles and syncs with the other workers first if one of them wrote in between. Budget for a snapshot read per write.

`load` and `store` have 60 seconds together. After that their signal aborts, another worker can take the lease, and the failure is reported and retried like any other.

If another worker holds the lease, the replica stays in memory even after the last subscriber leaves. It can still answer sync requests and retries quietly after `max(1000, debounceMaxWait)` ms. With `svelte-adapter-uws` releases after `0.6.0-next.99` it asks again every second once nobody has the document open, so the last edit of somebody who left is stored about a second after the lease is free. A lost lease or failed storage call also keeps the replica for retry and reports the failure through `onError`. A server that [stops gracefully](graceful-shutdown.md) saves these documents first. A crash can still lose edits that only it had.

With the same adapter releases, documents that cannot be stored do not fill the memory. Those that nobody has had open for a minute take at most a 128th of the heap limit, counted encoded and over all declarations of a worker: 32 MiB of 4 GB. If twice the largest one is more, that is the limit. Past it the adapter drops the largest documents with their unsaved edits and reports each through `onError` and the [`doc.persist.failed`](errors.md#diagnostic-doc.persist.failed) event. Raise the heap limit (`node --max-old-space-size`) to keep more.

### Protecting a snapshot from late writes

`persist.store(topic, bytes, { fence, signal })` receives the same `AbortSignal` as the merge `load(topic, { signal })`. It aborts on detected lease loss, erasure, teardown or after the 60 seconds. Cancel pending I/O when possible. A write already sent to storage can still complete after a new worker takes over.

To prevent that overwrite, merge updates atomically in storage or enforce both checks below in the same transaction that writes the snapshot.

1. Store the numeric fence in a 64-bit integer column and require `stored_fence < incoming_fence`. Fences can skip values.
2. Require the exact revision read by the merge load, then advance it. If that read found no row, insert only if still absent. This check also protects against a stalled writer with a larger fence after Redis loses its counter and the clock moves backwards.

In PostgreSQL, with `fence bigint` and `revision bigint` next to the snapshot, a `WeakMap` keyed by `signal` carries the revision between the hooks. The example needs a coordinator with `persistWithLease`. Without one the third argument is missing.

```js
const revisions = new WeakMap();

const persist = {
  async load(topic, { signal }) {
    const { rows: [saved] } = await pool.query(
      'SELECT state, revision FROM documents WHERE topic = $1', [topic]);
    revisions.set(signal, saved?.revision);
    return saved?.state;
  },
  async store(topic, bytes, { fence, signal }) {
    const revision = revisions.get(signal);
    const { rowCount } = revision === undefined
      ? await pool.query(`INSERT INTO documents (topic, state, fence, revision)
          VALUES ($1, $2, $3, 1) ON CONFLICT DO NOTHING`, [topic, bytes, fence])
      : await pool.query(`UPDATE documents SET state = $2, fence = $3, revision = revision + 1
          WHERE topic = $1 AND fence < $3 AND revision = $4`, [topic, bytes, fence, revision]);
    if (rowCount === 0) throw new Error('Another worker saved this document');
  }
};
```

Throw on a conflict or an uncertain result so the next attempt reloads and merges. Return `false` only when the edits are safe elsewhere and an idle replica may unload. For [erasure](right-to-erasure.md), drop the replica on every worker and drain outstanding writes before deleting durable data.

Two-argument stores still run but receive no protection from late writes unless they merge atomically. A single worker without a coordinator and older coordinators call `store(topic, bytes)` without the third argument. `acquirePersistDetailed` still merges the snapshot on a fresh lease. With only `acquirePersist`, an edit missing from the relay can be overwritten. Upgrade all writers before relying on fences.

The stores use rune classes and require Svelte 5.
