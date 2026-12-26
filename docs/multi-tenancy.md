# Multi-tenancy (`live.tenant`)

Resolve the tenant from trusted connection data. By default, each tenant
has its own streams, documents, worlds and rooms. You can share individual
resources in their server declarations and still authorize each caller.
Rate limits, locks and idempotency keys stay with the caller's tenant.

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
export const { open, message, close, subscribe, subscribeBatch, unsubscribe, init, shutdown } = realtime({
  // Map the authenticated user (ws.getUserData()) to a tenant id, or null. Server-trusted: never read off the wire.
  tenant: (user) => user?.orgId ?? null,
  // Your own subscribe gate, if any: it sees the logical topic, with the tenant on ctx.tenantId.
  subscribe: (ws, topic, ctx) => !topic.startsWith('audit:') || ws.getUserData().isAuditor === true
});
```

The tenant id must be a delimiter-safe slug (`[a-zA-Z0-9_-]`, at most 64 chars - a UUID fits). A resolver that throws or returns a malformed id fails the network RPC with `INTERNAL_ERROR` before its middleware, guard or handler runs. The response and framework diagnostic omit the rejected tenant value. A direct `.load()` call rejects or returns its configured fallback.

See [tenant cleanup](tenant-cleanup.md) for admitted subscription scope and connection cleanup, and [shared surfaces](shared-surfaces.md) for opting specific surfaces into cross-tenant sharing with `scope: 'shared'`, `ctx.shared`, and `live.shared`.

Export `init` so Realtime registers and verifies the adapter's subscription
gates before accepting connections. On adapters with native prefix gates,
the adapter rejects a foreign tenant name before calling an application
hook. It also rejects tenant names on unscoped connections.

Direct adapter hooks receive logical names for ordinary tenant topics.
Shared, reserved and framework topics keep their wire names. If two wire
names in a batch map to the same decision key, the hook can't grant them
separately.

If you pass a subscription policy to `realtime()`, export the returned
`subscribe` and `subscribeBatch` wrappers.

- Your policy sees logical names, including inside document and Smooth
  channels. Read `ctx.tenantId` and `ctx.scope` to check the scope.
- Return `false` or a reason string to refuse a topic, and `true`, `null` or
  nothing to allow it. Any other answer, such as `403` or `{ allowed: false }`,
  refuses with `INTERNAL_ERROR` and [is reported](errors.md#diagnostic-subscribe.answer.unreadable).
  A stream, document or Smooth view gets `UNAVAILABLE` then.
- `subscribeBatch` returns a plain object with a verdict for each topic, or
  nothing to allow them all. Topics you leave out are allowed. Any other
  answer refuses the whole call, `false` included.
- For plugin state such as presence, use the wire names in `ctx.wireTopic`
  or `ctx.wireTopics`.
- The wrappers split mixed tenant and shared batches by scope. If Realtime
  can't verify a scoped membership, it fails with `TENANT_GUARD_REQUIRED`.

## Bare topic names

Export the `subscribe` and `subscribeBatch` wrappers returned by `realtime()` from `src/hooks.ws.js`. They return `FORBIDDEN` when a connection with a tenant requests a bare wire name, even with `authorizeWireSubscribe: false`. This includes subscriptions made through `platform.subscribe` that reach those hooks. Use a tenant-scoped stream for private data. For an intentionally common audience, declare [a shared surface](shared-surfaces.md) with `scope: 'shared'` and publish through `ctx.shared`. Its wire name begins with `@s/`.

If existing clients must keep bare names, set `allowUnscopedTopics: true` in `realtime()`. The hooks then receive `ctx.scope === 'unscoped'` for those requests. Restrict access to the specific legacy topics you intend to share. A bare name has no tenant isolation. The server logs migration guidance once per worker on denial.

## What you get

Every handler receives the server-trusted tenant ID or `null` in
`ctx.tenantId`. Use it to scope your database reads. Realtime automatically
uses the tenant for the following operations.

| Operation | Tenant-scoped APIs |
| --- | --- |
| Publishing and subscribing | `ctx.publish`, `live.stream`, `live.room`, dynamic `live.derived` |
| Rooms and players | Presence, cursors, `<export>.rooms()`, `live.multiplayer`, `live.smooth` |
| Documents | `live.doc`, `live.map`, `live.array` |
| Request controls | `live.idempotent`, `live.lock`, `live.rateLimit` |

An admin or system handler can explicitly publish to another tenant with
`ctx.tenant(otherId).publish(topic, event, data)`.

Outside a request, use `live.tenant(id, config)`. It validates the ID,
records optional application metadata and returns a server-side handle.
Its `.publish(topic, event, data)` uses the active server platform to
reach that tenant.

```js
// Inside a handler - automatic, plus the explicit cross-tenant escape:
export const orders = live.stream('orders', async (ctx) => loadOrders(ctx.tenantId));
export const broadcastToOrg = live(async (ctx, orgId, msg) => {
  if (!ctx.user.isAdmin) throw new Error('forbidden');
  ctx.tenant(orgId).publish('announcements', 'posted', msg); // cross-tenant, explicit
});

// Outside a handler (a background job):
import { live } from 'svelte-realtime/server';
const acme = live.tenant('acme', { metadata: { entitlement: 'pro', caps: { windowMs: 1000, actions: 100, bytes: 65536, recipientDeliveries: 1000, storedBytes: 1048576 } } });
acme.publish('maintenance', 'scheduled', { at: '02:00' });
```

### Tenant metadata

`TenantConfig` accepts only the optional `metadata` field. Use its
`entitlement` label for attribution (1 to 64 characters from
`[a-zA-Z0-9_-]`). The optional `caps` object describes your policy.

Tenant isolation alone doesn't enforce a fair share. No adapter or
extension reads these settings automatically. Configure admission limits
in your application, adapter or extension.

| Field in `caps` | Meaning |
| --- | --- |
| `windowMs` | Required if you set `caps`. Use a positive safe integer in milliseconds. |
| `actions` | Actions per window. |
| `bytes` | Payload bytes per window. |
| `recipientDeliveries` | Deliveries per window. Each recipient counts separately. |
| `storedBytes` | Retained bytes, independent of the window reset. |

Each ceiling is optional. Use a nonnegative safe integer. Zero allows
nothing, and omitting a ceiling leaves it unlimited.

Realtime copies and deeply freezes accepted metadata. To update it,
call `live.tenant(id, newConfig)` again. Changing the original object
has no effect and `handle.config` is frozen. Omit `config` to read the
existing state or pass `{}` to clear the metadata.

Invalid values, unknown fields, non-plain objects and accessor properties
raise `LiveError('VALIDATION', ...)` and leave the previous configuration
intact. Passing `null` or the removed `quota` option also raises `VALIDATION`.

## What is NOT auto-scoped (by design)

### Scheduled work and static watchers

A `live.cron` handler has no connection to supply a `ctx.tenantId`.
When looping over organizations, target each one explicitly with
`ctx.tenant(orgId).publish(...)`.

Static `live.derived`, `live.effect` and `live.aggregate` declarations
with fixed sources and no arguments watch the exact topic names you
supply. A publish from a tenant goes to its scoped wire topic, so a
global watcher on the unscoped name won't see it.

For per-tenant updates, use a dynamic stream such as
`live.derived((tenantId) => ['orders:' + tenantId], ...)`. Realtime
resolves the sources for each subscriber and scopes them to that
subscriber's tenant.

### Signals and push notifications

`ctx.signal(userId, ...)` uses the logical topic `__signal:<userId>`.
`live.push(...)` and `live.notify(...)` run without a connection and use
the supplied `userId`, `sessionId` or `topic` directly. None of these
APIs adds the tenant for you.

Use globally unique user and session IDs or encode the tenant and ID
together, for example `encodeURIComponent(JSON.stringify([tenantId, String(id)]))`.
Keep the result within both the 256-character ID limit and your wire
topic budget.

- Use the same key for `live.push`, `live.notify`, `ctx.signal`,
  `enableSignals`, `live.configurePush({ identify, sessionIdentify })`,
  [cluster registration](push.md#cluster-routing) and point-to-point targets.
- To erase encoded user routes, use the encoded key as the upgrade user
  ID or erase it with the corresponding `tenantId` alongside the application's
  ordinary erasure.
- For `{ topic }`, pass a wire topic that already includes the tenant.

> A wire name such as `@t/<tenantId>/<your topic>` must fit the adapter
> and bus limit of 256 characters. Tenant IDs stop at 64 characters,
> but application topics have no such cap. With long tenant IDs, keep
> topics well under 180 characters.
>
> An oversized name can lose that tenant's cross-instance deltas. It
> doesn't expose data to other tenants or affect the single-tenant path.

## Wire-subscribe authorization (why a guessable prefix is still safe)

For documents, Smooth rooms and cells, the gate receives a logical name
with its protocol prefix. For example, the topic argument after the
socket is `__crdt:board`, while `ctx.wireTopic` is `__crdt:@t/acme/board`.
If your gate compared that argument with a full wire name, compare
`ctx.wireTopic` instead or match the logical name.

Anyone can guess a topic like `@t/<tenantId>/<topic>`. The stream RPC
checks the guard, tenant scope and `enumerable` predicates before subscribing
the socket. Realtime also requires the adapter's **strict** wire policy.

For a raw WebSocket subscribe frame to succeed, the server must already
have granted that exact topic. Any application `subscribe` or
`subscribeBatch` hook must allow it too. Even a permissive hook can't
grant access to `@t/<otherTenant>/<topic>` or a private room the caller
hasn't joined through a guarded RPC.

Exporting the hooks from `realtime()` or a room's `.hooks` enables these
checks by default. They protect room guards and other per-topic rules
as well as tenant boundaries. Realtime's client attaches server-resolved
stream topics without raw subscribe frames, so the checks add no wire traffic.
The client export that does send them is `onDerived`: it receives only a topic
the connection already holds.

## Arm strict mode before accepting connections

Export `init` from `realtime()` or a room's `.hooks`. Startup fails when the adapter cannot confirm strict support. A worker can already accept connections while a custom `init` awaits setup. Call `await hooks.init(ctx)` before any other await, or export `open` from the same hook set. Your own setup may follow it: [live files with a stream policy](redaction.md#when-modules-with-a-policy-load) wait for the end of your `init`.

If `init` runs with clients already connected and neither `init`, `open`, nor `subscribe` had enabled strict mode yet, Realtime reports `wire-subscribe.late-init` once for that worker. It also asks the adapter to reconnect the clients that hold a topic no stream call accounts for. Supported adapters send a reconnect notice and close the connections with code `1001`. Clients can then reconnect under the new policy. A topic your own code granted with `platform.subscribe` counts as unaccounted, because the adapter does not record who made a subscription. Clients without any such topic stay connected.

| Without `init` | When strict mode starts |
| --- | --- |
| `open` | As connections open. |
| `subscribe`, `subscribeBatch` | On the first attempt. That attempt also needs a grant, even for an app's own `platform.subscribe`. |
| `message`, `handleRpc` | When invoked. |

Until then a custom resume hook can receive topics without filtering, and a raw subscriber can receive room updates. `svelte-adapter-uws` releases after `0.6.0-next.99` close this gap for connections that passed your `upgrade` hook: without a subscribe hook of your own, they need a server grant from the start. Those releases also recheck early subscriptions when strict mode starts. They revoke any without a server grant and send `subscribe-denied` for requests with a `ref`. Earlier releases keep those subscriptions until the client disconnects or unsubscribes. Neither behavior can undo an earlier delivery.

If a hook cannot confirm strict mode on an unarmed socket, it closes with `1011` and emits `wire-subscribe.unavailable` once per platform owner or socket.

### Allow raw client subscriptions

Only opt out if your application authorizes every raw adapter subscription initiated by a client. There are two switches:

- `realtime({ authorizeWireSubscribe: false })` keeps Realtime from turning strict mode on.
- `websocket: { authorizeWireSubscribe: false }` in the adapter options lets clients subscribe without a server grant behind an `upgrade` hook. `svelte-adapter-uws` releases after `0.6.0-next.99` need it when the app has no subscribe hook of its own, exported or passed to `realtime()`.

```js
// svelte.config.js
import adapter from 'svelte-adapter-uws';

export default {
  kit: { adapter: adapter({ websocket: { authorizeWireSubscribe: false } }) }
};
```

The adapter option alone changes nothing while Realtime turns strict mode on.

## Hook detection in development

Vite recognizes direct Realtime exports, the [room hooks shortcut](rooms.md#room-hooks-shortcut) and custom `init` forwarding `ctx` or `{ platform }` before asynchronous setup. If setup has to run first, also export `open`, `subscribe` or `subscribeBatch` from the same set. Use `open` for protection as soon as the connection opens.

An `open(ws, ctx)` wrapper can unpack `const { platform } = ctx`. Call `pushHooks.open(ws, ctx)` or the hook set's `open(ws, ctx)` unconditionally before the first suspension. Indirection through another module, conditions and other custom wiring can produce an unverified-hook warning even if the app arms correctly.
