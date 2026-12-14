# Server-initiated push

`live.push({ userId }, event, data, options?)` sends a server-initiated request to a connected user and awaits the reply. Routes through a per-instance userId -> WebSocket registry maintained by a small pair of hooks.

> **Authorize each target on the server.** `live.push` and `live.notify` match the supplied `userId`, `sessionId` or `topic` verbatim. `live.tenant` cannot scope them automatically because there is no calling connection.
>
> Use globally unique user and session IDs, or encode the tenant in both `configurePush({ identify, sessionIdentify })` and the call site. A second registration replaces the first route for that key. In development a one-time warning flags a move to a different tenant, even when a globally identified user switches tenants.
>
> If a client supplies part of a target, read the [target authorization example](#trust-model-targetuserid-is-whatever-the-caller-passes) before deploying.

## Register connections

The [standard hooks](manual-setup.md#step-3-create-the-websocket-hooks-file) from `realtime()` maintain this registry automatically. Only wire the following hooks by hand if your app does not use `realtime()`.

```js
// hooks.ws.js - wire the registry once
import { pushHooks } from 'svelte-realtime/server';

export const open = pushHooks.open;
export const close = pushHooks.close;
```

## Send a request

```js
// Anywhere on the server (admin RPC, cron, webhook receiver, etc.)
import { live } from 'svelte-realtime/server';

const reply = await live.push(
  { userId: 'u-123' },
  'confirm-delete',
  { itemId: 42 },
  { timeoutMs: 30_000 }
);
if (reply.confirmed) await actuallyDelete(42);
```

```svelte
<!-- Client: register handlers per event -->
<script>
  import { onPush } from 'svelte-realtime/client';

  onPush('confirm-delete', async ({ itemId }) => {
    return { confirmed: confirm(`Delete item ${itemId}?`) };
  });
</script>
```

The default identifier reads `ws.getUserData()?.user_id ?? ws.getUserData()?.userId`. Override for custom userData shapes:

```js
import { live } from 'svelte-realtime/server';
live.configurePush({ identify: (ws) => ws.getUserData()?.account?.id });
```

Rejects with a typed `LiveError` so callers can discriminate via `err.code` instead of string-matching `err.message`:

| `err.code`    | When                                                                                          |
| ------------- | --------------------------------------------------------------------------------------------- |
| `VALIDATION`  | Bad target / event / options / `timeoutMs` (caught at the call site, before any wire I/O).   |
| `NOT_FOUND`   | No connection registered for the userId (and no `remoteRegistry` is configured).             |
| `TIMEOUT`     | Recipient did not reply within `timeoutMs` (default 5000ms).                                  |

```js
import { live, LiveError } from 'svelte-realtime/server';

try {
  const reply = await live.push({ userId }, 'confirm-delete', { itemId }, { timeoutMs: 8000 });
  // ...use reply...
} catch (err) {
  if (err instanceof LiveError) {
    switch (err.code) {
      case 'NOT_FOUND': /* user has no active connection */ break;
      case 'TIMEOUT':   /* recipient saw the prompt but didn't respond */ break;
      case 'VALIDATION': /* bad arguments - programmer error, surface in dev only */ break;
    }
  }
  // Anything else is either a recipient-thrown handler error (caller-defined
  // shape) or `Error('connection closed')` from the adapter - those pass
  // through unchanged.
}
```

Message text on the wrapped `TIMEOUT` is preserved verbatim from the underlying primitive (`'request timed out'`), so existing substring-matching callers keep working while they migrate to the structured `err.code`.

Multi-device users see most-recent-connection-wins routing within each instance, and cluster-wide most-recent-wins via the registry's Redis hash when cluster routing is configured (see [Cluster routing](#cluster-routing) below).

Older connections still receive topic publishes via their own subscriptions; only push routing flips. Anonymous connections (identify returning null/undefined) are silently skipped at registration so they cannot be push targets.

## Routing by session

Target a specific session instead of a user with `{ sessionId }`. The session id is read off the socket by `sessionIdentify`, defaulting to `ws.getUserData()?.session_id ?? ws.getUserData()?.sessionId`:
<!-- doc-code: ambient names="live" -->
```js
live.configurePush({ sessionIdentify: (ws) => ws.getUserData()?.sid });

// Reach the exact session, not "whichever device this user last opened":
await live.push({ sessionId: 'sess-abc' }, 'reauth-required', { reason: 'token-rotated' });
live.notify({ sessionId: 'sess-abc' }, 'tab:focus', {});
```

A push/notify target names exactly one of `{ userId }`, `{ sessionId }`, or `{ topic }`.

The userId and sessionId registries are independent: one connection can register under both, either, or neither, and the same `pushHooks.open` / `pushHooks.close` maintain both.

Session routing is **resume-aware** by the same last-write-wins lifecycle as userId - a session that reconnects with the same id flips the target to its live socket, so a push always reaches the session's current connection. `NOT_FOUND` is thrown when no connection is registered for the sessionId.

For cluster session routing, use a remote registry that implements `requestSession` and registers session keys. With the extensions string-key registry, set `sessionIdentify` to register each session. `live.push({ sessionId })` reaches the session on its owning instance. If cluster session routing is absent, session targets use local entries.

**Broadcast to a topic.** `live.push({ topic }, event, data)` fans a request out to **every** subscriber of the topic and aggregates the replies - the request/reply analog of `publish`:
<!-- doc-code: ambient names="live" -->
```js
const { replies, errors, count, delivered } = await live.push({ topic: 'room:42' }, 'ping', {});
// replies: [...successful replies]   errors: [{ message }]   count: total subscribers   delivered: replies.length
live.notify({ topic: 'room:42' }, 'tab:refresh', {}); // fire-and-forget broadcast
```

Choose exactly one target (`{ userId }`, `{ sessionId }` or `{ topic }`). A subscriber timeout or error appears in `errors`. Other subscribers can still succeed.

A topic broadcast reaches this worker's subscribers by default. To reach every instance and aggregate the responses, set `platform.topicBroadcast = createTopicBroadcast(redis)` using `svelte-adapter-uws-extensions/redis/topic-broadcast`.

> Unlike `ctx.publish`, a connection-less `live.push({ topic })` / `live.notify({ topic })` has no `ctx` and so does **not** auto-apply tenant scoping - the topic is used verbatim. A multi-tenant caller must pass an already-tenant-qualified topic (the same contract as publishing from `live.cron`).

`onPush(event, handler)` multiplexes multiple events over the adapter's single `onRequest` channel. Returning a value sends it as the reply; throwing rejects the server-side promise. Returns an unsubscribe function.

## Trust model: target.userId is whatever the caller passes

`live.push` and `live.notify` are **server-trust primitives** whose `userId` and `sessionId` registries are keyed by bare id (not auto-scoped by `live.tenant`). Calling `live.push({ userId: someId }, event, data)` delivers `event` to whichever connection is registered under `someId`, full stop.

Under multi-tenancy, ids must be globally unique or tenant-encoded via `configurePush({ identify, sessionIdentify })` (an app-side check like `sameTenant` only prevents cross-tenant delivery when ids cannot collide across tenants). The framework does NOT check that the server context invoking the push is allowed to address that user. It cannot - your authorization model lives outside the framework.

This matters most when a message handler interpolates a wire-supplied target:
<!-- doc-code: ambient names="live" -->
```js
// BUG: `msg.to` is client-controlled. Any authenticated user can push
// arbitrary events to any other user - including admins, including
// users in other tenants.
export const dm = live(async (ctx, msg) => {
  await live.notify({ userId: msg.to }, 'message', {
    from: ctx.user.id,
    text: msg.text
  });
});
```

The exploit shape is one line of client code: `dm.invoke({ to: 'admin-1', text: 'fake admin notification' })`. The fix is a tiny ownership check at the handler boundary - keep it generic and reuse it everywhere the handler routes to a `userId` from the wire:

```js
import { live, LiveError } from 'svelte-realtime/server';

function mustOwnUser(ctx, targetUserId) {
  if (ctx.user?.id === targetUserId) return;        // self-targeted (allowed)
  if (ctx.user?.role === 'admin') return;           // admins can address anyone
  if (sameTenant(ctx.user, targetUserId)) return;   // tenant peers
  throw new LiveError('FORBIDDEN', 'You cannot push to that user');
}

export const dm = live(async (ctx, msg) => {
  mustOwnUser(ctx, msg.to); // <-- decision lives here, not in live.push
  await live.notify({ userId: msg.to }, 'message', {
    from: ctx.user.id,
    text: msg.text
  });
});
```

The rule of thumb: every `userId` you hand to `live.push` / `live.notify` must come from a value the **server** trusts. Safe sources:

- `ctx.user.id` - you put it there in `upgrade()`; the framework guarantees provenance.
- A database row your server just looked up (the DB is server-trusted).
- A cron job's iteration target (cron payloads are server-authored).
- A webhook payload **after** you've verified the source and confirmed it's allowed to address that userId. The userId field of an unverified third-party webhook is just another wire value.

Unsafe sources without an ownership check:

- `msg.targetUserId`, `payload.to`, `args.recipient` - any field that arrived on the WebSocket wire.
- `searchParams.get('user')` on a webhook endpoint - same shape, different transport.
- A row id chosen by a client even if you fetched the row server-side - the row is trusted, but the choice of WHICH row to fetch was not.

Realtime treats the target as an instruction, not as proof of permission. Deciding who may send is your handler's job.

## Fire-and-forget: `live.notify`

For server-initiated events where you don't need a reply - progress notifications, "upload complete" pings, "new message available" hints, cron-driven price ticks fanned out to many users - use `live.notify(target, event, data)` instead of `live.push`:
<!-- doc-code: ambient names="live" -->
```js
// Inside an upload completion handler:
live.notify({ userId: upload.userId }, 'upload:complete', { id: upload.id });
// Returns Promise<void> immediately. No await needed.
// If the user is offline, silently drops - they'll see the result on next page load.
```

The wire path is identical to `live.push`: the client's `onPush(event, handler)` still fires for the event. The difference is caller-side - `live.notify` returns immediately without waiting for the handler's return value, and it never rejects in normal operation (offline user, timeout, client handler error - all silent). Validation throws synchronously for programming errors (bad target, empty event name) so those still surface loud at the call site.

**Don't use `live.push({ timeoutMs: 0 })` for fire-and-forget.** It throws synchronously since `timeoutMs` must be positive. Wrapping the throw in `.catch(() => {})` silently swallows it - the push never fires, the recipient never sees anything. Use `live.notify` instead.

## Cluster routing

For multi-instance deploys, configure the `svelte-adapter-uws-extensions` connection registry in string-key mode with `identify` and optional `sessionIdentify`. Use the same globally unique or tenant-encoded strings for registry registration and Realtime targets. The extension's `identifyIdentity` mode takes `{ tenantId, userId }` objects and is incompatible with `live.configurePush({ remoteRegistry })`. Set up the registry in `init({ platform })` before the first `upgrade` / `open`:

```js
// hooks.ws.js
import { live, realtime } from 'svelte-realtime/server';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createConnectionRegistry } from 'svelte-adapter-uws-extensions/redis/registry';

const redis = createRedisClient({ url: process.env.REDIS_URL });
const registry = createConnectionRegistry(redis, {
  identify: (ws) => ws.getUserData()?.userId
});

const hooks = realtime();
export const { message, unsubscribe, shutdown } = hooks;
export function init(ctx) { live.configurePush({ remoteRegistry: registry }); return hooks.init(ctx); }

// Wire the registry's own connection hooks (NOT pushHooks.* in this mode --
// the registry tracks ownership in Redis and short-circuits same-instance
// requests internally).
export const open = registry.hooks.open;
export const close = registry.hooks.close;
```

Lookup order inside `live.push`:

1. **Remote registry** - when configured via `live.configurePush({ remoteRegistry })`, it owns routing. The extensions registry looks up the owning instance in Redis, then calls `platform.request` locally or forwards on the owning instance's push channel.
2. **Local registry** - the per-instance Map populated by `pushHooks.open` / `pushHooks.close`. Realtime uses it when cluster routing is absent for that target or the remote registry reports the connection offline.

Errors with a remote registry come from the registry layer: typically an offline rejection when the user has no active connection cluster-wide, a timeout when routing succeeded but the client did not reply within `timeoutMs`, or a propagated handler error from the receiving instance.

The realtime layer translates "timed out" rejections from either path into `LiveError('TIMEOUT')` so callers see the same code regardless of whether the timeout originated in the local adapter primitive or the remote registry; offline / handler-error shapes pass through unchanged so the caller can distinguish them.

The registry-only setup already handles same-instance requests. If you also wire `pushHooks.*`, configure both registries with the same keys so local fallback can cover a brief registration propagation delay.

Without a registry, an unknown user ID throws `LiveError('NOT_FOUND')`.
