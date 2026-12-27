# Server-initiated push

`live.push({ userId }, event, data, options?)` sends a server-initiated request to a connected user and awaits the reply. Routes through a userId -> WebSocket registry that each worker keeps, maintained by a small pair of hooks. With several [workers](clustering.md#what-each-worker-keeps-for-itself) or servers it needs [cluster routing](#cluster-routing).

> **Authorize each target on the server.** `live.push` and `live.notify` use the exact `userId`, `sessionId` or `topic` you supply. They have no calling connection from which `live.tenant` could infer a tenant.
>
> If a client supplies part of a target, read the [target authorization example](#trust-model-targetuserid-is-whatever-the-caller-passes) before deploying.

Use globally unique user and session IDs, or encode the tenant in both `configurePush({ identify, sessionIdentify })` and the target.

Registering a key again replaces its route. Development builds warn once when a key moves to another tenant, even if a globally identified user simply switches tenants.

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
<!-- src/routes/+layout.svelte: register handlers per event -->
<script>
  import { onPush } from 'svelte-realtime/client';
  let { children } = $props();

  $effect(() => onPush('confirm-delete', ({ itemId }) => {
    return { confirmed: confirm(`Delete item ${itemId}?`) };
  }));
</script>

{@render children()}
```

**Register every handler in every tab**, for example in the root layout. A push to a `userId` or `sessionId` goes only to the newest connection. If that tab never called `onPush`, it drops the request without a reply: `live.push` rejects with `TIMEOUT` and `live.notify` is lost, even if an older tab has the handler. A tab with handlers for other events only answers at once with an error that names the missing event. To reach every open tab, publish to a per-user topic.

The default identifier reads `ws.getUserData()?.user_id ?? ws.getUserData()?.userId`. [Which ids work](#which-ids-work) says what it may contain. Override for custom userData shapes:

```js
import { live } from 'svelte-realtime/server';
live.configurePush({ identify: (ws) => ws.getUserData()?.account?.id });
```

Rejects with a typed `LiveError` so callers can discriminate via `err.code` instead of string-matching `err.message`:

| `err.code`    | When                                                                                          |
| ------------- | --------------------------------------------------------------------------------------------- |
| `VALIDATION`  | Bad target / event / options / `timeoutMs` (caught at the call site, before any wire I/O).   |
| `NOT_FOUND`   | No connection registered for the userId (and no `remoteRegistry` is configured).             |
| `TIMEOUT`     | Recipient did not reply within `timeoutMs` (default 5000ms), or its newest tab has no `onPush` handler at all. |

```js
import { live, LiveError } from 'svelte-realtime/server';

try {
  const reply = await live.push({ userId }, 'confirm-delete', { itemId }, { timeoutMs: 8000 });
  // ...use reply...
} catch (err) {
  if (err instanceof LiveError) {
    switch (err.code) {
      case 'NOT_FOUND': /* user has no active connection */ break;
      case 'TIMEOUT':   /* no answer in time, or the newest tab has no onPush handler */ break;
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

When the newest connection closes on this instance, the next newest open connection for that `userId` takes over automatically. Note that an older connection can already be dead on the network before the adapter closes it (default `idleTimeout` is 120 seconds); if the newer tab closes during that window, `live.push` targets the dead older connection and rejects with `TIMEOUT` instead of `NOT_FOUND`.

Older connections still receive topic publishes via their own subscriptions; only push routing flips. Anonymous connections (identify returning null/undefined) are silently skipped at registration so they cannot be push targets.

## Which ids work

`live.push`, `live.revoke` and `live.forget` compare user and session ids as text. This is how the id of a connection is registered:

| Id in the user data | Registered as |
| --- | --- |
| Number or bigint: `42`, `42n`, `0` | `'42'`, `'42'`, `'0'` |
| Bytes, such as a `Buffer` or `Uint8Array` of up to 64 bytes | Lowercase hex: `'0a1b'` |
| Object with its own `toString()`, such as a Mongo `ObjectId` | What `toString()` returns |
| `null`, `undefined`, `''` or `false` | No id. If both spellings are there, such as `user_id` and `userId`, the other one counts. Without either the connection is anonymous. |

Targets are strings: `live.push({ userId: String(user.id) }, ...)`. The number `5` and the string `'5'` are the same user, so keep numeric ids and text handles apart yourself if your app stores both in one field. Return a string or bigint for ids above 2^53, because JavaScript numbers lose digits there.

An id can have at most 256 characters and no control character, double quote or backslash. A connection with another id, such as `CORP\alice`, is closed with code 1008, because nobody could reach, revoke or erase it. The client does not retry this code. `hooks.open` and `pushHooks.open` throw, so code after them in your own `open` hook does not run. The server reports [`push.identity.refused`](errors.md#diagnostic-push.identity.refused) with the field and the rule, not the id. Map such ids in `upgrade()` or with `identify`.

A [connection registry](#cluster-routing) reads the id itself. Convert bytes and objects to text in its `identify` and `sessionIdentify`. `svelte-adapter-uws-extensions` releases after `0.6.0-next.66` take numbers and bigints as they are. Convert those too with an older release: `id || id === 0 ? String(id) : null`.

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

Session routing is **resume-aware** by the same most-recent-open-connection lifecycle as userId - a session that opens another tab or reconnects with the same id routes to the newest socket, and when that socket closes the next newest open socket for that session takes over. `NOT_FOUND` is thrown only when no open connection remains for the sessionId. Give every signed-in user their own session id: when two users share one, a push can reach a tab of either.

To reach a session on another instance with `live.push({ sessionId })`, use a remote registry that registers session keys and implements `requestSession`. The extensions string-key registry registers those keys when you supply `sessionIdentify`.

Without cluster routing for sessions, Realtime looks up the session locally.

**Broadcast to a topic.** `live.push({ topic }, event, data)` fans a request out to **every** subscriber of the topic and aggregates the replies - the request/reply analog of `publish`:
<!-- doc-code: ambient names="live" -->
```js
const { replies, errors, count, delivered } = await live.push({ topic: 'room:42' }, 'ping', {});
// replies: [...successful replies]   errors: [{ message }]   count: total subscribers   delivered: replies.length
live.notify({ topic: 'room:42' }, 'tab:refresh', {}); // fire-and-forget broadcast
```

Choose exactly one target (`{ userId }`, `{ sessionId }` or `{ topic }`). A subscriber timeout or error appears in `errors`. Other subscribers can still succeed.

A topic broadcast reaches this worker's subscribers by default. To reach subscribers across workers, set `platform.topicBroadcast = createTopicBroadcast(redis)` on each worker using `svelte-adapter-uws-extensions/redis/topic-broadcast`.

Assign the coordinator before `hooks.init(ctx)` or, with [manual hooks](redis.md#manual-wiring), before `setCronPlatform(platform)`. Realtime starts the Redis subscription at that point. It also checks once on the next event loop turn for a coordinator assigned immediately after either call returns. If you attach it later, the next `hooks.open` or `pushHooks.open` starts it.

Redis subscribes asynchronously. A worker can miss broadcasts sent before Redis accepts its subscription. Once subscribed, it can receive `live.notify` and answer `live.push` without ever sending either one.

Each configured worker uses one extra Redis connection and sends a periodic heartbeat, even if it only receives broadcasts. Call `await coordinator.destroy()` when replacing the coordinator or shutting down the worker. A worker that dies without it stays listed for three heartbeats, 30 seconds by default. Until then `live.push({ topic })` waits for its answer up to the timeout.

> **Qualify topics with the tenant before sending.** Like publishes from `live.cron`, `live.push({ topic })` and `live.notify({ topic })` use the topic verbatim. They lack the `ctx` that lets `ctx.publish` apply tenant scoping automatically.

`onPush(event, handler)` multiplexes multiple events over the adapter's single `onRequest` channel. Returning a value sends it as the reply; throwing rejects the server-side promise. Returns an unsubscribe function.

## Trust model: target.userId is whatever the caller passes

The registries use bare `userId` and `sessionId` keys. For example, `live.push({ userId: someId }, event, data)` sends `event` to the connection registered under `someId`. Your handler decides whether the caller can reach that user.

`live.tenant` doesn't scope these keys. Even a check like `sameTenant` can only prevent cross-tenant delivery if IDs cannot collide. Use globally unique IDs or include the tenant in the keys returned by `configurePush({ identify, sessionIdentify })`.

In this example, the client chooses the recipient and the handler skips the permission check.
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

A client could send `dm.invoke({ to: 'admin-1', text: 'fake admin notification' })`. Check ownership before forwarding the message. Reuse that check in every handler that accepts a `userId` from the client.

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

Use `live.notify(target, event, data)` when the server needs no reply. Examples include progress updates, "upload complete" and "new message available" notifications, and price ticks sent to many users by a cron job.
<!-- doc-code: ambient names="live" -->
```js
// Inside an upload completion handler:
live.notify({ userId: upload.userId }, 'upload:complete', { id: upload.id });
// Returns Promise<void> immediately. No await needed.
// If the user is offline, silently drops - they'll see the result on next page load.
```

The client receives the event through the same `onPush(event, handler)` it uses for `live.push`. On the server, `live.notify` returns immediately. Offline users, timeouts and client handler errors are silent. Invalid targets and empty event names throw synchronously.

**A zero timeout prevents delivery.** `live.push` requires a positive finite `timeoutMs`. Passing `{ timeoutMs: 0 }` as the options argument rejects the promise with `VALIDATION` before sending anything.

Calling `live.push({ timeoutMs: 0 })` also fails because it lacks a valid target and event. Adding `.catch(() => {})` only hides the rejection. Use `live.notify` for fire-and-forget delivery.

## Cluster routing

In `init({ platform })`, set up the `svelte-adapter-uws-extensions` connection registry before the first `upgrade` or `open`.

Use string keys with `identify` and optionally `sessionIdentify`. Register the same globally unique or tenant-encoded strings you use as Realtime targets. The extension's `identifyIdentity` mode uses `{ tenantId, userId }` objects, which `live.configurePush({ remoteRegistry })` cannot accept.

```js
// hooks.ws.js
import { live, realtime } from 'svelte-realtime/server';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createConnectionRegistry } from 'svelte-adapter-uws-extensions/redis/registry';

const redis = createRedisClient({ url: process.env.REDIS_URL });
const registry = createConnectionRegistry(redis, { identify: (ws) => ws.getUserData()?.userId });

const hooks = realtime();
export const { message, unsubscribe, shutdown } = hooks;
export function init(ctx) {
  live.configurePush({ remoteRegistry: registry });
  return hooks.init(ctx);
}
export async function open(ws, ctx) {
  hooks.open(ws, ctx);
  await registry.hooks.open(ws, ctx);
}
export async function close(ws, ctx) {
  try { hooks.close(ws, ctx); } finally { await registry.hooks.close(ws, ctx); }
}
```

Other instances reach only connections passed to `registry.hooks.open`. On a push or notification to an offline user or session, a worker with connected users and an empty registry checks again ten seconds later. If the registry is still empty and users are still connected, the worker logs [`deployment.workers.unshared`](errors.md#diagnostic-deployment.workers.unshared) with the reason `push-hooks`. An app whose `identify` leaves out guests on purpose can ignore it, because a worker that has only guests at the moment looks the same. Keep Realtime's own `open` and `close` as well: without them, `live.revoke` closes nothing, and closed tabs stay in rooms.

`live.push` looks up user and session targets in this order.

1. With `live.configurePush({ remoteRegistry })`, the extensions registry finds the owner in Redis. It calls `platform.request` locally or forwards the request on the owning instance's push channel.
2. If the registry reports the connection offline or has no routing for that target, Realtime checks the local map that its own `open` and `close` hooks maintain.

Errors with a remote registry come from the registry layer: typically an offline rejection when the user has no active connection cluster-wide, a timeout when routing succeeded but the client did not reply within `timeoutMs`, or a propagated handler error from the receiving instance.

The realtime layer translates "timed out" rejections from either path into `LiveError('TIMEOUT')` so callers see the same code regardless of whether the timeout originated in the local adapter primitive or the remote registry; offline / handler-error shapes pass through unchanged so the caller can distinguish them.

The registry already handles same-instance requests. Realtime's `open` and `close` keep the local map too. Configure both with the same keys, so the local map can cover a brief registration propagation delay.

Without a registry, an unknown user ID throws `LiveError('NOT_FOUND')`.
