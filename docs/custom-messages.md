# Custom message handling

When you need to mix RPC with custom WebSocket messages, use `onUnhandled` or drop to `handleRpc` directly.

**With createMessage:**
<!-- doc-code: ambient names="createMessage,realtime" -->
```js
export const { open, close, unsubscribe, init, shutdown } = realtime();
export const message = createMessage({
  onUnhandled(ws, data, platform) {
    // handle non-RPC messages (binary data, custom protocols, etc.)
  }
});
```

`onUnhandled` and `onJsonMessage` may be async. A failure, thrown or rejected, is reported once and closes the connection that sent the frame with code 1011; other connections are not touched. Catch the failures you expect inside the callback, such as a missing field or a database that is away. If your own `message` export calls the hook, return its result, `return hook(ws, ctx)`, or an async failure ends the server.

**With handleRpc:**
```js
import { realtime, handleRpc } from 'svelte-realtime/server';
export const { open, close, unsubscribe, init, shutdown } = realtime();

export function message(ws, { data, platform }) {
  if (handleRpc(ws, data, platform)) return;
  // your custom message handling
}
```

**Progression:** `realtime()` -> `createMessage({...})` -> manual `handleRpc`. Start simple with `export const { open, close, message, unsubscribe, init, shutdown } = realtime()`, swap `message` for `createMessage({...})` when needed, and drop to `handleRpc` only for custom protocols.

Export `init` directly or call `await hooks.init(ctx)` before awaiting your own setup. If setup must run first, export `open` from the same hook set. A worker can accept connections during asynchronous setup. See [when strict mode starts](multi-tenancy.md#arm-strict-mode-before-accepting-connections) for the other hook combinations and startup reconnects.
