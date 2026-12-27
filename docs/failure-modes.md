# Failure modes

## Redis goes down

All Redis extensions accept an optional circuit breaker. The breaker trips after a configurable number of consecutive failures (default 5). Once broken, cross-instance pub/sub, presence writes, replay buffering, and distributed rate limiting are skipped entirely - no retries, no queuing, no thundering herd.

Local delivery continues normally: `ctx.publish()` still reaches subscribers on the same instance. With [`CLUSTER_WORKERS`](clustering.md#multiple-worker-threads-cluster_workers) and a bus, the other workers get events through Redis too, so they miss them until it is back.

An event of a `replay: true` stream that Redis did not store also goes out live. When Redis accepts writes again, the pages of its topic load the stream once more, and a page that was offline meanwhile [loads in full](delta-sync.md#which-publishes-enter-replay).

After a configurable timeout (default 30s), the breaker enters a probing state where a single request is allowed through. If it succeeds, the breaker resets to healthy and all extensions resume.

## Instance crashes mid-session

With the Redis extension, `live.room` stores each server's contribution with the presence, owner and directory counts. Surviving servers remove expired contributions before selecting a successor. See [room lists](rooms.md#room-enumeration-lobby-browser) for lease timing, reconnect grace and upgrade guidance.

The separate distributed presence extension uses its own heartbeat and expiry settings.

The distributed presence extension runs a heartbeat cycle (default 30s) that probes each tracked WebSocket with `getBufferedAmount()`.

Under mass disconnect, the runtime may drop close events entirely - the heartbeat catches these and triggers a synchronous leave.

On the Redis side, stale presence entries are cleaned by a server-side Lua script that scans the hash and removes fields older than the configurable TTL (default 90s). The `LEAVE_SCRIPT` atomically checks whether the same user is still connected on another instance before broadcasting a leave event, so users don't appear to leave and rejoin when a single instance restarts.

## Client reconnects after a long disconnect

On reconnect the client sends its retained sequence and version when available. A versioned stream can answer with its changes or confirm that the version is current. A complete replay buffer can answer from the retained sequence. For an application sequence, an uncovered gap can use `delta.fromSeq`. The loader supplies the current snapshot when an incremental answer is unavailable. See [Delta sync and replay](delta-sync.md).

## Send buffer overflow

The adapter's `maxBackpressure` limits each WebSocket send buffer to 1 MB
by default. Events for a client whose buffer is full are skipped. A stream
whose rows do not fit [asks again](batching.md#receiving-answers), and the
answer of a call waits until there is room. Development builds warn when a
stream is refused or an answer is lost.

The connection stays open. As soon as the page reads again, it gets a
[gap notice](delta-sync.md#external-change-source-gaps) for each topic it
follows, and its streams run their loaders again. This needs
`svelte-adapter-uws` later than `0.6.0-next.99`. With older versions the page
keeps old rows until they change again or it is loaded again. A page that goes
on losing events gets the next notices after 10 seconds, then after 20, 40 and
so on, up to 5 minutes. `svelte-adapter-bunserve`
[cannot see every skipped event](https://github.com/lanteanio/svelte-adapter-bunserve/blob/main/docs/platform.md#slow-clients-lose-events).

For high-frequency streams, wrap the source in `live.breaker()` or limit
the publish rate with `ctx.publishThrottled()` or `ctx.publishDebounced()`.
See [buffer sizing](production-limits.md#maxbackpressure-default-1mb) and
[TLS termination](production-limits.md#tls-termination-for-heavy-websocket-traffic)
for sustained traffic.

## Batch and queue limits

A single `batch()` call is capped at 50 RPC calls - the client rejects before sending, and the server enforces the same cap as a safety net. The adapter's client-side send queue holds up to 1000 messages; when full, the oldest item is dropped.

The adapter rate-limits WebSocket upgrades per IP with a sliding window (default 10 per 10s) to prevent connection floods. Each worker runs at most 32 calls per connection, 256 per function and 1024 in total, queues 32 per connection and 256 in all, and refuses the rest at once with `OVERLOADED`; tune it with `realtime({ rpc })`, and read [RPC admission](rpc-admission.md) for the queue, deadlines and `ctx.abortSignal`.
