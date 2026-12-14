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

Exporting `init` (or `open`) arms strict wire-subscribe authorization before any client frame arrives; without `init`, `open`, or `subscribe`, nothing arms the gate until the first frame a message hook handles on that worker (a raw subscribe accepted before that first message is kept), and any unarmed socket on an unconfirmable platform closes with `1011`.
