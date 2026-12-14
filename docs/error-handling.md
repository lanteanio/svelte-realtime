# Error handling

The data store value never changes shape. It is always your data type or `undefined` while loading. Errors and connection status live on separate reactive stores so a network failure can never crash your UI:

| Property | Type | Description |
|---|---|---|
| `store.current` | `T \| undefined` | Your data. Never replaced by an error object. On failure, the last loaded value is preserved. |
| `store.error` | `CurrentReadable<RpcError \| null>` | Current error, or `null` when healthy. |
| `store.pending` | `CurrentReadable<boolean>` | Attach spinner indicator, delayed by 100ms by default; false on SSR. |
| `store.status` | `CurrentReadable<'loading' \| 'connected' \| 'reconnecting' \| 'error'>` | An active stream reports `reconnecting` as soon as its live socket drops. The last data remains available until recovery. |

## Display loading progress

For a spinner without fast-response flicker, subscribe to `store.pending`. It becomes true only while an initial attach, reconnect, or resume takes longer than `pendingDelay`, and clears immediately on completion, failure, or detachment. Set `pendingDelay` in the `live.stream()` options to another nonnegative integer of milliseconds, or `0` for an immediate indicator; the build reads it, so write it in the options or in a module-level const. Observing this indicator alone does not attach the stream.

Connection `status` and page quiescence still report work immediately. RPC promises, pagination and predicted writes do not expose this attach indicator.

To show a placeholder immediately, check for an undefined value.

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

Read the stream's `.current` value to subscribe and its `.error` store to show failures. An English-only app can render `message` as in [manual setup](manual-setup.md). For localized messages, use the stable `code` and any `params`. This and later examples use an [error resolver](error-metadata.md) that you save as `src/lib/error-text.js`.

```svelte
<script>
  import { errorText } from '#lib/error-text.js';
  import { messages } from '$live/chat';

  const err = messages.error;
  const status = messages.status;
</script>

{#if err.current}
  <p>Error: {errorText(err.current)} ({err.current.code})</p>
{/if}

{#if status.current === 'reconnecting'}
  <p>Reconnecting...</p>
{/if}

{#each messages.current ?? [] as msg (msg.id)}
  <p>{msg.text}</p>
{/each}
```

Defensive patterns like `(store.current ?? []).filter(...)` work correctly because `store.current` is always an array or `undefined`.

## Attach lifecycle: `store.phase`, `attach()`, `detach()`

Beside `status` (a health projection), every stream store exposes the per-subscription attach machine as a read-only `phase` store - `initialized -> attaching -> attached -> detached | failed` - plus explicit controls:

```js
import { board } from '$live/game';

// "Don't publish until fully attached": once attach() resolves, the server
// has confirmed this connection's subscription, so the broadcast your RPC
// triggers is guaranteed to reach you - no race with the subscribe.
await board.attach();
await placePiece(x, y);

// Later - done for real (no resume-grace retention):
board.detach();
```

- `attach()` keeps the stream attached with no UI subscriber and automatically reattaches across outages. It resolves on the server's confirmation and rejects if attachment fails. If `detach()` releases the last subscription before confirmation, all waiting `attach()` calls reject with `CANCELLED`. Calling `attach()` again starts a fresh attempt.
- `detach()` releases the retain and, when no other subscriber remains, tears the subscription down immediately - detach means "done", not "component unmounted, maybe coming back" (that case is the automatic resume-grace window). With live UI subscribers the stream stays attached on their behalf.
- `attaching` covers every in-flight subscribe (first attach, reconnect, resume); `failed` holds until a retry re-enters `attaching`; the resume-grace release reads as `detached`.
- While `attaching`, the server names the wire topic before subscribing the socket. The client buffers live frames until the response and applies them over it, preserving changes published during the loader read. Delivery across a loader snapshot is at least once.

  `latest` can append a row already present in that snapshot. Use a keyed merge when rows require identity. `set` replaces the value on each frame.

  A verified replay lets the client skip buffered frames that the replay already covers. The client requests a fresh snapshot if the buffered sequence cannot continue from the reply.

RPC promises reject with `RpcError` and a `code` field. Unserializable arguments reject with `INVALID_REQUEST` and the original `cause`, retaining no pending request or timer:

```js
import { sendMessage } from '$live/chat';

try {
  await sendMessage(text);
} catch (err) {
  if (err.code === 'VALIDATION') {
    // handle validation error - err.issues has details
  } else if (err.code === 'UNAUTHENTICATED') {
    // redirect to login
  }
}
```

## Connection closed for good

When the connection status turns `'failed'` (an explicit `connect().close()`, a terminal close code 1008, 4401 or 4403, an auth preflight rejected with a 4xx, or exhausted reconnect attempts), the adapter does not reconnect, and svelte-realtime treats the connection as closed for good:

- RPCs, `loadMore()` pages and uploads still pending reject with `RpcError('CONNECTION_CLOSED', ...)`. A drop (`'disconnected'`) rejects calls already attempted on the socket with `DISCONNECTED` instead; unsent RPCs keep waiting within their timeout; the adapter then reconnects, unless that drop used up the last reconnect attempt, in which case `'failed'` follows at once.
- Every stream store with subscribers shows `CONNECTION_CLOSED` on `.error` and keeps its data; a stream subscribed again later shows the same error.
- Queued offline mutations depend on [persistence](offline-queue.md#durable-persistence-survive-a-reload). A mutation with a stored copy stays queued: its call stays pending, `pendingMutations` keeps counting it, and it replays on a later page load, since a closed connection may only mean the session expired while offline. A mutation without one (persistence off, no IndexedDB, storage blocked or full) can never be sent, so it rejects with `CONNECTION_CLOSED`.
- Later RPCs, batches, stream subscriptions and uploads reject with `CONNECTION_CLOSED` at once, and `.fireAndForget()` / `.send()` drop. `configure({ url, auth })` is ignored, with a warning in development.
- Once the client has seen the close, no call, stream, upload or listener of `svelte-realtime/client` opens a socket: they reach the closed connection, and `status` reports `'failed'`.

To connect again after a terminal close, call `close()` and then `connect(options)` from `svelte-adapter-uws/client` with the renewed credentials. Realtime follows the new connection: new RPCs work, mounted streams reload, and connection stores and handlers rebind.

The `revoked` store from `svelte-realtime/client` reports `{ code: 4403, reason }` for a revocation token such as `session_revoked`, `user_banned`, `tenant_suspended`, `replaced` or `policy`; it starts at `null` on the new connection. Use `ws.end(4403, token)` on the server. Free-text reasons and other close codes leave `revoked` at `null`. Use `close({ leave: true })` for an intentional departure.

The client's state lives in its module: in the browser for as long as the page, during server rendering for as long as the server process. Call `close()` from browser-only code, such as `onMount` or an event handler, and not from `onDestroy`, which also runs on the server.

## Reusable error boundary component

For Svelte 5, you can build a reusable boundary that handles loading and error states:

```svelte
<!-- src/lib/StreamView.svelte -->
<script>
  import { errorText } from '#lib/error-text.js';
  /** @type {{ store: any, children: import('svelte').Snippet, loading?: import('svelte').Snippet, error?: import('svelte').Snippet<[any]> }} */
  let { store, children, loading, error } = $props();

  const value = $derived(store.current);
  const err = $derived(store.error.current);
</script>

{#if value === undefined && !err}
  {#if loading}
    {@render loading()}
  {:else}
    <p>Loading...</p>
  {/if}
{:else if err}
  {#if error}
    {@render error(err)}
  {:else}
    <p>Error: {errorText(err)}</p>
  {/if}
{:else}
  {@render children()}
{/if}
```

Use it to wrap any stream:

```svelte
<script>
  import { errorText } from '#lib/error-text.js';
  import StreamView from '#lib/StreamView.svelte';
  import { messages } from '$live/chat';
</script>

<StreamView store={messages}>
  {#each messages.current as msg (msg.id)}
    <p>{msg.text}</p>
  {/each}

  {#snippet loading()}
    <div class="skeleton-loader">Loading messages...</div>
  {/snippet}

  {#snippet error(err)}
    <div class="error-banner">
      <p>Could not load messages: {errorText(err)}</p>
      <button onclick={() => location.reload()}>Retry</button>
    </div>
  {/snippet}
</StreamView>
```

With default slots, the minimal version is just:

```svelte
<script>
  import StreamView from '#lib/StreamView.svelte';
  import { messages } from '$live/chat';
</script>

<StreamView store={messages}>
  {#each messages.current as msg (msg.id)}
    <p>{msg.text}</p>
  {/each}
</StreamView>
```

This removes the `{#if}/{:else}` boilerplate from every page that uses a stream.
