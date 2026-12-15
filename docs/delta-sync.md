# Delta sync and replay

## Live replay order

Two publishing replicas can deliver adjacent events in reverse order. For streams with a checked replay cursor, the client briefly holds events ahead of a missing sequence. When the earlier event arrives, the client applies the events in order and ignores duplicates at or below the confirmed cursor. If the hole persists, clients stagger their requests to resume from the last contiguous sequence. The server falls back to the loader if replay cannot fill the gap.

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

`source` identifies the bridge and `reason` is an optional diagnostic string. `jitterMs` spreads the reloads over a time window. The helper publishes `__realtime.gap` on the subscribed data topic with `seq: false`, so the default relay fans it out across workers. Resolve patterns to concrete topics and retry the signal when the helper returns false.

Mounted streams validate the notice before discarding resume cursors and reloading authoritative state; notices received before the reload request coalesce, and a later notice supersedes an in-flight snapshot. The adapter checks the full wire frame before projecting the event. Only notices it marks as valid trigger recovery. Fresh subscriptions ignore cached notices and load current state through the normal snapshot path.

## Delta sync

Enable delta sync for efficient reconnection on streams with large datasets. Instead of refetching all data, the server sends only what changed since the client's last known version.
<!-- doc-code: ambient names="live" -->
```js
export const inventory = live.stream('inventory', async (ctx) => {
  return db.inventory.all();
}, {
  merge: 'crud',
  key: 'sku',
  delta: {
    version: () => db.inventory.lastModified(),
    diff: async (sinceVersion) => {
      const changes = await db.inventory.changedSince(sinceVersion);
      return changes; // null to force full refetch
    }
  }
});
```

How it works:
- On first connect, the client gets the full dataset plus a `version` value
- On reconnect, the client sends its last known `version`
- If versions match: server responds with `{ unchanged: true }` (nearly zero bytes)
- If versions differ: server calls `diff(sinceVersion)` and sends only the changes
- A sequence resume tries the atomic replay buffer first. An application log can fill an uncovered gap through `delta.fromSeq` before the server resorts to the loader. A backend without `read()` can use an independent application version when the client has no replay generation. If that diff is unavailable, the loader supplies a snapshot.

## Sequence-based reconnect with `delta.fromSeq`
<a id="three-tier-reconnect-with-deltafromseq"></a>
For sequence-based reconnects, `delta.fromSeq(sinceSeq, ctx, ...args)` is the user-supplied bridge to the durable store. Like `delta.version(ctx, ...args)` and `delta.diff(sinceVersion, ctx, ...args)`, it receives after its cursor the `ctx` and arguments the loader receives, so a stream with a topic factory reads only the events of the topic they name; a hook that ignored them would answer every subscriber with every topic's events, and declaring `diff` or `fromSeq` with at most one parameter on such a stream warns in dev.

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
// Single worker: publish each new row with its durable sequence. ctx.publish(`audit:${orgId}`, 'created', row, { seq: row.seq });
```

For a stream with both `replay` and `delta.fromSeq`, publish each event with its durable sequence, for example `ctx.publish(topic, 'created', row, { seq: row.seq })`. Choose positive safe integers in strictly increasing order per topic. They can be sparse. The buffer answers a resume only if every number after the cursor through its head is present. A gap can also mean a writer reached the buffer late, so even a legitimate jump uses the application log.

When retention, a restart or an unavailable buffer prevents that read, Realtime calls the log with the same application cursor. Return every missed event oldest first as `{ event, data, seq }`. An empty array confirms the cursor. A replacement loader snapshot clears it unless the server established a caller-numbered head before loading. A counter from a different numbering system cannot seed a log read.

Assign one number to each durable event in commit order and use that number when publishing it. Writers can publish concurrently. If a buffer refuses a late number or still holds a previous generation of automatic counters, Realtime broadcasts the event with its assigned number and reports the refusal once per streak. Keep the loader consistent with the durable log.

Without a buffer, `delta.fromSeq` can read directly from the log. On a multi-worker adapter, an ordered source distributes the event to every worker and each local adapter publish takes `{ seq: row.seq, relay: false }`. See the [adapter's publish options](https://github.com/lanteanio/svelte-adapter-uws#platformpublishtopic-event-data-options). With automatic replay numbering, a gap requires a fresh snapshot. A shared `live.flag` can recover directly from its latest buffered value.

## Replay

For an external history store, import `authorizeReplay` from `svelte-realtime/server`. Call `await authorizeReplay(ws, topic, platform, requestId, async (id, send) => { /* read and send history here */ })`. Start the read inside the callback, use its sanitized `id` and deliver each frame with `send(event, data)`. Stop when it returns false.

The active adapter waits for confirmed membership and checks that the same subscription still holds when sending. The helper resolves to `null` on success or a denial reason. You can omit `requestId`. The adapter must expose `authorizeReplay` in its replay plugin.

A checked replay buffer can resume a stream from a sequence and generation confirmed by a subscribe answer. A live frame with the next sequence advances that cursor. A live frame carrying another generation (such as an unbuffered worker publish) is checked with a single jittered cursor resume before replacing the view: if the buffer still holds the stream's generation, the existing view and cursor stay intact; if the buffer restarted, the loader replaces the view. A `rehydrate` notice or persistent sequence gap also recovers over the open socket. Application logs can number events sparsely, so a jump in their live numbers requests a snapshot on the next resume.
<!-- doc-code: ambient names="live" -->
```js
export const feed = live.stream('feed', async (ctx) => {
  return db.feed.latest(50);
}, { merge: 'latest', max: 50, replay: true });
```

Use the adapter's in-memory replay plugin or a durable backend implementing atomic `replay.read(topic, seq, epoch)`. Incremental replay requires a paired cursor and a complete run in that generation. A first read on an empty durable topic can create a generation record before any events exist.

The replay end marker sends `{ reqId }` (replay complete) or `{ reqId, truncated: true }` (cache miss). When truncated, the client automatically resets its sequence number and triggers a full refetch.

The same happens when a clustered server proves it lost relayed frames for a topic and sends a `gap` marker: every mounted stream on that topic drops its sequence number and reloads in full on its own, after a random delay inside the window the marker carries, and markers that arrive before that reload goes out share it.

### Auto-routing: `replay: true` is the only declaration you need

Set `platform.replay = createReplay(redisClient)` in your hooks. A worker that loads the module uses `platform.replay.publish` for eligible topics. `ctx.tenant(id).publish(topic, ...)` writes to the tenant's buffer.

| Declaration | When replay starts |
| --- | --- |
| `live.stream(topic, loader, { replay: true })` with a string | At declaration. |
| Leading literal namespace and one argument per segment, e.g. `(ctx, roomId) => 'chat:' + roomId` | The pattern registers at declaration. |
| Pure topic function whose primitive arguments round-trip from published topic segments, e.g. numeric validators (`Number(id)`) or `live.topic` | Recognized on any worker from published topic names and verified by calling the function with segments of that name. Topic functions must be pure and free of side effects. |
| Factory reading `ctx`, accepting object arguments, or transforming arguments into forms it rejects on re-entry (e.g. lowercase-only input mapped to uppercase) | When a local subscriber joins the resolved topic. On a shared/async buffer or multi-worker deployment, Realtime emits `replay.factory.unresolved` once per stream even without local readers; declare a `topicMetadata` family so every publisher buffers it. |

Prefer pure round-tripping topic functions or `topicMetadata` families across replicas. Static, pattern-matched and inferred topics use no exact-topic capacity. Topic functions are called with segments of published topic names (without `ctx` access) to recognize topics on workers with no local subscribers, so they must be synchronous, deterministic and side-effect-free.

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

If an opaque factory reads `ctx`, publishers can still recognize an entire namespace. Configure the same policy in every publisher's startup hooks, including workers that never load the stream. This covers messages sent before the first subscription and while every reader is offline.

```js
import { live, realtime } from 'svelte-realtime/server';

// Share the policy between the hooks and the stream declaration.
const redact = ({ id, title }) => ({ id, title });
const policy = { replay: true, piiRedact: redact };

export const hooks = realtime({
  topicMetadata: { families: [{ prefix: 'archive:', ...policy }] }
});

export const entries = live.stream(
  (ctx, room) => 'archive:' + ctx.user.org + ':' + room,
  async (ctx, room) => loadEntries(ctx.user.org, room),
  policy
);
```

## Reserve a namespace

A family reserves the entire logical prefix across all tenants and for `scope: 'shared'` topics. `archive:` also covers `@s/archive:...`, with its own replay buffer, on workers without a subscriber too. Use 1 to 128 ASCII letters, digits, underscores or hyphens followed by one colon. A double underscore at the start is reserved. The policy requires replay, a synchronous redaction function, or both. Pass the same function objects for `piiRedact` and its optional `onError` on this worker.

In a background publish the error handler receives a null context. Keep unrelated topics, static streams, channels and competing selectors outside this namespace. A conflicting stream admission fails with `VALIDATION`. This policy governs replay and redaction only. Keep access checks in the stream and deploy any transforms on every publisher too.

Each family uses one declaration per policy instead of an exact slot per name. For existing workers, first install the full list while admissions are settled, matching subscribers have left and before any module reload. Matching idle reservations then release their worker, tenant and principal slots without changing the replay buffer or epoch. Existing incompatible policies block installation.

Configure identical policies on all workers before publishing to the namespace. Restart workers to change or remove a policy. Omitting the list leaves installed policies intact. When changing redaction rules, use a fresh namespace or migrate stored events first. Historical data is not rewritten.

This applies to every sequenced framework publish surface - `ctx.publish`, `ctx.batch(list)`, `ctx.publishBatched(list, options)`, top-level `publish()`, inbound `live.webhook()`, cron auto-publish (`live.cron('* * * * * *', topic, async (ctx) => result)` where `result !== undefined`), and `ctx.publish` from inside cron handlers - without the user wiring anything beyond `replay: true`. (`ctx.publishThrottled` and `ctx.publishDebounced` publish unsequenced `{ seq: false }` by design and bypass the replay buffer, so do not feed a `replay: true` stream through them.)

Realtime calls the replay buffer once. A synchronous return from `ctx.publish()` confirms routing only. The buffer controls whether a storage failure permits local delivery. Incomplete storage, retention or fan-out emits `replay.publish.incomplete` through the operational event sink, including in production. Realtime never repeats a possibly delivered event automatically. Older buffers returning a boolean cannot confirm storage and are reported as indeterminate.

## Write directly to a replay buffer

If you own the buffer and need a receipt, call `await platform.replay.publishOutcome(platform, wireTopic, event, safeData)` on adapters exposing the separate receipt API or `await platform.replay.publish(platform, wireTopic, event, safeData)` on receipt-returning buffers in place of the framework publish. Supply a tenant-scoped wire name and already projected and redacted data. This low-level call bypasses Realtime publication policies.

Inspect `outcome`, `persisted` and `broadcasted` separately. A committed row with no listeners can report `broadcasted: false`. A failed fan-out can follow a committed write and partial delivery. Reconcile an indeterminate outcome against stored history before deciding whether to resend.

If you need to keep your own platform-wrapping proxy (custom topic patterns, additional intercepts), set `[WRAPPED_FOR_REPLAY] = true` on the proxy:

```js
import { WRAPPED_FOR_REPLAY } from 'svelte-realtime/server';

function wrapWithReplay(p) {
  const wrapped = new Proxy(p, { /* ...your intercepts... */ });
  wrapped[WRAPPED_FOR_REPLAY] = true; // tell the framework "I own replay routing"
  return wrapped;
}
```

The framework defers entirely when this marker is present (no double-write to Redis). Without the marker, the framework's auto-routing runs alongside the user proxy's routing and will issue duplicate Redis writes - explicit opt-out is required.

If `replay: true` is declared but `platform.replay` is never set, dev-mode logs a one-time `console.warn` per tracked topic on the first publish, with the install pointer for the replay extension. The worker tracks up to 10,000 topics for these warnings. Production runs silently (no per-publish overhead) and the local broadcast still happens.
