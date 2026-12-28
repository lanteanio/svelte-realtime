# Delta sync and replay

## Live replay order

Two replicas can deliver adjacent events in reverse order. With a checked replay cursor, the client briefly holds later events until the missing event arrives. It then applies them in order and ignores duplicates at or below the confirmed cursor.

If the gap persists, clients stagger their requests to resume from the last contiguous sequence. The server falls back to the loader if replay cannot fill the gap.

Application logs can use sparse numbers. A late live entry is still delivered. The client compares the sequence, event and payload to recognize a duplicate, and keeps a row deleted if a higher-numbered deletion already removed it. A jump leaves the next resume without a trusted cursor.

## External change-source gaps

An external change bridge that loses delivery while reconnecting or changing leaders must signal each affected concrete stream topic after delivery is re-established. Use the trusted server helper with the bridge's platform:

<!-- doc-code: ambient names="platform,topic" -->
```js
import { sourceGap } from 'svelte-realtime/server';

sourceGap(platform, topic, {
  source: 'postgres-notify',
  reason: 'reconnect',
  jitterMs: 1000
});
```

Set `source` to the bridge name. Optionally add a diagnostic `reason` and use `jitterMs` to spread out reloads.

The helper publishes `__realtime.gap` on the subscribed data topic with `seq: false`. The default relay forwards it across workers. Resolve patterns to concrete topics and retry the signal if the helper returns `false`.

The adapter checks the full wire frame before projecting the event. Mounted streams validate the notice and recover only if the adapter marked it valid. They discard resume cursors and reload authoritative state.

Notices that arrive before the reload request share that request. A later notice supersedes an in-flight snapshot. Fresh subscriptions ignore cached notices and load current state through the normal snapshot path.

On the server, a valid notice recomputes derived streams. It does not call effects, aggregate reducers or outbound webhooks.

## Delta sync

Enable delta sync for efficient reconnection on streams with large datasets. Instead of refetching all data, the server sends only what changed since the client's last known version.
<!-- doc-code: ambient names="live" -->
```js
export const inventory = live.stream('inventory', (ctx) => db.inventory.all(ctx), {
  merge: 'crud',
  key: 'sku',
  delta: {
    version: (ctx) => db.inventoryLog.head(ctx),
    async diff(sinceVersion, ctx) {
      const { trimmedThrough, entries } = await db.inventoryLog.after(sinceVersion, ctx);
      if (sinceVersion < trimmedThrough) return null; // the log starts later: load everything
      return entries.map(({ sku, row }) => row === null ? { sku, _deleted: true } : row);
    }
  }
});
```

Here every write to the inventory also adds an entry to a log, in the same transaction. `head` returns the highest number in the log, also after pruning. `after` returns the entries above `sinceVersion` in commit order, each with the row after the write or `null` for a deletion, and the highest number that was pruned.

### Choose a version

A version has to change with every write to the rows, deletes included, and must never return to an earlier value. Number the writes in commit order, or a late commit is missed. These do not hold up:

| Version | What goes wrong |
| --- | --- |
| The newest `updated_at` | Deleting a row leaves it as it is or takes it back, so the row stays on the page. |
| A row count | One row added and one deleted look like no change. |
| A hash of the rows | `diff` cannot tell from a hash what changed, so it has to return `null`. |

If the server answers that nothing changed although live events reached the page since that version, the client loads the rows in full to be safe. A stream whose live events do not raise the version, such as progress that is not stored, therefore loads in full on the first reconnect after such an event. A reload by [`staleAfterMs`](stream-options.md) counts as such an event too.

The version is read before the loader runs. A write in between is sent once more on the next reconnect, and `crud` replaces the row.

### Report deleted rows

Return rows from `diff` only with `merge: 'crud'`. With any other merge, return `null` so that the page loads in full: `latest` would show rows twice that also arrived live, `presence` and `cursor` ignore them.

A row that `diff` leaves out stays on the page. Return a deleted row as its key with `_deleted: true`.

An empty array tells the client to keep its rows and take the new version.

### What the server answers

On first connection the client receives the full dataset and a `version`. On reconnect it sends the last known `version`.

| Version check | Server response |
| --- | --- |
| Versions match | A short `{ unchanged: true }` reply. |
| Versions differ | The changes returned by `diff(sinceVersion)`, or a fresh loader snapshot if the diff is unavailable. A [piped stream](pipes.md) always reloads the full list. |

When resuming from a sequence, the server first tries the atomic replay buffer. If the buffer cannot cover the gap, `delta.fromSeq` can read an application log before the server falls back to the loader.

A backend without `read()` can use an independent application version if the client has no replay generation. If that diff is unavailable, the loader supplies a snapshot.

Return original rows from `delta.diff` and put original event payloads in `data` for `delta.fromSeq`. Realtime runs `transform` before `piiRedact`. If either throws, the loader supplies a fresh snapshot. Events in the replay buffer were already projected at publish time.

- For a diff, Realtime transforms each row and redacts the resulting list, just as on the initial load. A deleted row needs the fields its key is projected from. Realtime preserves the `_deleted` marker.
- A log event is projected like a live event, including `deleted` events: arrays item by item, `null` unchanged. Realtime keeps `event` and `seq` outside the projection.

Keep the projected keys and row order intact in a custom diff redactor. Realtime reloads the snapshot if the list length changes, if a deletion no longer matches the projected key at that position, or if copying the list or deleted row would bypass a custom `toJSON` method.

## Sequence-based reconnect with `delta.fromSeq`
<a id="three-tier-reconnect-with-deltafromseq"></a>

Use `delta.fromSeq(sinceSeq, ctx, ...args)` to read from a durable log. All three hooks receive the same context and arguments as the loader. The other two signatures are `delta.version(ctx, ...args)` and `delta.diff(sinceVersion, ctx, ...args)`.

With a topic factory, use the arguments to limit reads to the subscriber's topic. Otherwise every subscriber could see every topic's events. In development, Realtime warns if `diff` or `fromSeq` on such a stream declares at most one parameter.

Return an array to answer the resume, or `null` to request a fresh loader snapshot. A thrown error also falls through to the loader.
<!-- doc-code: ambient names="live" -->
```js
export const auditFeed = live.stream(
  (ctx, orgId) => `audit:${orgId}`,
  async (ctx, orgId) => loadAudit(orgId, { limit: 200 }),
  {
    merge: 'crud', key: 'id',
    access: live.access.org(),
    delta: {
      fromSeq: async (sinceSeq, ctx, orgId) => {
        const rows = await db.auditEvents.where({ orgId }).where('seq', '>', sinceSeq).orderBy('seq').limit(500);
        if (rows.length === 500) return null;      // too many -> fall through to full rehydrate
        return rows.map((row) => ({ event: 'created', data: row, seq: row.seq })); // [] = nothing missed
      }
    }
  }
);
// Publish each new row with its durable sequence: ctx.publish(`audit:${orgId}`, 'created', row, { seq: row.seq });
```

### Number events in commit order

With `replay` and `delta.fromSeq`, give each durable event a positive safe integer. Numbers must increase strictly in commit order per topic but can be sparse. Publish that number with `ctx.publish(topic, 'created', row, { seq: row.seq })`.

Writers can publish concurrently. If a buffer refuses a late number or still holds an older generation of automatic counters, Realtime broadcasts the event with its assigned number and reports the refusal once per streak.

Keep the loader consistent with the durable log.

The buffer needs every number after the cursor through its head. Even a legitimate jump looks like a late writer, so Realtime checks the application log. It uses the same cursor if retention, a restart or an unavailable buffer prevents a read.

- Return every missed event oldest first as `{ event, data, seq }`. An empty array confirms the cursor.
- A replacement loader snapshot clears the cursor unless the server established a caller-numbered head before loading. A counter from another numbering system cannot seed a log read.

Without a buffer, `delta.fromSeq` can read the log directly. With several worker threads the numbers need a [bus](clustering.md#publishing). Without one, pages get the events without their numbers and load the stream again after a reconnect.

If a source of your own hands each event to every worker, pass `{ seq: row.seq, relay: false }` on each local publish. See the [adapter's publish options](https://github.com/lanteanio/svelte-adapter-uws#platformpublishtopic-event-data-options).

With automatic replay numbering, a gap requires a fresh snapshot. A shared `live.flag` can recover directly from its latest buffered value.

## Replay

For an external history store, import `authorizeReplay` from `svelte-realtime/server`. Call `await authorizeReplay(ws, topic, platform, requestId, async (id, send) => { /* read and send history here */ })`. Start the read inside the callback, use its sanitized `id` and deliver each frame with `send(event, data)`. Stop when it returns false.

The active adapter waits for confirmed membership and checks that the same subscription still holds when sending. The helper resolves to `null` on success or a denial reason. You can omit `requestId`. The adapter must expose `authorizeReplay` in its replay plugin.

The subscribe reply confirms the sequence and generation that make up a checked replay cursor. Each live frame with the next sequence advances the cursor.

A frame from another generation, such as an unbuffered worker publish, triggers one resume after a random delay. The client checks the cursor before changing the view.

- If the buffer still holds the original generation, the client keeps its view and cursor.
- If the buffer restarted or was cleared, the loader replaces the view.

A `rehydrate` notice, a truncated replay or a persistent sequence gap also triggers recovery over the open socket. Application logs can number events sparsely, so a jump in their live numbers requests a snapshot on the next resume.

<!-- doc-code: ambient names="live" -->
```js
export const feed = live.stream('feed', async (ctx) => {
  return db.feed.latest(50);
}, { merge: 'latest', max: 50, replay: true });
```

Choose the adapter's in-memory replay plugin or a durable backend with atomic `replay.read(topic, seq, epoch)`. Incremental replay needs the cursor pair and an unbroken run of events in that generation.

The first read of an empty durable topic can create a generation record before any event exists.

The replay end marker sends `{ reqId }` (replay complete) or `{ reqId, truncated: true }` (cache miss). When truncated, the client automatically resets its sequence number and triggers a full refetch.

If a cluster confirms it lost relayed frames, it sends a `gap` marker for the topic. Each mounted stream drops its sequence number and requests a full reload after a random delay within the marker's window.

Further markers received before that request share the same reload.

### Auto-routing: `replay: true` is the only declaration you need

Set `platform.replay = createReplay(redisClient)` in your hooks. The buffer keeps the events of 100 topics unless you [set `maxTopics`](#more-topics-than-the-buffer-holds). A worker that loads the module uses `platform.replay.publish` for eligible topics. `ctx.tenant(id).publish(topic, ...)` writes to the tenant's buffer.

| Declaration | When replay starts |
| --- | --- |
| `live.stream(topic, loader, { replay: true })` with a string | At declaration. |
| A function whose names start with literal text, e.g. `(ctx, id) => 'inbox:' + uuid(id)` or `(ctx) => 'user:' + ctx.user.id` | At declaration, on every worker that loads the module. |
| A helper that builds the whole name from its arguments, e.g. `(ctx, id) => TOPICS.inbox(id)` or `live.topic` | At declaration, for names the helper makes from their own parts. |
| Any other function, e.g. `(ctx) => TOPICS.inbox(ctx.user.id)`, `(ctx) => ctx.user.inbox` or `(ctx, a, b) => a + ':' + b` | When a local subscriber joins the resolved topic. |

A replay stream stores every published name that has its literal texts and as many parts between `:` and `/`, or that its function makes. With `'room:' + check(id)`, `room:5` is stored even if `check` refuses `5`, and `room:5:typing` is not. If your IDs contain `:` or `/` and the function reads `ctx`, declare a family instead. A stream or channel without `replay` keeps a name out of the buffer if its function makes the name and the replay stream's function does not, or if it has more text in it: with `'room-' + id` stored, `'room-' + id + '-typing'` is not. While a `piiRedact` stream exists whose names Realtime [cannot tell](redaction.md#protect-dynamic-topics-across-workers), a name the function refuses is only stored if its row was redacted.

Realtime calls a helper with sample arguments and with the parts of published names, without a subscriber. One new name can take about 130 calls, and Realtime keeps the answers for up to 30,000 names. Keep topic functions synchronous, deterministic and free of side effects. Load what a helper checks against, such as a list of allowed rooms, before the first publish.

With a shared or async buffer or several workers, Realtime reports each stream of the last row once at startup as `replay.factory.unresolved`. A `topicMetadata` family with `replay` turns that off, because the topics may belong to it. Write the start in the topic function itself, or declare a [`topicMetadata` family](#shared-policies-for-high-cardinality-topics).

A stream with a `transform` follows its [projection](stream-options.md) instead: a static topic, a plain template or `transformTopic` is stored from declaration.

Topics a worker recognizes consume no exact-topic capacity.

### More topics than the buffer holds

A replay buffer keeps the events of `maxTopics` topics, 100 by default. Redis and PostgreSQL buffers share that number among all servers. When one more topic gets its first event, the topic that was idle longest loses its events. An app with a topic per board, room or user can reach this limit soon. Set it above the number of topics in use at the same time:

<!-- doc-code: ambient names="redisClient" -->
```js
import { createReplay } from 'svelte-adapter-uws-extensions/redis/replay';

export const replay = createReplay(redisClient, { maxTopics: 5000 });
```

The rows of a dropped topic stay right, it only costs loads:

- With `svelte-adapter-uws` later than `0.6.0-next.99` and extensions later than `0.6.0-next.66`, the topic keeps its number and epoch for 24 hours. An open page takes the next event as usual. A page that was away and missed one runs the loader.
- Older buffers start the topic over. Its next event makes every page that shows it run the loader.

Later versions warn once per process when dropped topics keep getting events. The error references of the [adapter](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/errors.md#adapter-err-replay-dropped-topics-in-use) and the [extensions](https://github.com/lanteanio/svelte-adapter-uws-extensions/blob/dev/docs/replay-topics.md#the-topic-limit) say when.

This `maxTopics` is not the one of `topicMetadata` below, which counts names and not events.

## Size exact-topic registries

Each worker has independent registries for replay and redaction. Configure both with `realtime({ topicMetadata: { maxTopics, maxTopicsPerTenant, maxTopicsPerPrincipal } })`.

| Option | Default | Scope |
| --- | --- | --- |
| `maxTopics` | 10,000 | Worker |
| `maxTopicsPerTenant` | 1,000 | Tenant. With a resolver, unscoped connections share an allowance. Without one this limit does not apply. |
| `maxTopicsPerPrincipal` | 100 | Authenticated principal within a tenant. Anonymous connections share an allowance within their group, even after reconnect. |

Use safe integers with `1 <= maxTopicsPerPrincipal < maxTopicsPerTenant < maxTopics`. Omitted tenant or principal limits default to a tenth of the enclosing limit rounded down, with minimums of two and one respectively.

The first pending admission reserves the name. Other authorized subscriptions share it. A new exact name at the limit gets `OVERLOADED` before joining. Pending names release capacity if all admissions fail.

Unless transferred to an equivalent family, admitted names keep coverage through disconnects and development reloads for the worker lifetime. A limit change affects future reservations only. Retrying cannot free a retained name. Size for all distinct names over that lifetime or use patterns. Set event retention separately in the replay extension.

### Shared policies for high-cardinality topics

A `topicMetadata` family lets publishers recognize a namespace even when a topic factory reads `ctx`. Install the same policy in every publisher's startup hooks, including workers that never load the stream.

This covers events published before the first subscription and while all readers are offline.

```js
import { live, realtime } from 'svelte-realtime/server';

// Share the policy between the hooks and the stream declaration.
const row = ({ id, title }) => ({ id, title });
// The first load passes the whole list, a live event passes one row.
const redact = (data) => Array.isArray(data) ? data.map(row) : row(data);
const policy = { replay: true, piiRedact: redact };

export const hooks = realtime({
  topicMetadata: { families: [{ prefix: 'archive:', ...policy }] }
});

export const entries = live.stream(
  (ctx, room) => 'archive:' + ctx.user.org + ':' + room,
  async (ctx, room) => loadEntries(ctx.user.org, room),
  { ...policy, access: live.access.owner('org') }
);
```

## Reserve a namespace

A family reserves the logical prefix across all tenants and `scope: 'shared'` topics. For example, `archive:` also covers `@s/archive:...` with a separate replay buffer, even on workers without subscribers.

- Use 1 to 128 ASCII letters, digits, underscores or hyphens followed by one colon. A leading double underscore is reserved.
- Enable replay, provide a synchronous redaction function or do both. On a given worker, reuse the same function objects for `piiRedact` and its optional `onError`.

A background publish passes a null context to the error handler. The policy covers only replay and redaction. Keep access checks in the stream and deploy transforms on every publisher.

Keep unrelated topics, static streams, channels and competing selectors outside the namespace. Conflicting stream admissions fail with `VALIDATION`.

Each family uses one declaration per policy. To install the full list on existing workers, wait until admissions settle and matching subscribers leave. Install it before any module reload. An incompatible existing policy blocks installation.

Matching idle reservations then release their worker, tenant and principal slots. The replay buffer and epoch stay intact.

Configure identical policies on all workers before publishing to the namespace. Restart workers to change or remove a policy. Omitting the list leaves installed policies intact. When changing redaction rules, use a fresh namespace or migrate stored events first. Historical data is not rewritten.

### Which publishes enter replay

With the replay plugin installed, `replay: true` routes sequenced events from all of these sources automatically.

- Handler calls to `ctx.publish`, `ctx.batch(list)` and `ctx.publishBatched(list, options)`
- Top-level `publish()` and inbound `live.webhook()` events
- Calls to `ctx.publish` inside cron handlers and automatic cron results from `live.cron('* * * * * *', topic, async (ctx) => result)` when `result !== undefined`

Avoid `ctx.publishThrottled` and `ctx.publishDebounced` for a `replay: true` stream. They publish with `{ seq: false }` and bypass the replay buffer, so a page that is offline at that moment never gets the event. The same holds for [`jitterMs`](broadcast-jitter.md).

Realtime calls the replay buffer once. A synchronous return from `ctx.publish()` confirms routing only, so a call can answer before the buffer does. Incomplete storage, retention or fan-out emits `replay.publish.incomplete` through the operational event sink, including in production.

What the pages see when the buffer fails depends on what it could confirm:

| Outcome of the buffer | Realtime |
| --- | --- |
| `storage-rejected`, or refused with `REPLAY_SERIALIZATION_FAILED`: not stored and not sent | Sends the event live without a number |
| `indeterminate`, `fanout-failed`, or the buffer rejects with another error | Does not send the event a second time |
| `degraded`, `retention-failed` | Nothing, the buffer has sent the event or tells the pages |

The buffer of the event does the rest. The Redis and PostgreSQL stores of `svelte-adapter-uws-extensions` send a [gap notice](#external-change-source-gaps) for the topic [as soon as they accept writes again](https://github.com/lanteanio/svelte-adapter-uws-extensions/blob/dev/docs/replay-publish-outcomes.md#when-an-event-is-lost), and every open page loads its stream again. A page that was offline loads in full when it returns, because the topic has a new epoch. If the server ends before that, nobody is told.

This needs `svelte-adapter-uws-extensions` after `0.6.0-next.66`. With an older one the event still goes out live, but a page that was offline is told that it missed nothing. The server then says once at startup [`replay.buffer.silent`](errors.md#diagnostic-replay.buffer.silent). It says the same about a shared buffer of your own. Call `sourceGap(platform, topic, { source: 'replay' })` when that one can store again, let it refuse the cursors from before, and set `tellsLostEvents: true` on it.

An event larger than `maxDataBytes` of the store, 256 KiB by default, is such an event on a healthy database. Raise the limit if your rows are that large, because every page then loads the stream again. A server process asks for that at most once in ten seconds, so with several of them a page can load a few times in that span.

[Effects, aggregates and outbound webhooks](effects.md) do not run again for an event that reached nobody.

A loader that reads another database than the buffer can still meet one that is away. The page then keeps its rows, but `store.status` is `error` and it gets no more events until it reconnects or is loaded again. Throw `new LiveError('UNAVAILABLE')` from the loader when its database does not answer: the page then [asks again by itself](reconnection.md#when-the-server-refuses-a-subscription).

A boolean from an older buffer cannot confirm storage, so Realtime reports an indeterminate outcome. It never automatically retries an event that might have reached a subscriber.

## Write directly to a replay buffer

If you own the replay buffer and need a receipt, replace the framework publish with the call your adapter supports.

| Receipt API | Call |
| --- | --- |
| Separate method | `await platform.replay.publishOutcome(platform, wireTopic, event, safeData)` |
| Receipt returned directly | `await platform.replay.publish(platform, wireTopic, event, safeData)` |

These calls bypass Realtime publication policies. Supply a tenant-scoped wire name and data you have already projected and redacted.

Inspect `outcome`, `persisted` and `broadcasted` separately. A committed row with no listeners can report `broadcasted: false`. A failed fan-out can follow a committed write and partial delivery. Reconcile an indeterminate outcome against stored history before deciding whether to resend.

## Keep your own replay wrapper

Most apps need no wrapper: Realtime stores every topic of a `replay: true` stream by itself. If you decide yourself which topics are stored, wrap the platform and set `[WRAPPED_FOR_REPLAY]` on the wrapper:

```js
import { WRAPPED_FOR_REPLAY } from 'svelte-realtime/server';

// Your own rule. With tenants the name starts with '@t/<tenant>/'.
const isReplayEligible = (topic) => topic.startsWith('news');
const wrappers = new WeakMap();

export function wrapWithReplay(platform) {
  let wrapped = wrappers.get(platform);
  if (wrapped) return wrapped;
  wrapped = Object.create(platform);
  wrapped[WRAPPED_FOR_REPLAY] = true;
  wrapped.publish = (topic, event, data, options) => {
    // A reload sends the whole list, past the buffer as in the framework.
    const reload = event === 'refreshed' && options?.seq === false;
    if (reload || !isReplayEligible(topic)) return platform.publish(topic, event, data, options);
    const own = Number.isSafeInteger(options?.seq) ? { seq: options.seq } : undefined;
    return platform.replay.publish(platform, topic, event, data, own);
  };
  wrappers.set(platform, wrapped);
  return wrapped;
}
```

Pass it to the message hook: `createMessage({ platform: wrapWithReplay })`.

- With the marker Realtime stores nothing itself. Without it both store the event, so Redis gets it twice.
- Realtime calls the wrapper's `publish` once for each event of `ctx.publish`, `ctx.batch` and `ctx.publishBatched`. These calls are sent as single frames, without the options that belong to [a wire batch](batching.md#server-side-batching).
- Use `Object.create`, not `{ ...platform }`. A spread loses `send` and most other methods, and every call then times out. A `Proxy` without a `set` handler puts the marker on the connection's own platform.
- Return the promise of `replay.publish`. If it rejects or reports an incomplete write, Realtime emits `replay.publish.incomplete`.
- `replay.publish` takes only `seq`. `compress` and `jitterMs` have no effect on a stored topic.
- The wrapper does not change how the store reports lost events. A shared store without `tellsLostEvents: true` still triggers [`replay.buffer.silent`](errors.md#diagnostic-replay.buffer.silent) once at startup.

Without `platform.replay`, a `replay: true` stream still broadcasts locally. In development, the first publish per tracked topic logs a `console.warn` with replay extension installation instructions. Each worker tracks up to 10,000 topics.

Production skips the warning and its per-publish overhead.
