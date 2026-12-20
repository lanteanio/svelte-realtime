# Production limits

<a id="limits-and-gotchas"></a>

## maxPayloadLength (default: 1MB)

Maximum size of a single WebSocket message. If an RPC request exceeds this, the adapter closes the connection (uWS behavior). Adjust `maxPayloadLength` in the adapter's websocket config if your app needs a different cap.

## maxBackpressure (default: 1MB)

Per-connection send buffer. When exceeded, messages are silently dropped. `handleRpc` checks the return value of `platform.send()` and warns in dev mode when a response is not delivered.

## Client send queue (max 1000)

The adapter's `sendQueued()` drops the oldest item when the queue exceeds 1000 messages. This queue buffers messages while the WebSocket is reconnecting.

## Batch size (max 50)

A single `batch()` call is limited to 50 RPC calls. The client rejects before sending if the limit is exceeded, and the server enforces the same limit as a safety net. Split into multiple `batch()` calls if you need more.

## Topic length (max 256 characters)

The adapter rejects topic names longer than 256 characters or containing control characters (byte value < 32). This applies to subscribe, unsubscribe, and batch-subscribe messages.

## Stream subscription authorization

Before a loader runs or a user joins a room, `live.stream()` checks its realtime access guards and awaits `platform.subscribe(ws, topic)`. This lets the adapter run its subscription hooks and enforce per-connection limits.

On older custom platforms without `platform.subscribe`, Realtime calls `ws.subscribe` directly. Only the realtime guards apply in that case.
