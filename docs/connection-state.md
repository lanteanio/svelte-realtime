# Connection state stores

Reactive stores from `svelte-realtime/client` render connection state without app-side WebSocket plumbing. `status` and `failure` are the adapter's stores, read from the connection the client is bound to, so after a [close for good](error-handling.md#connection-closed-for-good) they keep reporting it instead of opening a new connection.

```svelte
<script>
  import { status, failure, quiescent, health } from 'svelte-realtime/client';
</script>

{#if health.current === 'degraded'}
  <Banner severity="warn">Real-time updates paused, reconnecting...</Banner>
{:else if failure.current?.class === 'TERMINAL'}
  <Banner severity="error">Session expired. <a href="/login">Sign in again</a></Banner>
{:else if failure.current?.class === 'THROTTLE'}
  <Banner severity="warn">Server is busy. Reconnecting more slowly...</Banner>
{:else if status.current === 'disconnected' || status.current === 'connecting'}
  <Banner severity="info">Connecting...</Banner>
{/if}

{#if !quiescent.current}
  <Spinner />
{/if}
```

| Store | Type | Behavior |
|---|---|---|
| `status` | `'connecting' \| 'open' \| 'suspended' \| 'disconnected' \| 'failed'` | Connection state machine. `suspended` = tab in background; `failed` = [closed for good](error-handling.md#connection-closed-for-good) (`close()`, a terminal close code, a rejected auth preflight or exhausted retries) |
| `failure` | `{ kind, class, code, diagnosticReason } \| null` | Cause of the most recent non-open transition. `class` is `TERMINAL` (auth) / `EXHAUSTED` (max retries) / `THROTTLE` (4429) / `RETRY` / `DRAIN` (server restart advisory) / `AUTH` (HTTP preflight; carries `status` instead of `code`). Cleared on next `'open'`. Not set on intentional `close()` |
| `quiescent` | `CurrentReadable<boolean>` | `true` when every active stream has settled (initial load + all reconnects). Continuous signal - a `false -> true` transition after a reconnect cycle marks "everything caught up" |
| `health` | `'healthy' \| 'degraded'` | System-wide health, sourced from `degraded` / `recovered` events on the `__realtime` topic. Stays `'healthy'` until something publishes - typically the extensions package's pub/sub bus circuit breaker |
| `degradation` | `CurrentReadable<{ active, mitigation, recovery }>` | Server breaker state, optional application message code and parameters, affected operations and retry or recovery hints. |

`failure` and `quiescent` are pure additions; apps that don't use them pay nothing. `health` lazily subscribes to `__realtime` only while observed; plain `.current` reads do not subscribe.

A `degraded` event makes `degradation.current.active` true even if there is no mitigation. The WebSocket may still be open. Use `mitigation.streams` and `mitigation.rpcs` to identify affected operations. A `recovered` event clears mitigation and ends the outage. Clear the retry deadline and apply any `recovery.clearCache` and `recovery.refetch` hints. A refetch while already healthy is a refresh request. It does not start another outage. The broader `health` store can still reflect flow control, document sync or prediction problems.

Both events can carry `messageKey` and `messageParams`. The app chooses the language and supplies a generic localized fallback for a missing or unknown key. The component below accepts an application formatter as a prop.

```svelte
<script>
  import { degradation } from 'svelte-realtime/client';
  let { formatNotice } = $props();
</script>

{#if degradation.current.active}
  {@const notice = degradation.current.mitigation}
  <p>{formatNotice(notice?.messageKey, notice?.messageParams)}</p>
{/if}
```

Use ASCII letters, digits, dots, underscores or hyphens for codes and parameter names, up to 128 bytes each. Parameters are a plain object with at most 64 entries and 4096 serialized UTF-8 bytes. Values can be strings of up to 1024 UTF-8 bytes, finite numbers, booleans or null. Invalid fields are omitted independently. When upgrading, replace `bannerCopy` with application codes and parameters on both transitions. The client discards legacy display text.

Keep the notice region mounted with `role="status"`, `aria-live="polite"`, and `aria-atomic="true"`; update its text only on degradation and recovery transitions. Describe unavailable actions with `aria-describedby`.

A control that may hold focus stays focusable with `aria-disabled="true"`; its action handler must refuse activation, including form submission. Native `disabled` removes focus from a focused control, so reserve it for controls that cannot hold focus at that moment.

Recovery should restore availability without moving focus. Derive a retry deadline once from the degraded event's receipt time plus `retryAfterMs`, and render its elapsed countdown outside the live region so timer updates are not announced.

Because the degraded event is pushed with the de-herd window, the `degradation` store (and the `health` flip) update after this client's own random delay, so a fleet ramps its reactions across the cooldown instead of retrying in lockstep.

Apps that need richer health detail (reason strings, timestamps) can listen to the topic directly:

```js
import { on } from 'svelte-adapter-uws/client';
on('__realtime').subscribe((envelope) => { /* full payload */ });
```
