# Error handling

The data store value never changes shape. It is always your data type or `undefined` while loading. Errors and connection status live on separate reactive stores so a network failure can never crash your UI:

| Property | Type | Description |
|---|---|---|
| `store.current` | `T \| undefined` | Your data. Never replaced by an error object. On failure, the last loaded value is preserved. |
| `store.error` | `CurrentReadable<RpcError \| null>` | Current error, or `null` when healthy. |
| `store.pending` | `CurrentReadable<boolean>` | Attach spinner indicator, delayed by 100ms by default; false on SSR. |
| `store.status` | `CurrentReadable<'loading' \| 'connected' \| 'reconnecting' \| 'error'>` | An active stream reports `reconnecting` as soon as its live socket drops. The last data remains available until recovery. |

## Display loading progress

For a spinner that skips fast responses, subscribe to `store.pending`.
It turns true if the initial attach, reconnect or resume takes longer
than `pendingDelay`. It clears immediately on completion, failure or
detachment. Watching `store.pending` alone leaves the stream unattached.

Set `pendingDelay` in the `live.stream()` options to a nonnegative integer
in milliseconds. Use `0` for immediate feedback. The build reads the delay,
so specify it inline or in a module-level const.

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

Call `attach()` to keep a stream active even with no UI subscribers.
It reattaches automatically after outages. The promise resolves when the
server confirms the subscription and rejects if attachment fails.

Call `detach()` to release that hold. A live UI subscriber keeps the
stream attached. Otherwise teardown is immediate, without the resume
grace period used when a component unmounts. If this ends the last
subscription before confirmation, all waiting `attach()` calls reject
with `CANCELLED`. Call `attach()` again to start fresh.

The `attaching` phase covers the first subscribe, reconnect and resume.
After a failure, `failed` lasts until a retry enters `attaching`. Once the
grace period releases a subscription, its phase is `detached`.

The server names the wire topic before subscribing the socket. While the
loader reads its snapshot, the client buffers incoming frames and applies
them over the reply. Delivery across that snapshot is at least once.

- `latest` can append a row that's also in the snapshot. Use a keyed merge
  when row identity matters.
- `set` replaces the value with each frame.
- With verified replay, the client skips buffered frames already covered
  by the reply. It requests a fresh snapshot if the sequence can't continue.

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

During a temporary drop (`'disconnected'`), calls already attempted on the
socket reject with `DISCONNECTED`. Unsent RPCs wait within their timeouts
while the adapter reconnects. If the drop used the last reconnect attempt,
the status changes immediately to `'failed'`.

The adapter stops reconnecting at `'failed'`. This happens after an
explicit `connect().close()`, close code `1008`, `4401` or `4403`, a
4xx response to the auth preflight, or exhausted reconnect attempts.

| Operation | After a terminal close |
| --- | --- |
| Pending RPCs, `loadMore()` pages and uploads | Reject with `RpcError('CONNECTION_CLOSED', ...)`. |
| Subscribed streams | Keep their data and show `CONNECTION_CLOSED` on `.error`. Subscribing again shows the same error. |
| New RPCs, batches, stream subscriptions and uploads | Reject immediately with `CONNECTION_CLOSED`. |
| `.fireAndForget()` and `.send()` | Drop the message. |
| `configure({ url, auth })` | Has no effect and warns in development. |

Offline mutations depend on [persistence](offline-queue.md#durable-persistence-survive-a-reload).
A stored mutation can survive a session expiring offline. Its call stays
pending, `pendingMutations` still counts it and a later page load replays
it. If the server lets the page in as a guest instead of closing the
connection, the mutation [waits for the sign-in](offline-queue.md#when-the-session-has-ended).
There, `close()` and `connect()` do not send it. A mutation without a stored copy rejects with `CONNECTION_CLOSED`.
This can happen when persistence is off, IndexedDB is unavailable or
storage is blocked or full.

Once `svelte-realtime/client` observes the close, calls, streams, uploads
and listeners keep using the closed connection. None opens a new socket,
and `status` stays `'failed'`.

To reconnect, call `close()` and then `connect(options)` from
`svelte-adapter-uws/client` with renewed credentials. New RPCs use that
connection, mounted streams reload and connection stores and handlers rebind.

Use `ws.end(4403, token)` on the server to signal revocation. The `revoked`
store from `svelte-realtime/client` reports `{ code: 4403, reason }` for
tokens such as `session_revoked`, `user_banned`, `tenant_suspended`,
`replaced` or `policy`. Free text and other codes leave the store at `null`.
Each new connection starts at `null`. For an intentional departure, use
`close({ leave: true })`.

Call `close()` in browser-only code such as `onMount` or an event handler.
Avoid `onDestroy`, which also runs during server rendering. The client
module holds state for the lifetime of the page in a browser and for the
lifetime of the server process during SSR.

## Signing out and switching accounts

Reloading the page after sign-in gives the new account a fresh copy of the
app. If you keep the page open, take these steps in the browser.

1. Stop accepting edits. Save any unsent changes you want to keep. Unmount
   shared documents or call their `destroy()` method. A mounted replica keeps
   its text across a disconnect and can send pending edits on the next
   connection. This also lets a returning user recover work after expiry.
2. Await `clearOffline()` from `svelte-realtime/client` before changing the
   credentials or disabling persistence. This clears the
   [stored mutation queue](offline-queue.md#durable-persistence-survive-a-reload).
3. Call `connection.close({ leave: true })` to leave presence. Hide private
   views on sign-out. Mounted streams still show their rows while closed.
   Reopening a released stream after this close starts with an empty list.
4. After sign-in, call `connect(options)` with the new credentials. Streams
   start over without the old rows, undo history or page cursors. This also
   happens when the same user signs back in. The list stays empty until the
   server answers. You can supply the new user's rows with `hydrate()`
   between the close and the new connection.

With an adapter that does not export `sessionGeneration()`, which includes
svelte-adapter-uws up to `0.6.0-next.99`, reload the page on account changes
if the app used the adapter directly before Realtime first subscribed. A
stream hydrated by then cannot observe an earlier change of account.

A dropped connection keeps its rows during retries. If the server names a
different topic, a channel discards the old rows and a stream needs a full
snapshot. A refused subscription or a shared topic cannot identify a change
of account. Revoke the old session on the server (close code `4403`) so that
a tab cannot reconnect with a different user's cookie.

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
