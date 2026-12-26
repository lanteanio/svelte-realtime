# Connection hooks

Use `configure()` on the client to react to WebSocket connection state changes.

```svelte
<!-- src/routes/+layout.svelte -->
<script>
  import { invalidateAll } from '$app/navigation';
  import { configure } from 'svelte-realtime/client';

  let dropped = false;

  configure({
    onDisconnect() {
      dropped = true;
      showBanner('Connection lost, reconnecting...');
    },
    onConnect() {
      if (!dropped) return; // the first connection
      dropped = false;
      hideBanner();
      invalidateAll();
    }
  });
</script>
```

Call `configure()` once at app startup. `onConnect` fires when the connection opens: the first time when `configure()` ran before the socket opened, and after every reconnect. In a hidden tab the first `onConnect` waits until the tab becomes visible. A reconnect while the tab is hidden fires `onConnect` at once and sends queued offline calls in the background. Hiding or showing the tab over the same socket fires nothing.

| Option | Description |
|---|---|
| `url` | Full WebSocket URL for cross-origin or native app usage (e.g. `'wss://api.example.com/ws'`) |
| `auth` | Set `true` or a custom path to run an HTTP preflight before each upgrade. Cookies from `authenticate` then reach clients behind Cloudflare Tunnel or other proxies that drop `Set-Cookie` on 101 responses. |
| `onConnect()` | Called when the WebSocket connection opens: the first connection (once the tab is visible) and every reconnect |
| `onDisconnect()` | Called when the WebSocket connection closes |
| `timeout` | App-wide RPC timeout in ms (default `30000`). Function declarations override it; per-call `.with({ timeout })` takes precedence over both. |
| `rpc.maxPending` | Calls that may await a response at once (default `256`, `0` disables); one more rejects at once with `OVERLOADED`, `scope: 'client'`, unsent. See [RPC admission](rpc-admission.md). |
| `protocolVersion` | Baked non-negative integer advertised before queued work on every connection. Pair it with the server range policy below. |
| `resumeGraceMs` | Stream resume-grace window in ms (default `60000`). See [Pause and resume without re-rehydrating](#pause-and-resume-without-re-rehydrating) below. Set to `0` to disable. |
| `resumeMaxCursorAgeMs` | Trust a retained replay cursor for up to `60000` ms by default. Set `0` to reload fully on every reconnect. See [Pause and resume without re-rehydrating](#pause-and-resume-without-re-rehydrating). |

For a fresh credential on every attempt, use `auth`, or let the adapter build each URL with [`connect({ resolveUrl })`](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/connection-url-provider.md).

Connection hooks are observers. Thrown errors and rejected promises are reported through `reportError` (or `console.error` where unavailable); reconnect replay and other status subscribers continue.

## Coordinated protocol rollout and rollback

Put the baked client integer in one application-owned constant. The client
advertises it before resubscribe and queued RPC work:
<!-- doc-code: ambient names="configure, realtime" -->
```js
// shared/protocol.js
export const PROTOCOL_VERSION = 3;

// client startup
configure({ protocolVersion: PROTOCOL_VERSION });

// hooks.ws.js
export const { open, close, message, unsubscribe, init, shutdown } = realtime({
  protocolVersion: {
    current: PROTOCOL_VERSION,
    minimum: 2,
    onMismatch: 'reject'
  }
});
```

The accepted range is inclusive. A missing/invalid advertisement, a client
below `minimum`, or a client above `current` after server rollback receives
the typed `PROTOCOL_MISMATCH` result before RPC, batch, binary, upload, or
custom JSON application code runs. The client `health` store becomes sticky
`'incompatible'`. Use `onMismatch: 'notify'` only as a measured expansion
stage: it sends the same one-connection diagnostic but still allows work.

For a breaking change, first ship policy support everywhere with the old
version still inside the range. Then expand the server to understand old and
new clients under `notify`, deploy the new client, verify the mismatch
population is understood, and only then raise `minimum` with `reject`.

Rollback restores the complete known-good package/application tuple. Its
`current` ceiling rejects a newer cached client instead of letting that
client run against the restored contract. A server predating the range policy
cannot provide this rollback containment, so the policy-support release must
be the rollback baseline before the first breaking cutover.

The executable release/rollback matrix and abort criteria live in the adapter
[coordinated release runbook](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/operations/v1/coordinated-release.md).

## Pause and resume without re-rehydrating

When the last subscriber leaves, the stream releases its WebSocket subscription, freeing the server slot and reducing the in-flight count.

It keeps `currentValue`, the last `seq` and `version`, the pagination `cursor` and any history in memory for `resumeGraceMs` (60 seconds by default).

A new `subscribe()` within that window reattaches the listeners and sends the retained sequence and version if available. The server tries the replay buffer, then `delta.fromSeq` if configured, then the loader.

If the server hasn't answered a subscription yet, the stream releases it when the answer arrives. This includes pages requested by `loadMore()`. A subscribe and unsubscribe in the same tick, as with `get(store)`, never reach the server.

When you switch rooms in one tick, the client normally releases the old subscription first. If another subscription is waiting for its topic name, the release waits up to the RPC timeout to avoid cancelling a new subscription to the same topic.

A stream that stays subscribed during a socket outage can fill gaps the same way. `resumeMaxCursorAgeMs` limits how long the client trusts its replay cursor. The default is 60 seconds.

A background tab, sleeping device or dropped tunnel can mean a longer outage. The server may prune data without invalidating the sequence number.

To avoid a silent gap, the client drops the stale cursor and requests a full snapshot. The previous value stays visible while the snapshot loads.

The cursor age limit also applies to a subscription resumed within `resumeGraceMs`. A longer grace window keeps the rows on screen, but it fills gaps only while the cursor is younger than `resumeMaxCursorAgeMs`. Raise both to fill gaps after a longer pause. Set `resumeMaxCursorAgeMs: 0` to request a full snapshot on every reconnect.

The grace window is useful in two common cases.

1. **Pausing a view.** Toggle `{#if active} <SubscribedComponent /> {/if}` or use an `$effect` that subscribes on user action. Resume within the grace window to see the previous value while the stream catches up from buffered history, if available.
2. **Navigating back or forward.** Return within the grace window to see the previous data immediately. The server can send an incremental update or a fresh snapshot.

After the grace window expires, the stream resets its local state and the next subscriber starts from scratch. To reclaim memory sooner, shorten or disable the grace window.

<!-- doc-code: ambient names="configure" -->
```js
configure({ resumeGraceMs: 0 });        // every unsub is a full reset (pre-grace behavior)
configure({ resumeGraceMs: 5_000 });    // 5s grace covers brief toggles
configure({ resumeGraceMs: 300_000 });  // 5min grace for navigation-heavy apps
```

The grace only affects local data retention. The server's replay buffer and `delta.fromSeq` window are independent and govern how far back the gap-fill can reach.

## Cross-origin and native app usage

When using svelte-realtime from a client that runs on a different origin (Svelte Native, React Native, or any standalone app), pass the `url` option to point at your SvelteKit backend:

<!-- doc-code: no-run reason="requires-browser: connects to the application's WebSocket endpoint." -->
```js
import { configure, __rpc, __stream } from 'svelte-realtime/client';

configure({ url: 'wss://my-sveltekit-app.com/ws' });

// Call a live function (equivalent to $live/chat.sendMessage, but untyped)
const sendMessage = __rpc('chat/sendMessage');
await sendMessage('hello');

// Subscribe to a stream (returns a Svelte store)
const messages = __stream('chat/messages', { merge: 'crud', key: 'id' });
messages.subscribe((value) => console.log(value));
```

In SvelteKit, the Vite plugin generates typed `$live/*` imports and handles stream hydration. Outside SvelteKit, call `__rpc()` and `__stream()` directly. Reconnection, offline queuing and batching work without the generated code and types.

Set `url` to bypass the default same-origin WebSocket URL.

Browser clients authenticate via cookies set during login. Native clients typically use a token instead. Your upgrade hook can support both:

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
export const { open, close, message, unsubscribe, init, shutdown } = realtime();
export async function upgrade({ cookies, url }) {
  // Browser - cookie auth
  let session = cookies.session_id ? await validateSession(cookies.session_id) : null;

  // Native app - token auth via query string
  if (!session) {
    const token = new URL(url, 'http://n').searchParams.get('token');
    if (token) session = await validateToken(token);
  }

  if (!session) return false;
  return { id: session.userId, name: session.name };
}
```

A lookup answers `null` or `undefined` for an unknown or expired session. Test the answer and return `false` to refuse, or `{}` to accept a visitor without a user. Returning `null` or nothing refuses too, but `svelte-adapter-uws` up to `0.6.0-next.99` accepts it. `await` the lookup even if yours answers at once: a promise always passes a test.

The native client passes the token in the URL:
<!-- doc-code: ambient names="configure" -->
```js
configure({ url: 'wss://my-sveltekit-app.com/ws?token=...' });
```

## Refreshing session cookies on connect (Cloudflare Tunnel and friends)

If WebSockets work locally and on a bare server but fail behind Cloudflare Tunnel, check the upgrade response. Cloudflare Tunnel and other strict proxies can silently drop `Set-Cookie` from `101 Switching Protocols` responses.

The server may report an open connection while the client immediately sees `close 1006` without receiving a single frame.

Use an HTTP preflight to refresh cookies on connect.

1. Export an `authenticate` hook from `src/hooks.ws.{js,ts}`. It runs as a normal HTTP `POST /__ws/auth` before every upgrade (including reconnects), so cookies you set ride a `204 No Content` response that proxies route correctly.
2. Opt into the client preflight with `configure({ auth: true })`.

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
export const { open, close, message, unsubscribe, init, shutdown } = realtime();
export async function upgrade({ cookies }) {
  const session = await validateSession(cookies.session_id);
  return session ? { id: session.userId, name: session.name } : false;
}

export async function authenticate({ cookies }) {
  const session = await validateSession(cookies.get('session_id'));
  if (!session) return false;

  if (shouldRotate(session)) {
    cookies.set('session_id', rotate(session), {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/'
    });
  }
  return { id: session.userId, name: session.name };
}
```

```svelte
<!-- src/routes/+layout.svelte -->
<script>
  import { configure } from 'svelte-realtime/client';
  configure({ auth: true });
</script>
```

The client coalesces concurrent connects into a single in-flight preflight, treats `4xx` as terminal, and falls back to normal reconnect backoff on `5xx` and network errors.

> After two consecutive WebSocket open and close cycles within one second with no traffic, the client logs a single `console.warn` pointing here. A proxy dropping cookies can cause this pattern.
