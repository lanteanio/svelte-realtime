# Stream options reference

Pass these options as the third argument of `live.stream(topic, loader, options)`. Start with [merge strategies](merge-strategies.md) to choose the shape of the store.

| Option | Default | Description |
|---|---|---|
| `merge` | `'crud'` | Merge strategy: `'crud'`, `'latest'`, `'set'`, `'presence'`, `'cursor'` |
| `key` | `'id'` | Key field for `crud` mode |
| `rowVersion` | - | `crud` only: a monotonic row field; a write not newer than the held row is dropped (see [crud](merge-strategies.md#crud-default)) |
| `prepend` | `false` | Prepend new items instead of appending (`crud` mode) |
| `max` | `50` / `0` | Max items to keep. Defaults to 50 for `latest`, 0 (unlimited) for `crud`. Oldest items are dropped when exceeded |
| `replay` | `false` | Resume from checked replay when the client has a verified cursor. No effect together with `coalesceBy` |
| `args` | - | Standard Schema (Zod / ArkType / Valibot) for stream arguments. Validated before topic resolution - prevents topic injection via malformed dynamic-topic args |
| `transform` | - | A synchronous `(data) => projection` applies to initial data, `delta.diff` rows, `delta.fromSeq` payloads and every publish, also on `platform` itself (per item for arrays; `null` and `undefined` pass through unchanged) before redaction, replay and relay. Register the declaration on every publisher. Static names and inferable factories work without a local subscriber. |
| `transformTopic` | - | Pure synchronous `(logicalTopic) => boolean` for a transformed factory. Match every name it owns, without the tenant prefix. Required for [cross-worker projection with opaque factories](0.6-upgrade.md#stream-projections). Without it, these factories can project only with an active local subscription. |
| `piiRedact` | - | Uniform PII / sensitive-field redaction on this stream's wire egress (initial load + live + replay + reloads). `true` strips the default sensitive-key set; `{ fields: { email: 'mask', ssn: 'omit', userId: 'hash' }, hashSalt }` applies per-field modes; or `(data) => projection`. Fail-closed; redacts before the replay buffer. See [Redacting PII on the wire](redaction.md) |
| `coalesceBy` | - | A synchronous `(data) => key`. Send the latest pending value per topic and key. See [coalesced delivery](#coalesced-delivery). |
| `volatile` | `false` | Skip sequence numbers and `lastSeenSeq` backfill for telemetry and cursors. The adapter drops frames under backpressure by default. |
| `staleAfterMs` | - | Per-topic staleness watchdog. If no events arrive for N ms, the loader re-runs and the result broadcasts as a `refreshed` event. Useful for streams whose source can quietly stop emitting. See [Stream lifecycle hooks](stream-lifecycle.md) |
| `invalidateOn` | - | String or array of glob-style topic patterns (e.g. `'todos:*'`). An accepted application publication reloads matching streams with subscribers on the publishing worker. Patterns match within the stream's tenant; unscoped publications invalidate only unscoped streams. See [Topic-driven invalidation](stream-lifecycle.md#topic-driven-invalidation) for supported publishers. |
| `onError` | - | `(err, ctx, topic)` per-stream observer. Fires on loader throws (subscribe / stale-reload / `.load()` SSR). May be async; nobody waits for it and its own failure is ignored |
| `classOfService` | - | Names a class registered via `live.admission()`. New subscribes are shed under matching pressure. See [Load shedding](load-shedding.md) |
| `onSubscribe` | - | Callback `(ctx, topic)` fired when a client subscribes |
| `onUnsubscribe` | - | Callback `(ctx, topic, remainingSubscribers)` fired when a client unsubscribes from the topic, including when its connection closes. `remainingSubscribers` counts OTHER WebSockets still on the topic - use it to tear down upstream feeds at zero |
| `filter` / `access` | - | Per-connection publish filter (see [Access control](access-control.md)) |
| `delta` | - | Delta sync config (see [Delta sync and replay](delta-sync.md)) |
| `version` | - | Schema version (see [Schema evolution](schema-evolution.md)) |
| `migrate` | - | Migration functions (see [Schema evolution](schema-evolution.md)) |

## Coalesced delivery

Use `coalesceBy` for frequent updates such as prices, cursors or presence. Each socket uses `sendCoalesced` and keeps the latest value for each `(topic, key)` pair. The key sees the original data. `transform` and `piiRedact` project the wire payload. You cannot combine this with `volatile`.

[Effects](effects.md), [derived streams](derived-streams.md), [aggregates](aggregates.md) and [outbound webhooks](outbound-webhooks.md) on the topic see every value after `transform` and `piiRedact`, also the ones that a socket skips. An effect on a busy topic therefore runs for every publish. Give it a `debounce` if only the last value matters.

With `relayCoalesced` on the platform (for example a multi-worker cluster or Redis pub/sub), relays can coalesce even without local subscribers for two topic shapes.

- Static topics
- Pure, context-independent literal-prefix factories with single-segment string arguments

A publish can run a factory again to check that it returns the matched topic. Keep factories free of side effects. Context-dependent topics need a local subscription to resolve metadata.

Without `relayCoalesced`, relays use ordinary platform fan-out, even with a local subscriber.

Coalesced values are not stored for replay. A page that comes back runs the loader and gets the current values, so `replay` has no effect together with `coalesceBy`, also when another stream on the same topic declares it and both name the topic in the same way, as a fixed text or with a topic function whose names the server can read from its code; in development a warning names a stream with both. `delta` works as on any other stream.
