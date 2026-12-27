# Signals

Point-to-point ephemeral messaging. Send a signal to a specific user without broadcasting to a topic. Signals use `seq: false` so they work across adapter workers without allocating a per-worker replay sequence.
<!-- doc-code: ambient names="live" -->
```js
// Server: send a signal
const handler = live(async (ctx, targetUserId, offer) => {
  ctx.signal(targetUserId, 'call:offer', offer);
});
```

```js
// Client: receive signals
import { onSignal } from 'svelte-realtime/client';

const unsub = onSignal(currentUser.id, (event, data) => {
  if (event === 'call:offer') showIncomingCall(data);
});
```

In `src/hooks.ws.js`, keep your `upgrade` authentication and wrap the standard `open` hook. Call it before `enableSignals`. Closed sockets are ignored if asynchronous setup outlives the connection. Signals use the text of the ID, so send to user 42 with `ctx.signal('42', ...)`. Invalid user IDs still throw.

```js
import { enableSignals, realtime } from 'svelte-realtime/server';

const hooks = realtime();
export const { close, message, unsubscribe, init, shutdown } = hooks;
export function open(ws, ctx) {
  hooks.open(ws, ctx);
  enableSignals(ws);
}
```

## Across Redis instances

With [`realtime({ bus })`](redis.md), `ctx.signal` reaches every connection
that enabled signals for the user, including connections on other instances.
Upgrade Realtime and the Redis extensions on all workers together. The
classic and sharded buses accept `__signal:<userId>` by default. With that
default, other workers of the same process receive the signal through the
adapter's relay, even while Redis is down. They ignore the copy from Redis.
Other processes miss signals sent during an outage. There is no replay.

Anyone who can publish on the Redis channel can send a signal. Restrict
publish access to trusted workers. Set `allowSystemTopics: false` on the bus
to keep signals within the process. Remove that option to relay signals
without accepting other reserved topics. With `allowSystemTopics: true`,
delivery to other workers of this process also depends on Redis.

With `createShardedBus`, keep the Realtime `close` hook. The first
`enableSignals(ws)` for a user on a worker starts a shard subscription
with the default `shardKey`. Other connections for the same user share it.
The last close releases it. Local delivery starts immediately. Remote delivery
starts when Redis confirms the subscription. Pending subscriptions count
toward the bus's topic limit. If setup fails, Realtime emits
[`signal.subscription.failed`](errors.md#diagnostic-signal.subscription.failed)
with `operation: 'follow'` and you can call `enableSignals(ws)` again. For a
manually managed bus, follow the [startup and shutdown steps](redis.md#manual-wiring).

On `svelte-realtime@0.6.0-next.93` with the updated Redis extensions,
explicitly `await bus.activate(ctx.platform)` in `init` on each worker.
The classic bus then relays signals across instances. The sharded bus
keeps delivery within the process through the adapter's worker relay.
