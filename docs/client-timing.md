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

## Manual optimistic rollback

On `crud`, `latest` and `set` streams, the rollback returned by
`stream.optimistic(event, data)` can run before or after a server event. In a browser, events publish on the next animation frame. A rollback
before that frame cancels the queued local change. After it, rollback removes the
local change and keeps subsequent server updates. On keyed lists, rollback starts with the current server window. Surviving local
edits keep their original positions and the newest write to a key wins. The cap
then applies. An evicted server row can return through a subsequent server write or snapshot. A full loader or hydration
snapshot supersedes earlier manual changes. The stream retains its received
sequence for reconnects.

For example, if a list starts with A, the page creates B optimistically, and the
server creates C before the call fails, rolling back B leaves A and C. The merge
rules for lists, bounded feeds and replacement values are in the
[optimistic updates guide](../README.md#optimistic-updates).

For a capped CRUD list with room for two rows, start with A and B. Hide B
locally, add D locally, and receive C from the server. The server window now
contains B and C. Rolling back D leaves C while B is hidden. Rolling back the
delete shows B and C. The stream keeps one authoritative window. In runtimes
with `FinalizationRegistry`, garbage collection compacts edits whose rollback
handles the application discarded. In older runtimes, those edits stay tracked
until rollback, a superseding server update or an authoritative snapshot.

## Loading indicators

Handle loading in your template:

```svelte
<script>
  import { messages } from '$live/chat';
</script>

{#if messages.current === undefined}
  <p>Loading...</p>
{:else}
  {#each messages.current as msg (msg.id)}
    <p>{msg.text}</p>
  {/each}
{/if}
```

For delayed attach indicators, observe `store.pending` as described in [stream state](../README.md#error-handling).
