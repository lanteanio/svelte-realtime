# Delivery authorization

Stream guards and loaders decide who may subscribe. They run once, at
subscribe time. When access can change while a subscription is open (a role
is demoted, an assignment is removed, a session is revoked), configure
`realtime({ authorizeDelivery })`: the policy runs again for every outbound
message to every recipient (RPC, upload and protocol responses excepted, see
below) and can stop delivery to a connection that lost access.

This option requires an adapter with `platform.authorizeDelivery`.
When the capability is missing, the `init` hook throws and
the server does not start, so a version mismatch cannot silently drop the
check. Export `init`, or at least `open`, from the same `realtime()` call:
without `init` the policy is installed by the first connection's `open` hook.
If it cannot be installed, every connection is closed with 1011 and a
`delivery-authorization.unavailable` error is logged once. When neither
`init` nor `open` is exported, the first connection to reach realtime's
`message`, `unsubscribe` or `close` hook installs the policy. That connection
was open before any policy existed and may already have received unchecked
frames; it is served, and a `delivery-authorization.unguarded` error is logged
once. Every frame after the install is checked. Frames the adapter sends to a connection before
its first realtime hook (for example after a client subscribe frame) are
checked only once the policy is installed, and without `init` the strict
wire-subscribe check is armed at that point too: export `init`.

The adapter runs one policy per worker, and the hooks the adapter runs
decide which one. The first `realtime()` call whose `init`, `open`,
`message`, `unsubscribe` or `close` hook runs becomes active; when the hooks of
another call with a different policy run, that call takes over and the
replaced one is retired for good, with one `delivery-authorization.replaced`
warning. Hooks of a retired call never take back over: `init` throws, and the
other hooks close their connection with 1011 and log
`delivery-authorization.stale` once. A dev reload of `hooks.ws` therefore
installs the bridge again on the new platform the dev server hands the new
hooks, and switches to the new policy when
`deliveryAuthorizationOptions` are unchanged and the server runtime remains a
single module instance (the dev server closes the old connections and runs only
the new hooks), and a `realtime()` call whose hooks are never mounted changes
nothing. Calls with the same function and equal options are one policy. The
adapter's bounds are fixed once installed: hooks of a call with different
`deliveryAuthorizationOptions` throw in `init` and close connections with 1011
elsewhere.
Without the option, nothing changes: subscription admission and native
delivery behave as before.

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
// A Set of session IDs and a Map of event ID to a Set of user IDs, in memory.
import { revokedSessions, scannersOf } from '#lib/server/access.js';

export const { open, close, message, unsubscribe, init, shutdown } = realtime({
  authorizeDelivery(ctx, delivery) {
    // Read current state; never trust what was true at subscribe time.
    if (!ctx.user?.sessionId || revokedSessions.has(ctx.user.sessionId)) return false;
    if (delivery.kind === 'request') return false;
    if (delivery.rpc === 'checkin/scans') {
      const [eventId] = delivery.args;
      return scannersOf.get(eventId)?.has(ctx.user.id) === true;
    }
    return delivery.topic === 'announcements';
  }
});
```

Answer from memory and without `await`. The policy runs for every message to
every recipient: one publish to 1,000 subscribers is 1,000 calls. Apply every
change of the access state on each worker.

Load that state with a top-level `await` in its module. The server accepts
connections only after the modules that `hooks.ws` imports have loaded. The
`init` hook is too late: the adapter calls it when the server already listens,
and with an empty `revokedSessions` a revoked session passes.

<!-- doc-code: ambient names="db" -->
```js
// src/lib/server/access.js
import { building } from '$app/environment';

export const revokedSessions = new Set(building ? [] : await db.sessions.revokedIds());
export const scannersOf = new Map(building ? [] : await db.scanners.byEvent());
```

A policy may also return a promise. This is the expensive way: here each message
costs one query per recipient, and [later messages to that connection
wait](#answers-and-closes) until it is answered.

<!-- doc-code: ambient names="db" -->
```js
import { realtime } from 'svelte-realtime/server';

const hooks = realtime({
  async authorizeDelivery(ctx, delivery) {
    if (delivery.rpc !== 'checkin/scans') return false;
    const [eventId] = delivery.args;
    return db.scanners.isAssigned(ctx.user.id, eventId);
  }
});
```

## What the policy receives

The callback receives the connection's live context (`ctx.user`, `ctx.ws`,
`ctx.tenantId`, and `ctx.platform`, which is the worker's platform rather than a
per-request view) and a frozen descriptor:

| Field | Meaning |
| --- | --- |
| `kind` | `message` (publishes and sends), `replay` (replayed frames and a stream's replay response), `snapshot` (a stream's initial data inside its RPC response), `request` (`platform.request` or `platform.requestTopic`). Branch on it first. |
| `topic` | Wire topic, including any tenant prefix. Replay is shown under the topic it replays. Topic requests retain their logical target. Direct socket requests have `topic: null`. |
| `event` | Event name, or `null` for a binary frame, a snapshot, or an envelope that names none. |
| `data` | The parsed payload; `undefined` for a binary frame. A replayed frame carries the replay envelope (`{ seq, event, data }` for `msg`, `null` or `{ truncated: true }` for `end`, plus `reqId` when the client asked with one); a replay response carries the array of missed events. |
| `binary` | Whether the frame is binary. |
| `rpc`, `args` | The stream RPC path that admitted `topic` on this connection and a copy of its validated arguments, or `null`. Arrays and plain objects are copied and frozen (a `__proto__` key stays an ordinary key); a `Map`, `Set`, `Date` or binary value is copied afresh for each call that reads `args`; functions, symbols and other class instances are passed by reference. |

Dynamic derived output topics are opaque hashes: identify their resource by
`rpc` and `args` instead of parsing the topic. A topic the connection joined
outside a stream RPC (a raw adapter subscription, signals, and channels a room
or plugin joins itself, such as presence) has `rpc: null`; authorize it by its
exact topic. Both `live.push({ topic })` and
`live.notify({ topic })` address subscribers through `platform.requestTopic`.
The policy sees `kind: 'request'` and the target topic for each subscriber,
even when the request waits behind an earlier decision. Check the recipient's
current access to that topic. For a direct socket request (`topic: null`),
use a separate rule that can authorize the recipient using `event` and `data`.
Deny whatever the policy does not recognize.

RPC results, upload responses and protocol frames are not shown to the
policy: each answers a request that already passed its own guard. Stream
snapshots and replay inside an RPC response are shown, one call per stream
in a batch response.

When several streams on one connection resolve to the same topic, the first
admission names it (`rpc` and `args`) until the connection leaves the topic.

`svelte-adapter-uws` releases after `0.6.0-next.99` drop a frame still held for
a topic once the connection has left it, without asking the policy. Binary
Smooth frames still go out, because later ones build on them, and older releases
send every held frame. A frame that still goes out after an unsubscribe keeps its
attribution;
the connection remembers its last 64 retired topics (and that retired
attribution persists until replaced by a later stream subscribe on the same
topic, evicted past 64 retired topics, or cleared when the connection closes,
even if a non-stream subscription joins that topic in between).

## Answers and closes

Only a literal `true` admits a message. A synchronous answer delivers inline
when no earlier frame is already held or draining for that connection; a
promise (or any thenable) holds that message and every later frame for the
connection (including subsequent synchronous answers), in order, until it
settles. The adapter bounds what a connection may hold and how long a decision
may take:

<!-- doc-code: ambient names="realtime, authorize" -->
```js
realtime({
  authorizeDelivery: authorize,
  deliveryAuthorizationOptions: { maxPendingBytes: 1048576, timeoutMs: 5000 }
});
```

`maxPendingBytes` defaults to the adapter's `websocket.maxBackpressure` and is
counted together with the transport's unflushed bytes. With adapter
`0.6.0-next.99`, each held application text frame is charged twice its encoded
size, each held control or binary frame is charged its encoded size, and each
entry also costs 128 bytes (exact per-frame byte accounting is adapter-defined
and may change in newer adapter builds). The adapter checks the bytes already
held and buffered before admitting a new frame. Once those bytes exceed the
bound, the next frame is dropped, or the connection closes when
`closeOnBackpressureLimit` is set.
`timeoutMs` (1 to 2147483647, default 5000) bounds each pending decision and
how long an adapter-initiated close or shutdown waits for held frames. The
adapter rejects unknown option keys. If a policy synchronously calls another
adapter-routed delivery operation or adapter close, the adapter defers that
action until the enclosing adapter call finishes; direct `ws.end()` or
`ws.close()` calls bypass the adapter and take effect immediately.

A refusal (`false`) closes the connection with 1013. The bundled client
reconnects after its base delay and subscription admission runs again, so a
guard that still admits a revoked user repeats the refusal on every reconnect:
keep the guards and the policy consistent. A throw, a non-boolean answer or a
timeout closes the connection with 1011. Either way the frames the connection
still held are discarded, the adapter logs a `delivery-authorization.denied`
or `delivery-authorization.failed` diagnostic, and a held `platform.request`
rejects as never sent.

## Scope

The policy runs on the worker that holds the recipient, for every frame the
adapter builds: publishes, batches, coalesced sends, derived streams, replay,
resume flushes, frames relayed from other workers or replicas (Redis bus,
Postgres notification bridge), signals and server requests. Configure it on
every worker; `realtime()` in the shared `hooks.ws` file does that.

The decision covers the state the callback read. A frame already handed to the
transport, kernel buffers and data the client already received cannot be
recalled. Direct `ws.send` and `ws.publish` calls bypass the adapter
and the policy; publish and send through the platform instead.

This is per-delivery authorization, not a notification that access changed:
an idle connection that lost access is closed on its next refused delivery.
With a policy installed, a publish admits each subscriber of the topic in
JavaScript instead of using the native topic fan-out, so enable it only where
access can change while a subscription is open. `svelte-adapter-uws` versions
later than 0.6.0-next.99 visit only the subscribers of the topic. They look
through all connections of the worker only when some joined past the adapter,
for example with a raw `ws.subscribe`. Version 0.6.0-next.99 looks through all
connections on every publish.
