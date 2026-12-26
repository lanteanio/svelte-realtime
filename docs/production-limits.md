# Production limits

<a id="limits-and-gotchas"></a>

## maxPayloadLength (default: 1MB)

Maximum size of a single WebSocket message. If an RPC request exceeds this, the adapter closes the connection (uWS behavior). That includes a [binary RPC](binary-rpc.md), which is one frame whatever its `maxSize` allows. Send larger files as [uploads](uploads.md), or adjust `maxPayloadLength` in the adapter's websocket config if your app needs a different cap.

## maxBackpressure (default: 1MB)

Per-connection send buffer, set with `websocket.maxBackpressure` in the adapter. When exceeded, messages are silently dropped. A stream whose rows do not fit [asks again](batching.md#receiving-answers), and the answer of a call [waits until there is room](batching.md#receiving-answers).

Make it large enough for your largest initial or reconnect snapshot plus the updates that arrive while that snapshot drains. A page that lost events to a full buffer [loads its streams again](failure-modes.md#send-buffer-overflow). In sustained [`live.smooth()`](smoothed-entities.md) rooms, also limit what each viewer receives with `broadcastHz` and the `interest` options.

`interest.budget` reads each viewer's outbound queue on every tick. The full budget applies up to 64 KB queued, then shrinks linearly to one entity at 1 MB. These two points are fixed and do not follow `maxBackpressure`.

## TLS termination for heavy WebSocket traffic

Consider terminating TLS at a reverse proxy and forwarding plain HTTP and WebSocket traffic to the Node server. Size the proxy's buffers and idle timeouts together with `websocket.maxBackpressure`. The adapter documents [HTTPS and buffer advice](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/http.md) and the [proxy settings](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/proxies.md) that keep origin checks and per-IP limits correct.

## Client send queue (max 1000)

The adapter's `sendQueued()` drops the oldest item when the queue exceeds 1000 messages. This queue buffers messages while the WebSocket is reconnecting.

## Batch size (max 50)

A single `batch()` call is limited to 50 RPC calls. The client rejects before sending if the limit is exceeded, and the server enforces the same limit as a safety net. Split into multiple `batch()` calls if you need more.

## RPC ID length (max 128 characters)

An RPC correlation `id` must be a non-empty string of at most 128 UTF-16 code units. Longer IDs are refused with `INVALID_REQUEST` without running the handler and are never echoed as the reply event.

## Topic length (max 256 characters)

The adapter rejects topic names longer than 256 characters or containing control characters (byte value < 32). This applies to subscribe, unsubscribe, and batch-subscribe messages.

## Stream subscription authorization

Before a loader runs or a user joins a room, `live.stream()` checks its realtime access guards and awaits `platform.subscribe(ws, topic)`. This lets the adapter run its subscription hooks and enforce per-connection limits.

On older custom platforms without `platform.subscribe`, Realtime calls `ws.subscribe` directly. Only the realtime guards apply in that case.
