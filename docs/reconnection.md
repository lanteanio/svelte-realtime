# Reconnection

Active streams resubscribe when the WebSocket reconnects. Each store keeps its last accepted value visible while it waits for missed changes or a fresh snapshot.

The first resubscription attempt runs in a microtask without a timer. Requests share a frame up to 50 calls or an estimated 64 KiB per batch, whichever comes first. A single larger request travels alone and still has to fit the transport limit. Later retries use a randomized delay.

A retry counts when the client dispatches the subscription to the WebSocket adapter, even if the server never answers. If the socket drops while a stream is waiting for its timer or its place in a batch, the next connection retries at the same step. A successful subscription resets the delay.

A [terminal close](error-handling.md#connection-closed-for-good) cancels both a queued first retry and a retry waiting on a timer. The stream reports `CONNECTION_CLOSED` once. If a previous subscription request was interrupted while waiting for an answer, the stream may already have reported `DISCONNECTED` for that request.

## Catching up after a disconnect

- A stream with a retained version can request a version delta.
- A stream resuming from a sequence number reads from its active replay buffer. With application numbering, `delta.fromSeq` can read missed events from durable storage if the buffer is absent or incomplete.
- If the server cannot supply the missing changes, the loader returns a fresh snapshot.

See [Delta sync and replay](delta-sync.md).

## While a subscription is pending

Each pending stream buffers up to 1,024 envelopes or an estimated 4 MiB of payload, whichever limit it reaches first.

| Merge | What the stream keeps under pressure |
| --- | --- |
| `set` | The newest value |
| `latest` | The configured window when it fits |
| `cursor` | Compatible samples from the same publisher, combined only when ordering and eviction rules allow |

If the history still won't fit safely, the stream requests a full snapshot. It retries once immediately, then twice with increasing jittered delays. A refresh on an open socket keeps the stream connected.

Continued overflow releases the subscription and reports `OVERLOADED`. The last accepted state remains visible, and the stream asks again as described below.

## When the server refuses a subscription

A stream asks again by itself when the server had no room for it or could not decide:

| Code | Example |
| --- | --- |
| `OVERLOADED` | More streams open at once than [RPC admission](rpc-admission.md) admits, [load shedding](load-shedding.md), or a connection that has [no room for the rows](batching.md#receiving-answers) |
| `UNAVAILABLE` | The server shuts down, or its subscribe hook threw |
| `SERVICE_UNAVAILABLE` | An open [circuit breaker](circuit-breaker.md) without a `fallback` |
| `RATE_LIMITED` | A rate limit. The stream waits at least its `retryAfter` |

The first wait is a quarter to half a second. It doubles with each refusal, up to a wait of 15 to 30 seconds, for as long as the view is open. Until a wait passes 4 seconds, `.error` stays `null`. After that `.error` shows the refusal until the stream has loaded. Rows that were on the page stay. A new connection starts over.

If one of these questions gets no answer in time, `.error` shows `TIMEOUT` at once and the stream goes on asking. A first question without an answer ends in `TIMEOUT`.

Other codes, such as `FORBIDDEN` or `INTERNAL_ERROR` from a loader that threw, show at once and end the attempts. So does `OVERLOADED` with `reason: 'topic_limit'`, because [admitted topic names](delta-sync.md) stay until the worker restarts.

## Out-of-order live frames

Two replicas publishing through a shared replay buffer can deliver adjacent sequence numbers out of order or repeat events covered by the subscribe response.

For streams numbered by the buffer, the client holds frames ahead of a gap. It waits 150 ms initially and backs off up to 2.4 s for slow relays. Once the missing frame arrives, the client applies the waiting frames in sequence. It ignores duplicates at or below the last contiguous sequence number.

Only a persistent gap triggers a resume from that cursor, with jitter, on the open socket. If the replay buffer can't fill the gap, the stream requests a full snapshot.

## Shared managed topics

A stream marks its wire topic as server-managed for every local holder, including listeners added with `on(topic)`. The framework owner restores authorized membership after reconnect.

If one framework holder is denied or released, other listeners still cannot subscribe directly. The mark clears when the last local reference is released or you force an unsubscribe. A later plain listener can then subscribe normally. There is no `clearTopicManaged` override.

## Calls awaiting a reply

If the socket drops during an RPC or `mutate`, its promise rejects with `RpcError('DISCONNECTED')`. A terminal close rejects with `CONNECTION_CLOSED` instead. See [Connection closed for good](error-handling.md#connection-closed-for-good).

`mutate(asyncOp, change)` automatically rolls back each failed change. If A and B are both pending when the socket drops, both promises reject. Each mutation rolls back independently, and the store removes both placeholders in one display update.

## What happens to calls while offline

The adapter retries with backoff and immediately when a tab becomes visible or the browser comes online.

- A promise-returning call made while disconnected waits within its original timeout, even through failed attempts. A timeout or terminal close discards the unsent frame.
- A call attempted on an open socket rejects with `DISCONNECTED` if that socket drops or gets replaced. A sent request may already have run. Retry with `.with({ idempotencyKey })`; with [several workers](clustering.md#what-each-worker-keeps-for-itself) or servers the handler needs a [shared store](idempotency.md#several-workers-or-servers).

Batched and binary RPCs follow the same rules. Reliable one-way `.send()` uses the adapter queue. If you enable the [offline queue](offline-queue.md), it holds and replays calls made while disconnected.

For a banner, read `status` from `svelte-realtime/client`. After the first `'open'`, `'disconnected'` or `'connecting'` indicates a reconnect. Every attempt passes through `'connecting'`. A `'failed'` connection has [closed for good](error-handling.md#connection-closed-for-good).

If a deployment leaves a tab running an incompatible client, check the `failure` store. On a `ws-close` failure, adapters that check the welcome can report `wireMismatch` during `RETRY` and after retries run out (`EXHAUSTED`). It contains `clientRevision` and `serverRevision`. The latter is `null` if the server omitted its revision or sent an invalid one. A successful reconnect clears the failure.

Serve matching adapter builds and refresh the tab. After a [rollback](0.6-upgrade.md#promotion-and-rollback) the retries never succeed, so every open page has to be loaded again. Changing your application's `protocolVersion` cannot fix a wire mismatch. The client sends that separate version when the connection opens.
