# Reconnection

While a subscribe answer is pending, each stream buffers up to 1,024 envelopes or an estimated 4 MiB of payload, whichever comes first. The limits apply separately to every pending stream. Under pressure, `set` retains the newest value, `latest` retains its configured window when it fits, and `cursor` combines compatible samples from the same publisher where ordering and eviction permit.

If the history cannot safely fit, the stream requests a full snapshot. It retries once immediately and twice with increasing jittered delays. Continued overflow releases the subscription and reports `OVERLOADED`. The last accepted state remains visible. Reconnecting can start a fresh attempt. A stream refreshing over an open socket keeps its connected status.

When the WebSocket reconnects, active streams resubscribe. The store keeps its last value visible until the server supplies missed changes or a fresh snapshot.

**Shared managed topics.** A stream marks its wire topic as server-managed for every local holder, including application listeners attached with `on(topic)`. Those listeners depend on the framework owner to restore server-authorized membership after reconnect.

A denial or release of one framework holder does not grant the remaining listeners ordinary client wire-subscribe authority. The managed mark clears only when every local ref is released, or after an explicit force unsubscribe; a later plain listener may then subscribe normally. There is no `clearTopicManaged` escape hatch.

**Mid-flight RPCs reject with `DISCONNECTED`.** If the WS drops while an RPC or `mutate` is awaiting a response, the corresponding promise rejects with `RpcError('DISCONNECTED')`. Callers that wrap the call in `mutate(asyncOp, change)` get auto-rollback for free: the optimistic-queue entry settles as failed, removing the placeholder from the displayed state.

Concurrent in-flight mutates each roll back independently - if A and B are both pending when the WS drops, both promises reject and both placeholders are removed in one display recompute. A connection that closes for good rejects them with `CONNECTION_CLOSED` instead (see [Connection closed for good](error-handling.md#connection-closed-for-good)).

**Catching up after a disconnect.** Active streams resubscribe when the WebSocket reconnects. A stream with a retained version can request a version delta. For a sequence-based resume, a stream with an active replay buffer reads from that buffer. With application numbering, `delta.fromSeq` can supply missed events from the durable store when the buffer is absent or incomplete. If the stream cannot answer incrementally, its loader supplies a fresh snapshot. See [Delta sync and replay](delta-sync.md).

**Out-of-order live frames.** When two publishing replicas share a replay buffer, adjacent sequence numbers can reach a client out of order or repeat an event already covered by an answer. For buffer-numbered streams, the client briefly holds frames ahead of a gap (starting at 150 ms and backing off up to 2.4 s if slow relays arrive late), applies them in sequence order once the missing number arrives, and ignores duplicates at or below the contiguous cursor. Only a gap that stays open triggers a jittered cursor resume over the open socket, falling back to a full snapshot if the buffer cannot fill it.

## What happens to calls while offline

The adapter retries with backoff and immediately when a tab becomes visible or the browser comes online.

- A promise-returning call made while disconnected waits within its original timeout, even through failed attempts. A timeout or terminal close discards the unsent frame.
- A call attempted on an open socket rejects with `DISCONNECTED` if that socket drops or gets replaced. A sent request may already have run. Retry with `.with({ idempotencyKey })`.
- The same rules cover batched and binary RPCs. Reliable one-way `.send()` follows the adapter queue. An enabled [offline queue](offline-queue.md) holds and replays calls made while disconnected.

For a banner, read `status` from `svelte-realtime/client`. After the first `'open'`, `'disconnected'` or `'connecting'` indicates a reconnect. Every attempt passes through `'connecting'`. A `'failed'` connection has [closed for good](error-handling.md#connection-closed-for-good).
