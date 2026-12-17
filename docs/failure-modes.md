# Failure modes

## Redis goes down

All Redis extensions accept an optional circuit breaker. The breaker trips after a configurable number of consecutive failures (default 5). Once broken, cross-instance pub/sub, presence writes, replay buffering, and distributed rate limiting are skipped entirely - no retries, no queuing, no thundering herd.

Local delivery continues normally: `ctx.publish()` still reaches subscribers on the same instance and, with `{ seq: false }` under [`CLUSTER_WORKERS`](clustering.md#multiple-worker-threads-cluster_workers), across workers.

After a configurable timeout (default 30s), the breaker enters a probing state where a single request is allowed through. If it succeeds, the breaker resets to healthy and all extensions resume.

## Instance crashes mid-session

The distributed presence extension runs a heartbeat cycle (default 30s) that probes each tracked WebSocket with `getBufferedAmount()`.

Under mass disconnect, the runtime may drop close events entirely - the heartbeat catches these and triggers a synchronous leave.

On the Redis side, stale presence entries are cleaned by a server-side Lua script that scans the hash and removes fields older than the configurable TTL (default 90s). The `LEAVE_SCRIPT` atomically checks whether the same user is still connected on another instance before broadcasting a leave event, so users don't appear to leave and rejoin when a single instance restarts.

## Client reconnects after a long disconnect

On reconnect the client sends its retained sequence and version when available. A versioned stream can answer with its changes or confirm that the version is current. A complete replay buffer can answer from the retained sequence. For an application sequence, an uncovered gap can use `delta.fromSeq`. The loader supplies the current snapshot when an incremental answer is unavailable. See [Delta sync and replay](delta-sync.md).

## Send buffer overflow

Each WebSocket connection has a send buffer limit (default 1MB, configurable via `maxBackpressure` in the adapter). When the buffer is full, messages are silently dropped. In dev mode, `handleRpc` logs a warning when a response fails to deliver. For streams that produce high-frequency output, wrap the source with `live.breaker()` or use `ctx.publishThrottled()` or `ctx.publishDebounced()` to control the publish rate.

## Batch and queue limits

A single `batch()` call is capped at 50 RPC calls - the client rejects before sending, and the server enforces the same cap as a safety net. The adapter's client-side send queue holds up to 1000 messages; when full, the oldest item is dropped.

The adapter rate-limits WebSocket upgrades per IP with a sliding window (default 10 per 10s) to prevent connection floods. Each worker runs at most 32 calls per connection, 256 per function and 1024 in total, queues 32 per connection and 256 in all, and refuses the rest at once with `OVERLOADED`; tune it with `realtime({ rpc })`, and read [RPC admission](rpc-admission.md) for the queue, deadlines and `ctx.abortSignal`.
