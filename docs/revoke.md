# Disconnecting live connections

Authorize `live.revoke` on the server and choose the connections to close.

| Target | Connections |
| --- | --- |
| `{ userId, tenantId }` | All tabs and devices for that user in the tenant |
| `{ sessionId, tenantId }` | One session in the tenant |
| `{ tenantId }` | Everyone in the tenant |

**Leaving out `tenantId` on a user or session target matches across tenants.**

To close Alice's other sessions in Acme and keep the current one open, call `await live.revoke({ userId: 'alice', tenantId: 'acme' }, { reason: 'replaced', excludeSessionId: 'current' })`.

The client receives close code 4403 and one of `session_revoked`, `user_banned`, `tenant_suspended`, `replaced` or `policy`. The default is `tenant_suspended` for a tenant target and `session_revoked` otherwise. The adapter stops automatic reconnects and the client `revoked` store reports the code and reason.

Invalidate credentials separately before calling this method. A page reload or pending handshake can still open a connection. Check credentials on upgrade and again at open when they may have changed.

Export `init`, `open`, `close` and `shutdown` from the same `realtime()` instance. Registration uses the push extractors (`user_id` or `userId`, and `session_id` or `sessionId`) and your tenant resolver.

For other fields such as `id`, configure `live.configurePush({ identify: ws => ws.getUserData().id })`. Keep those lookups stable for the connection lifetime. After `live.forget()` removes indexed identities, a later revoke looks up only the necessary fields on still-open sockets.

IDs are compared as text, so revoke user 42 with `{ userId: '42' }`. [Which ids work](push.md#which-ids-work) lists the accepted values. A connection with any other ID is closed with code 1008 when it opens.

Unresolvable identities cannot match. At `MAX_PUSH_REGISTRY` tracked connections the server warns once and closes every further identified connection with code 1013 until others close, because it could not revoke a connection it does not track.

Workers sharing `platform.processId` receive commands over a process-local channel after `init` or `open`. Export `init` even on workers without clients. For separate processes configure `realtime({ revocation: { transport } })` everywhere.

The application topic bus does not carry these private commands. Use a trusted, server-only transport whose `publish(command)` broadcasts the full command to peers and whose `subscribe(receive)` calls `receive(command)` on delivery. Return an unsubscribe function or a promise for it.

Initialization waits for that promise. Calling `live.configureRevocation({ transport })` directly replaces the listener immediately, and passing `null` clears it.

The result is `{ closed, relayed, reason }`. Only local closes count toward `closed`. A successful transport publish sets `relayed` to `true` even if a peer never receives the command. If the publish fails, the call rejects after the local closes.

Delivery is not durable. Each worker remembers the last 4,096 command IDs and can no longer detect a replay once it evicts an ID.

## Several servers

A server that is reconnecting when the command is published keeps its connections open. If every tab has to close, use `createRevocation` from `svelte-adapter-uws-extensions/redis/revocation`. It stores each command in Redis until every worker has processed it.

| | `live.revoke` | `createRevocation` |
| --- | --- | --- |
| Targets | User, session or tenant | One identity per connection, taken from the user data |
| Stay connected | `excludeSessionId` | `keep`, a socket on this worker |
| Workers of one server | Built in | Through Redis, each with its own `workerId` |
| Other servers | Through your transport, once and without a retry | Through Redis, also after a lost connection |
| Connection that opens just after the command | Check the credentials at open | Refused if its upgrade had begun before. End the session in your store first: a later upgrade is only as strict as your `upgrade` hook. Versions up to `0.6.0-next.66` refuse the user for `windowMs` |

```js
// src/lib/server/revocations.js
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createRevocation } from 'svelte-adapter-uws-extensions/redis/revocation';
import { workerNumber } from '#lib/server/worker-number.js';

export let revocations;

/** Called by `init`. */
export function startRevocations(workerData) {
  const server = process.env.REVOCATION_SERVER_ID; // unique, and the same after a restart
  if (!server) throw new Error('Set REVOCATION_SERVER_ID');

  revocations = createRevocation(createRedisClient(), {
    key: (user) => (user.userId ?? user.id)?.toString(),
    workerId: server + '-' + workerNumber(workerData),
    secret: Buffer.from(process.env.REVOCATION_KEY, 'base64') // the same 32 or more random bytes everywhere
  });
  return revocations;
}
```

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
import { startRevocations } from '#lib/server/revocations.js';
import { findUser } from '#lib/server/sessions.js';

const hooks = realtime();
export const { message, unsubscribe } = hooks;

let registry, started;
const starting = new Promise((resolve) => { started = resolve; });

export async function init(ctx) {
  await hooks.init(ctx);
  registry = startRevocations(ctx.workerData);
  started();
  await registry.ready();
}

export async function upgrade({ cookies }) {
  await starting;
  await registry.ready();
  return (await findUser(cookies.session)) || false;
}

export function open(ws, ctx) {
  if (registry.hooks.open(ws)) return hooks.open(ws, ctx);
}

export async function close(ws, ctx) {
  await hooks.close(ws, ctx);
  registry.hooks.close(ws, ctx);
}

export async function shutdown(ctx) {
  await hooks.shutdown(ctx);
  await registry?.destroy();
}
```

- `workerNumber` is the function from [clustering](clustering.md#a-number-for-each-worker). Two workers with the same `workerId` replace each other: the older one closes its connections and refuses every later ban.
- The adapter accepts connections before `init` has finished. While the registry is not ready, also during a Redis outage, `open` would close a signed-in connection with 4403, and the client does not try again after that. A failed `upgrade` is retried.
- `key` reads the user data that `upgrade` returns. A connection without an ID there stays open, whatever you revoke. Name your own field if it is neither `userId` nor `id`.

Then call `await revocations.revoke(String(userId), { reason: 'user_banned' })`. If user IDs are unique only within a tenant, put the tenant into `key` too.

The two do not know of each other, and both close with 4403. An app may use both, for example `live.revoke` to sign out one session and `createRevocation` for a ban. See [Redis identity revocation](https://github.com/lanteanio/svelte-adapter-uws-extensions/blob/dev/docs/redis-revocation.md) for all options. `svelte-adapter-uws/plugins/revocation` exports a function of the same name that reaches only its own worker.
