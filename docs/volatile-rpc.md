# Volatile RPC (fire-and-forget)

Use `live.volatile(fn)` on the server and `.fireAndForget(...args)` on the client for frequent one-way calls. Examples include cursor moves, drag updates, telemetry and heartbeats. Send a change that has to arrive, such as the end of typing, as a normal call.

The frame has no `id`. The server still runs middleware, guards, rate limits and validation. It sends no reply.

```js
// src/live/cursors.js
import { live } from 'svelte-realtime';

export const moveCursor = live.volatile(async (ctx, boardId, pos) => {
  // ctx.publish / ctx.shed / guards all work normally
  ctx.publish(`board:${boardId}`, 'cursor', pos);
});
```

```svelte
<script>
  import { moveCursor } from '$live/cursors';

  function onPointerMove(e) {
    moveCursor.fireAndForget(boardId, { x: e.clientX, y: e.clientY });
    // returns void synchronously - no Promise, no await
  }
</script>
```

The call needs no ID, promise, timer or pending entry on the client, so it stays cheap at 60 to 120 calls per second.

**Safety:**
- **Errors disappear silently from the caller.** A volatile call that fails auth, validation, or throws still runs through metrics and server logs - operators see the failure - but the wire carries no reply, so the caller does not. Use `live.volatile()` only when this is the intended contract.
- **Backpressure.** Before sending, the client checks `WS.bufferedAmount`. Above `volatileBackpressureBytes` it silently drops the frame and increments `__devtools.volatileDropped`. Set the threshold with `configure(...)`. The default is 4 MB. Development mode emits `console.warn` on the first drop per session.
- **Offline drop.** Volatile calls made while disconnected are silently dropped. They do not enter the offline queue (which is for awaited mutations).
- **Inside `batch()`.** Throws in dev, no-op in prod. Volatile bypasses batching by design.

**Server-side marker is recommended, not required.** The wire shape (`id` absent) is the actual contract.

A `.fireAndForget()` against a plain `live()` handler also works - server processes it, just skips the reply - but dev-mode emits a one-shot warning per such path naming the handler so accidental fire-and-forget surfaces. Mark intentional one-way handlers with `live.volatile()` to silence the warning and document intent.

The marker can sit at any depth inside `live.rateLimit`, `live.idempotent`, `live.breaker`, `live.validated` and `live.lock`.

**When NOT to use `.fireAndForget()`:**
- The caller needs to know whether the call succeeded -> use the normal awaited RPC.
- The call needs to be retried on failure -> use `.with({ idempotencyKey })` + normal RPC.
- The call should survive a disconnect -> use the offline queue via the normal RPC.
- The call is sometimes one-way, sometimes interesting -> keep the handler `live()` (not `live.volatile()`) and choose at each call site.

**Which direction?** Neither call expects a reply.

| Sender | Call | Receiver |
| --- | --- | --- |
| Server | `live.notify(target, event, data)` | Client (push) |
| Client | `.fireAndForget(...args)` | Server (RPC) |
