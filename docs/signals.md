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
