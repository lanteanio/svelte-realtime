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

## Wrap the platform

`createMessage({ platform })` puts your own wrapper between handlers and the adapter, for example to count publishes.

<!-- doc-code: ambient names="createMessage,metrics,realtime" -->
```js
export const { open, close, unsubscribe, init, shutdown } = realtime();
const wrapped = new WeakMap();
export const message = createMessage({
  platform(p) {
    if (!wrapped.has(p)) {
      wrapped.set(p, Object.assign(Object.create(p), {
        publish(topic, event, data, options) {
          metrics.count(topic);
          return p.publish(topic, event, data, options);
        },
        batch(messages, options) {
          for (const { topic } of messages) metrics.count(topic);
          return p.batch(messages, options);
        },
        publishBatched(messages, options) {
          for (const { topic } of messages) metrics.count(topic);
          return p.publishBatched(messages, options);
        }
      }));
    }
    return wrapped.get(p);
  }
});
```

Wrap all three methods: `ctx.publish` usually calls `publishBatched`, `ctx.batch` calls `batch`, and helpers like `ctx.signal` call `publish`. The example misses `ctx.platform.topic(name)`, for which you wrap `topic` too, and most publishes on a stream with `coalesceBy`, which leave through `sendCoalesced` and `relayCoalesced`.

Your wrapper receives each row after the stream's `transform` and `piiRedact`. Pass it on unchanged. `p` recognizes such a row, also in another order, as a copy or several times, and projects any other one, such as an event your wrapper adds or a changed copy. Fields your wrapper sets on the row itself are sent as they are.

A row you hold back is recognized by its content, once within 10 seconds and up to about 4 MB of rows in total. After that `p` projects it a second time, so a queue that waits longer needs streams whose `transform` accepts its own result. If you hold a row back for good, one row with the same content that is published on `p` in that time goes out without a projection.

Realtime replaces `publish`, `publishBatched`, `batch` and `topic` on the object you return, and `ctx.platform` inherits from it. A `Proxy`, a frozen object or one whose methods cannot be replaced itself stays as it is.

**Progression:** `realtime()` -> `createMessage({...})` -> manual `handleRpc`. Start simple with `export const { open, close, message, unsubscribe, init, shutdown } = realtime()`, swap `message` for `createMessage({...})` when needed, and drop to `handleRpc` only for custom protocols.

Export `init` directly, or call `await hooks.init(ctx)` first in your own `init` and do your setup after it. [Live files with a stream policy](redaction.md#when-modules-with-a-policy-load) load once all of it has ended. If setup must run first, export `open` from the same hook set. A worker can accept connections during asynchronous setup. See [when strict mode starts](multi-tenancy.md#arm-strict-mode-before-accepting-connections) for the other hook combinations and startup reconnects.

An early request can use `await import('$live/members')` inside `load` or an endpoint in a JavaScript or TypeScript file under `src`. The import waits for the application's `init`. If setup still runs 30 seconds after startup, the import throws `UNAVAILABLE` and a later request can try again. A static import can run immediately, so put setup it needs in `src/hooks.server`.
