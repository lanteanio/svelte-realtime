# Connection hooks

Use `configure()` on the client to react to WebSocket connection state changes.

```svelte
<!-- src/routes/+layout.svelte -->
<script>
  import { configure } from 'svelte-realtime/client';

  configure({
    onConnect() {
      // Reconnected after a drop
      invalidateAll();
    },
    onDisconnect() {
      showBanner('Connection lost, reconnecting...');
    }
  });
</script>
```

Call `configure()` once at app startup. The hooks fire on state transitions only (not on the initial connection).

| Option | Description |
|---|---|
| `url` | Full WebSocket URL for cross-origin or native app usage (e.g. `'wss://api.example.com/ws'`) |
| `auth` | `true` (or a custom path) to enable an HTTP preflight before each WebSocket upgrade so cookies set by the server's `authenticate` hook ride a normal HTTP response. Required behind Cloudflare Tunnel and other proxies that drop `Set-Cookie` on 101 responses. |
| `onConnect()` | Called when the WebSocket connection opens after a reconnect |
| `onDisconnect()` | Called when the WebSocket connection closes |
| `beforeReconnect()` | Called before each reconnection attempt (can be async) |
| `timeout` | App-wide RPC timeout in ms (default `30000`). Function declarations override it; per-call `.with({ timeout })` takes precedence over both. |
| `rpc.maxPending` | Calls that may await a response at once (default `256`, `0` disables); one more rejects at once with `OVERLOADED`, `scope: 'client'`, unsent. See [RPC admission](rpc-admission.md). |
| `protocolVersion` | Baked non-negative integer advertised before queued work on every connection. Pair it with the server range policy below. |
| `resumeGraceMs` | Stream resume-grace window in ms (default `60000`). See [Pause and resume without re-rehydrating](#pause-and-resume-without-re-rehydrating) below. Set to `0` to disable. |
| `resumeMaxCursorAgeMs` | Max outage in ms a reconnect trusts the retained replay cursor before rehydrating fully (default `60000`). See [Pause and resume without re-rehydrating](#pause-and-resume-without-re-rehydrating) below. Set to `0` to always rehydrate on reconnect. |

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

When the last subscriber of a stream unsubs, the stream releases its WebSocket subscription right away (giving the server back its slot, dropping the in-flight counter) but keeps the in-memory data model -- `currentValue`, the last seen `seq` / `version`, the pagination `cursor`, and any history -- for `resumeGraceMs` (default 60 seconds).

If a new `subscribe()` lands inside that window, the stream re-attaches its listeners and sends its retained sequence and version when available, so the server can apply the stream's resume policy. It tries the replay buffer, then an application log through `delta.fromSeq` when configured, then the loader.

A subscribe the server has not answered yet is released as soon as the answer arrives (a `loadMore()` page subscribes too, and is treated the same way), and a subscribe and unsubscribe in the same tick, as `get(store)` does, never reach the server.

When one tick releases a stream and subscribes another, as switching rooms does, the release goes out first unless another subscribe is still in flight. A release frame also waits while another stream's subscribe is still waiting for the server to name its topic, for at most the RPC timeout, so it does not arrive ahead of a subscribe to the same topic and cut it.

A stream whose socket bounces while still subscribed reconnects and gap-fills the same way, but only while the outage stays under `resumeMaxCursorAgeMs` (default 60 seconds).

After a longer outage -- a backgrounded tab, a device sleep, a tunnel drop -- the retained sequence number can point past data the server has since pruned by time, so a gap-fill would silently miss it; the stream instead drops the cursor and takes a full rehydrate, keeping the currently displayed value so there is no blank flash while the fresh data lands.

The same bound applies to a grace resume whose retained cursor has aged past it. It is independent of `resumeGraceMs` (which bounds the unsubscribe-retention window, a different axis); set `resumeMaxCursorAgeMs: 0` to always rehydrate on reconnect.

This is the default for two reasons:

1. **Pause/resume UIs work for free.** A `{#if active} <SubscribedComponent /> {/if}` toggle, or an `$effect` whose subscribe-arm flips on user action, keeps the previous value visible when the subscription resumes within the grace window. A stream with buffered history can catch up from that history.
2. **Browser back/forward feels instant.** Navigating away and back within the grace window restores the previous data immediately, while the server catches it up with an incremental answer or a fresh snapshot.

If the grace expires without a new subscriber, the data model resets and the next subscribe is a true cold start. Apps that prefer aggressive memory reclamation can shorten or disable the grace:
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

The typed `$live/*` imports and stream hydration are generated by the Vite plugin and only work inside a SvelteKit project. Outside SvelteKit, use `__rpc()` and `__stream()` directly. You get the same reconnection, offline queue, and batching - just without codegen and types.

Set `url` to bypass the default same-origin WebSocket URL.

Browser clients authenticate via cookies set during login. Native clients typically use a token instead. Your upgrade hook can support both:

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
export const { open, close, message, unsubscribe, init, shutdown } = realtime();
export function upgrade({ cookies, url }) {
  // Browser - cookie auth
  const session = cookies.session_id;
  if (session) return validateSession(session);

  // Native app - token auth via query string
  const token = new URL(url, 'http://n').searchParams.get('token');
  if (token) return validateToken(token);

  return false;
}
```

The native client passes the token in the URL:
<!-- doc-code: ambient names="configure" -->
```js
configure({ url: 'wss://my-sveltekit-app.com/ws?token=...' });
```

## Refreshing session cookies on connect (Cloudflare Tunnel and friends)

Cloudflare Tunnel and other strict edge proxies silently drop the `Set-Cookie` header on WebSocket `101 Switching Protocols` responses. The connection appears to open server-side, then the client immediately sees `close 1006` and never receives a single frame. The classic symptom for this in production: WebSockets work locally and on a bare server, then break the moment you put Cloudflare in front.

Use an HTTP preflight to refresh cookies on connect.

1. Export an `authenticate` hook from `src/hooks.ws.{js,ts}`. It runs as a normal HTTP `POST /__ws/auth` before every upgrade (including reconnects), so cookies you set ride a `204 No Content` response that proxies route correctly.
2. Opt into the client preflight with `configure({ auth: true })`.

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
export const { open, close, message, unsubscribe, init, shutdown } = realtime();
export function upgrade({ cookies }) {
  const session = validateSession(cookies.session_id);
  return session ? { id: session.userId, name: session.name } : false;
}

export function authenticate({ cookies }) {
  const session = validateSession(cookies.get('session_id'));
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

> **Detector:** if the client sees two consecutive WebSocket open->close cycles inside one second with no traffic, it logs a one-shot `console.warn` pointing at this section. That is the Cloudflare-Tunnel-eating-cookies fingerprint.
