# Multi-tenancy (`live.tenant`)

A tenant resolver assigns a trusted tenant to each connection. Streams, documents, worlds and rooms are isolated by default. To share a surface while retaining caller authorization, opt in on its server declaration. Rate limits, locks and idempotency keys still use the caller's own tenant.

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
export const { open, message, close, subscribe, subscribeBatch, unsubscribe, init, shutdown } = realtime({
  // Map the authenticated user (ws.getUserData()) to a tenant id, or null. Server-trusted: never read off the wire.
  tenant: (user) => user?.orgId ?? null,
  // Your own subscribe gate, if any: it sees the logical topic, with the tenant on ctx.tenantId.
  subscribe: (ws, topic, ctx) => !topic.startsWith('audit:') || ws.getUserData().isAuditor
});
```

The tenant id must be a delimiter-safe slug (`[a-zA-Z0-9_-]`, at most 64 chars - a UUID fits). A resolver that throws or returns a malformed id fails the network RPC with `INTERNAL_ERROR` before its middleware, guard or handler runs. The response and framework diagnostic omit the rejected tenant value. A direct `.load()` call rejects or returns its configured fallback.

See [tenant cleanup](tenant-cleanup.md) for admitted subscription scope and connection cleanup, and [shared surfaces](shared-surfaces.md) for opting specific surfaces into cross-tenant sharing with `scope: 'shared'`, `ctx.shared`, and `live.shared`.

Export `init` so Realtime registers and verifies the adapter's subscription gates before accepting connections. On adapters with native prefix gates, a foreign tenant name or a tenant name on an unscoped connection is rejected before an application hook runs. Direct adapter hooks see the logical name for ordinary tenant topics. Shared, reserved and framework names retain their wire form. A batch that maps two wire names to the same decision key cannot grant them separately.

Keep exporting the returned `subscribe` and `subscribeBatch` wrappers when you pass a policy to `realtime()`. They pass logical names, including inside document and smooth channels, with `ctx.tenantId`, `ctx.scope` and `ctx.wireTopic` or `ctx.wireTopics`. Use the wire name for plugin state such as presence. The wrappers split mixed tenant and shared batches by scope. An unverified scoped membership fails with `TENANT_GUARD_REQUIRED`.

## Bare topic names

Export the `subscribe` and `subscribeBatch` wrappers returned by `realtime()` from `src/hooks.ws.js`. They return `FORBIDDEN` when a connection with a tenant requests a bare wire name, even with `authorizeWireSubscribe: false`. This includes subscriptions made through `platform.subscribe` that reach those hooks. Use a tenant-scoped stream for private data. For an intentionally common audience, declare [a shared surface](shared-surfaces.md) with `scope: 'shared'` and publish through `ctx.shared`. Its wire name begins with `@s/`.

If existing clients must keep bare names, set `allowUnscopedTopics: true` in `realtime()`. The hooks then receive `ctx.scope === 'unscoped'` for those requests. Restrict access to the specific legacy topics you intend to share. A bare name has no tenant isolation. The server logs migration guidance once per worker on denial.

## What you get

- **`ctx.tenantId`** - the connection's server-trusted tenant (or `null`). Available on every handler ctx; use it to scope your own database reads.
- **Automatic scoping** - inside a handler, `ctx.publish`, every `live.stream` / `live.room` subscribe, presence, cursors, `<export>.rooms()` enumeration, `live.multiplayer`, `live.smooth`, `live.doc` / `live.map` / `live.array`, `live.idempotent`, `live.lock`, `live.rateLimit`, and dynamic `live.derived` are all keyed by the tenant. You write your handlers exactly as before.
- **`ctx.tenant(otherId).publish(topic, event, data)`** - the explicit cross-tenant escape, for an admin or system handler that must publish into another tenant.
- **`live.tenant(id, config)`** - a server-side handle for code OUTSIDE a request handler. It validates the id, records optional application metadata, and its `.publish(topic, event, data)` targets that tenant's scope using the active server platform. Namespace isolation does not enforce fair-share budgets. The unsupported `quota` option throws `VALIDATION`; no adapter or extension automatically consumes this metadata. Configure real admission limits in the owning adapter, extension or application.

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

`TenantConfig` accepts only optional `metadata`, with optional `entitlement` (a 1-64 character `[a-zA-Z0-9_-]` attribution label) and `caps`. When `caps` is present, `windowMs` must be a positive safe integer in milliseconds. Optional `actions`, `bytes` (payload bytes), and `recipientDeliveries` (each fan-out recipient counts) declare per-window ceilings; `storedBytes` declares retained bytes independently of the window reset. Every ceiling is a non-negative safe integer: zero declares no allowance, omission declares no ceiling.

These are application policy metadata, not enforced limits: connect them explicitly to an admission implementation in your application or owning adapter/extensions configuration. No adapter or extension reads this registry automatically.

Registration rejects unknown fields, invalid values, non-plain objects, and accessor properties with `LiveError('VALIDATION', ...)`; a rejected update keeps the previous config. It copies and deeply freezes accepted metadata, so mutate neither the input nor `handle.config` to update a policy: call `live.tenant(id, newConfig)` again. Omit `config` to retrieve the existing handle state; `{}` replaces it with empty metadata. `null` and the removed `quota` field are invalid.

## What is NOT auto-scoped (by design)

A few surfaces have no per-connection tenant, so the framework cannot scope them for you - encode the tenant explicitly:

- **`live.cron`** fires on a schedule with no connection, so a cron handler has no `ctx.tenantId`. A cron that should target one tenant must publish to a tenant-scoped literal topic itself (e.g. `ctx.tenant(orgId).publish(...)` with the org you are iterating).
- **Static `live.derived` / `live.effect` / `live.aggregate`** (declared with a fixed source list, no args) are global watchers: they watch the source topics you name verbatim. Under tenancy a tenant's writes land on its own scoped wire topic, so a global static watcher does not fire on them. For per-tenant reactivity use a **dynamic** `live.derived((tenantId) => ['orders:' + tenantId], ...)` - the dynamic form resolves its sources per subscriber and is auto-scoped to the subscriber's tenant.
- **`ctx.signal(userId, ...)`**, **`live.push(...)`**, and **`live.notify(...)`** are NOT tenant-scoped (`ctx.signal` delivers under logical `__signal:<userId>`; `live.push` and `live.notify` are connection-less and key routes by bare `userId`, `sessionId`, or verbatim `topic`). Under tenancy, use **globally unique user and session ids** or encode each tenant and id as one string, for example `encodeURIComponent(JSON.stringify([tenantId, String(id)]))`. Keep encoded ids within the 256-character id limit and your wire topic budget.

  Use the same key for `ctx.signal` / `enableSignals`, `live.configurePush({ identify, sessionIdentify })`, [cluster registration](push.md#cluster-routing), and point-to-point targets. To erase encoded user routes, store the key as the upgrade user id or erase the encoded user id with the corresponding `tenantId` alongside the application's ordinary erasure. Pass an already-tenant-qualified wire topic for `{ topic }`.

> Length note: a tenant-scoped wire topic is `@t/<tenantId>/<your topic>`. The tenant id is capped at 64 chars to leave headroom, but app topics are not length-capped - a topic already near the adapter/bus 256-char limit plus the tenant prefix can exceed it and have that one tenant's cross-instance deltas dropped (no cross-tenant exposure; the single-tenant path is unaffected). Keep topic names well under ~180 chars if you use long tenant ids.

## Wire-subscribe authorization (why a guessable prefix is still safe)

Document, Smooth room and cell subscriptions keep the protocol prefix when passed to the gate. For example, the gate receives `__crdt:board` and `ctx.wireTopic` carries `__crdt:@t/acme/board`. Update any gate that compared the first argument after the socket to the complete wire name. Use `ctx.wireTopic` for that comparison or match the logical name.

A tenant-scoped stream topic is `@t/<tenantId>/<topic>`, and the tenant id is a plain slug - so the wire topic is guessable. That is safe because realtime authorizes subscriptions in the **stream RPC** (the guard, the tenant scoping, `enumerable` predicates - all run there, and only then is the socket subscribed), and it requires the adapter's **strict** wire policy.

A client's raw WebSocket subscribe frame is honored only when the server already granted that exact topic **and** any application `subscribe` / `subscribeBatch` hook allows it. A permissive hybrid hook therefore cannot replace realtime's tenant or room grant. Once armed, a client cannot subscribe directly to `@t/<otherTenant>/<topic>` (or a private room's data topic it never joined through a guarded RPC) and receive its fan-out - the raw frame is denied.

This is on by default when you export `realtime()` (or a room's `.hooks`) and needs no configuration. realtime's own client never sends a raw subscribe frame for a stream topic (it attaches server-resolved topics without one), so there is no behavior change and no extra wire traffic. The same gate protects **room guards** and any per-topic authorization, not just tenancy.

## Arm strict mode before accepting connections

Export `init` from `realtime()` or a room's `.hooks`. Startup fails when the adapter cannot confirm strict support. A worker can already accept connections while a custom `init` awaits setup. Call `await hooks.init(ctx)` before any other await, or export `open` from the same hook set.

If `init` runs with clients already connected and neither `init`, `open`, nor `subscribe` had enabled strict mode yet, Realtime reports `wire-subscribe.late-init` once for that worker and asks the adapter to reconnect those clients. Supported adapters send a reconnect notice and close the connections with code `1001`. Clients can then reconnect under the new policy.

| Without `init` | When strict mode starts |
| --- | --- |
| `open` | As connections open. |
| `subscribe`, `subscribeBatch` | On the first attempt. That attempt also needs a grant, even for an app's own `platform.subscribe`. |
| `message`, `handleRpc` | When invoked. |

Until then a custom resume hook can receive topics without filtering. A previously accepted raw subscription can remain active. If a hook cannot confirm strict mode on an unarmed socket, it closes with `1011` and emits `wire-subscribe.unavailable` once per platform owner or socket.

Only use `realtime({ authorizeWireSubscribe: false })` if your application authorizes every raw adapter subscription initiated by a client.

## Hook detection in development

Vite recognizes direct Realtime exports, the [room hooks shortcut](rooms.md#room-hooks-shortcut) and custom `init` forwarding `ctx` or `{ platform }` before asynchronous setup. If setup has to run first, also export `open`, `subscribe` or `subscribeBatch` from the same set. Use `open` for protection as soon as the connection opens.

An `open(ws, ctx)` wrapper can unpack `const { platform } = ctx`. Call `pushHooks.open(ws, ctx)` or the hook set's `open(ws, ctx)` unconditionally before the first suspension. Indirection through another module, conditions and other custom wiring can produce an unverified-hook warning even if the app arms correctly.
