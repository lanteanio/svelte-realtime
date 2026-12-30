# Client timing

## Request budgets

Declare a slow function's default where it is registered:
`export const report = live(buildReport, { timeout: 300_000 })`.

Timeout precedence is `report.with({ timeout })`, then `live(fn, { timeout })`, then
`configure({ timeout })` (30,000 ms by default). `.fresh()` and idempotency-only
`.with()` calls inherit the function budget. Calls inside `batch()` share its batch
timer, `live.binary()` calls use the app-wide timeout, and fire-and-forget calls
have no response timer.

`live.stream(topic, init, { timeout })` applies the same budget to the stream's
subscribe, refetch and `loadMore()` requests, not to the lifetime of the subscription.
`live.upload(fn, { timeout })` gives an upload a total client deadline and sends
the upload cancellation frame on expiry; undeclared uploads have no deadline.
A client timeout does not stop an RPC handler. Upload handlers can observe
cancellation through `ctx.abortSignal`.

The Vite plugin reads budgets without running server code: write an integer from
1 through 2,147,483,647 ms, or a module-local constant holding one (options objects
and spreads may be module-local constants too). A visible `timeout` the build cannot
resolve fails the build. Options built at runtime still work on the server, but
their timeout does not reach the client stub; use `.with()` there.

## Animation frames

A browser stream keeps the published value stable until the next animation
frame. It merges live updates in arrival order and publishes the resulting
model once for the batch. Each publication records one undo history entry
when history is enabled. Appends, keyed rows and presence members stay in
the model according to the stream's merge rules and configured row limit.

Streams with a pending batch share one visibility listener. The first stream
registers its callback directly. Other streams join in order, and the last
one to finish removes the listener.

While `document.hidden` is true, browsers may suspend animation frames. A
stream with pending updates switches to a one-second timer instead of waiting
for the next animation frame, including updates that were already waiting when
the tab became hidden. When the tab becomes visible again, a pending timer
switches back to the next animation frame.

When a [change of account](error-handling.md#signing-out-and-switching-accounts)
resets a stream, it also cancels the pending frame or timer and drops the
unpublished batch. A frame from the previous account cannot publish rows
into the new list.

While a stream waits for its subscribe answer, it holds at most 1,024 topic
frames and 4 MiB of estimated payloads. The estimate charges each envelope,
its nested entries, string lengths and binary backing buffers. If the next
frame exceeds either limit, the stream releases the backlog and waits for
the outstanding request to settle. On success it requests a fresh snapshot
without a sequence or version. This also applies during a reconnect, delta
resume or gap recovery. Frames received while waiting for the new snapshot
get their own budget. A rejected subscription reports its original error.

A delta or replay commits its received server writes when the client applies
those writes to the model. If replaying an application mutation then produces
a new synchronous burst that overflows, the stream keeps the committed writes
and their optimistic confirmations, and requests a snapshot for the later gap.

A loader-backed stream recovers the server state from that fresh snapshot.
An ephemeral `live.channel` has no loader history. It resumes live delivery
after resubscribing, and events lost during overflow cannot be reconstructed.

Cursor streams collect a short burst to process their samples together.
The 256th arrival folds the whole burst into the pending model. Every 16th
arrival also checks whether the oldest sample has waited 100 ms and folds
the burst if it has. Further cursor
events apply on arrival until rendering resumes. Before that cutover a
stream retains at most 255 waiting cursor events between messages, each
limited by the adapter's per-message size bound. With no further arrivals
they wait for delivery. A jitter timer that releases a cursor burst when no
earlier samples are waiting also merges it directly. Other merge modes update the pending model on
arrival. All streams also publish in a microtask after 1,024 arrivals within one
frame, whether the tab is visible or animation frames remain suspended.

When a publisher uses `jitterMs`, the stream can defer the merge to its
jitter deadline. The 1,024th arrival always flushes the hold. The opening
event is estimated immediately and flushes if it exceeds 4 MiB. A rolled
delay of at least 100 ms measures each subsequent event and flushes when
the total passes 4 MiB. For shorter delays the event count and the
adapter's per-message limit bound the initial hold. The first successor
checks the clock, then one in every 16 arrivals checks again. When a
check observes that 100 ms has elapsed, it estimates the held events once and
charges subsequent arrivals against the same budget. With no further
arrivals, the hold lasts until its timer runs, even if a hidden tab delays
the timer. The estimate counts string lengths, binary backing buffers and
nested entries. The client reports a merge exception through `reportError`
and continues applying later events.

The stream publishes its pending changes before `hydrate()`, `undo()`,
`redo()`, a page response, `optimistic()` and its rollback, `mutate()`
start and settlement, a resubscribe, and a release that keeps the stream's
state for a resume.

`optimistic()` shows its change at once, after the events received before it.
On `crud`, `latest` and `set` streams, rolling back a manual edit keeps the
server updates received since. A failed `mutate()` also removes its own change.
A `mutate()` does not take an event received before it as the server confirming
it, and recognizes the server's own event when it settles. A resubscribe and
such a release also apply the events a jitter window still holds back, so a
resume starts after them and an answer that carries nothing new, as a
channel's does, loses none of them. Store subscribers must not throw: one that
throws while these events apply is reported and the operation goes on, but
Svelte's stores share one notification queue and stop notifying after a
subscriber throws, so the page's stores stay stale until it reloads.
