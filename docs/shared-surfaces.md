# Shared realtime surfaces (`scope: 'shared'`)

With `realtime({ tenant })`, a normal subscription uses `@t/<tenantId>/<logical>` for a tenant and `<logical>` for an unscoped visitor. Static derived, effect and aggregate sources still watch the exact names supplied by the application. They do not automatically follow each tenant's publications.

Use `scope: 'shared'` on both the public source and its consumers. Keep private data on separate tenant channels. One client can subscribe to both.

```js
import { live } from 'svelte-realtime/server';

export const gallery = live.stream('gallery', loadPublicItems, {
  scope: 'shared', merge: 'crud', key: 'id', replay: true
});
export const scratchpad = live.stream('notes', loadTenantNotes, { merge: 'set' });

// In an authorized handler, after committing the change
ctx.shared.publish('gallery', 'created', publicItem);
ctx.publish('notes', 'set', privateNotes);
```

Deploy the same declarations, authorization rules and backend configuration on every replica. Sharing changes routing. It does not configure a bus, a common document store, a room roster or a smooth authority. Move existing persisted data explicitly before changing scope. Stop old writers and choose the authoritative public state before switching readers. Never merge tenant histories automatically. Rename existing logical names beginning with `@s/` before upgrading.

## Supported declarations

Pass `scope: 'shared'` (or default `'tenant'`) to:

- `live.stream(topic, initFn, { scope: 'shared', ... })`
- `live.channel(topic, { scope: 'shared', ... })`
- `live.flag(topic, initialValue, { scope: 'shared', ... })`
- `live.derived(sources, fn, { scope: 'shared', ... })` (static and dynamic; supports `replay`)
- `live.aggregate(source, reducers, { topic, scope: 'shared', ... })` (single and windowed; supports `replay`, except with `relayOutput: false` or `forget: 'reset'`)
- `live.room({ topic, ..., scope: 'shared' })`
- `live.multiplayer({ topic, ..., scope: 'shared' })`
- `live.doc` / `live.map` / `live.array({ topic, ..., scope: 'shared' })`
- `live.smooth({ topic, ..., scope: 'shared' })`
- `live.effect(sources, fn, { scope: 'shared', ... })`
- `live.cron(schedule, topic, fn, { scope: 'shared' })`
- `live.webhook(topic, { scope: 'shared', ... })` and `live.webhooks.outbound(sources, { scope: 'shared', ... })`

Invalid `scope` values throw `LiveError('VALIDATION', ...)` at declaration time.

## Canonical wire namespace (`@s/<logical>`)

Every `scope: 'shared'` surface addresses `@s/<logical>` unconditionally, even when `realtime({ tenant })` is not configured. Turning tenancy on later never renames persisted CRDT keys, durable alarms, replay buffers, or aggregate privacy seeds.

Bare `<logical>`, tenant `@t/<tenantId>/<logical>`, and shared `@s/<logical>` are pairwise disjoint:

- A tenant-scoped declaration and a `scope: 'shared'` declaration can share the same logical topic name without colliding in subscriptions, replay buffers, `piiRedact`, `coalesceBy`, alarms, CRDT persistence, smooth worlds, or room rosters.
- A [`topicMetadata` family](delta-sync.md) names a logical prefix, so its replay and redaction apply to the shared topics under that prefix as they do to tenant topics.
- Framework-owned protocol prefixes compose as `__crdt:@s/<logical>`, `__smooth:@s/<logical>`, and `__smoothcell:@s/<logical>#<cell>`.
- Manual `'@s/'` prefixes are refused on every logical-topic declaration and app publish boundary (`ctx.publish`, `ctx.batch`, `ctx.publishBatched`, `ctx.tenant(id).publish`, top-level `publish()`, and `live.forget` `cascade.crdt`).

## Explicit publishing (`ctx.shared` and `live.shared`)

`ctx.publish(topic, ...)` never silently reroutes to `@s/`. On a tenant connection it always stays inside the caller's tenant. To publish to a shared surface from an RPC, HTTP route, or cron handler, use the explicit shared publisher:

- Inside a handler or cron (`ctx.shared`): `ctx.shared.publish(topic, event, data, options?)`, `ctx.shared.batch(messages)`, `ctx.shared.publishBatched(messages, options?)`, `ctx.shared.publishThrottled(topic, event, data, ms)`, and `ctx.shared.publishDebounced(topic, event, data, ms)`.
- Inside `ctx.batch(async (ctx) => { ... })`: `ctx.shared.publish`, `ctx.shared.batch`, and `ctx.shared.publishBatched` are collected atomically alongside `ctx.publish` and retracted on throw or rejection.
- Outside a handler (`live.shared`): `live.shared.publish(topic, event, data, options?)` publishes through the active server platform, and `live.shared.topic(logical)` validates a logical topic and returns `'@s/' + logical` for low-level wire utilities such as `sourceGap()` or `live.push()`.

Framework-owned publishers (room actions, `live.flag().set()`, `live.derived`, `live.aggregate`, `live.cron`, `live.webhook`, stream and room alarms, and multiplayer cursors, presence, ownership, and reactions) route to their declared scope automatically.

## Authorization and subscribe hooks

Every subscriber to a shared topic can receive the same published data. A guard may check the caller's tenant, but keep the payload safe for the entire audience. For automatic `invalidateOn` and `staleAfterMs` refreshes, the loader runs with no user, socket or tenant. Its arguments still come from a subscription. Use only public arguments for that topic. A custom dynamic derived `scopeKey` groups subscribers by the key you return. Include any distinction required for authorization.

- `ctx.tenantId` remains the caller's server-trusted tenant id (or `null` for unscoped visitors) in module `_guard`, stream `access` / `filter`, `live.scoped`, `live.gate`, room/doc/smooth `guard`, `enumerable(ctx, room)`, and `authorizeDelivery`.
- `live.rateLimit`, `live.rateLimits`, `live.idempotent`, `live.lock`, `ctx.skip`, and `live.upload` stay keyed by the caller's real `ctx.tenantId`.
- `realtime({ subscribe, subscribeBatch })` receives the logical topic with `ctx.tenantId`, `ctx.wireTopic` (or `ctx.wireTopics`), and `ctx.scope` (`'tenant'` or `'shared'`). Mixed `subscribeBatch` requests containing both `@t/<tenantId>/X` and `@s/X` are partitioned by `scope` into separate gate calls so logical names never collide.
- Alarms on shared streams and rooms persist `tenantId: null` so `onAlarm(ctx)` never binds the arming caller's tenant.

If you explicitly allow [legacy bare names](multi-tenancy.md#bare-topic-names) on tenant connections, those requests form a separate `'unscoped'` group. Check that group independently of the shared surface.

## Participant identity and erasure

Shared participant keys distinguish equal user IDs from different tenants. A shared roster exposes the tenant and local ID in `@t/<tenantId>/<id>` to other participants. Use public pseudonyms for both if those identifiers are sensitive. Unscoped IDs starting with `@` are escaped.

- Use `getIdentityKey(ctxOrSocket, { scope: 'shared' })` when server code needs to compute the same participant key used on shared surfaces.
- `MultiplayerRoom` reads the server-assigned `self` key reported on shared room streams so `me`, `others`, `typing`, `selections`, and `isOwner` work without client-side key formatting, even when client code calls `identify(user.id)`.
- `live.forget(userId, { tenantId, cascade })` uses that tenant's participant key for shared presence, ownership, cursor publishers, smooth viewer records, supported webhook dead letters and [replay buffers](#shared-replay-buffers). Erase application-owned entity catalogs and persisted documents separately. A replay store keeps earlier owners of shared rooms [until its limits drop them](right-to-erasure.md#configure-durable-storage). Passing a logical document name in `cascade.sharedCrdt` drops the entire shared document from memory for everyone. Use `cascade.crdt` for tenant documents.

### Shared replay buffers

A buffer of a shared stream holds events of every tenant, and two tenants can have a user with the same ID. With tenants, a store that erases users therefore needs both extractors. Stamp the author's tenant and plain user ID on the server before publishing.

<!-- doc-code: ambient names="createReplay,platform,redis" -->
```js
platform.replay = createReplay(redis, {
  forgetUserId: ({ data }) => data.authorId,
  forgetTenantId: ({ data }) => data.authorTenant // null for an author without a tenant
});
```

`forgetTenantId` needs `svelte-adapter-uws-extensions` after `0.6.0-next.66`. Without it the server does not start with `replay` on a shared stream. A build loads derived streams and aggregates later, and a store can be set later: then subscriptions and publishes get `VALIDATION`, and a derived stream or aggregate publishes nothing. The buffer of a shared `live.flag` is always accepted, so set both extractors when its value names a person. A store without `purgeUser`, such as the buffer of the adapter, is accepted. Hand the store to [`createForgetStore`](right-to-erasure.md#configure-durable-storage).

### Shared webhook failures

The worker handling a shared webhook may have no connection to its author. Stamp the subject's tenant and plain user ID on the server before publishing. Only include fields safe for every reader. For the memory store, configure both extractors.

```js
import { configureWebhooks, createDeadLetterStore } from 'svelte-realtime/server';

const deadLetter = createDeadLetterStore({
  forgetUserId: ({ data }) => data.authorId,
  forgetTenantId: ({ data }) => data.authorTenant
});
configureWebhooks({ deadLetter });
```

Return explicit `null` for an unscoped tenant or for a userless event. The store qualifies the user ID at capture and checks the same key on erasure and late retries. A missing or malformed subject fails capture. Shared outbound registrations reject stores without `sharedParticipantKeys: true` and `purgeUser`. That capability requires tenant-qualified matching and late-write protection on shared records. Leave shared outbound webhooks disabled with older durable stores.

See [multi-tenancy](multi-tenancy.md) and [erasure jobs](erasure-jobs.md).
