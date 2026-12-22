# Connection state stores

Use the reactive stores from `svelte-realtime/client` to show connection state. The adapter's `status` and `failure` stores follow the connection the client is bound to.

After a [close for good](error-handling.md#connection-closed-for-good), reading these stores reports the final state without opening another connection.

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
| `status` | `'connecting' \| 'open' \| 'suspended' \| 'disconnected' \| 'failed'` | A background tab can be `'suspended'`. A connection [closed for good](error-handling.md#connection-closed-for-good) reports `'failed'`. |
| `failure` | `Failure \| null` | Cause of the most recent transition to a non-open state. Clears on the next `'open'` and on an intentional `close()`. |
| `quiescent` | `CurrentReadable<boolean>` | `true` when all active streams have settled. After a reconnect, the change from `false` to `true` means every stream has caught up. |
| `health` | `'healthy' \| 'degraded' \| 'outdated' \| 'incompatible'` | Starts healthy. Protocol notices take precedence over temporary problems. |
| `degradation` | `CurrentReadable<{ active, mitigation, recovery }>` | Server breaker state, optional application message code and parameters, affected operations and retry or recovery hints. |

`failure` and `quiescent` add no overhead when unused. `health` subscribes lazily to `__realtime`. A plain `.current` read does not subscribe.

**Why a connection closed**

An intentional `close()`, a terminal close code, a rejected auth preflight or exhausted retries can leave `status` at `'failed'`.

Inspect `failure.current` for details. WebSocket failures include `{ kind, class, code, diagnosticReason }`. They can also include [`wireMismatch`](reconnection.md) when client and server speak different wire revisions. HTTP preflight failures carry `status` in place of `code`.

| `class` | Meaning |
| --- | --- |
| `TERMINAL` | The server rejected the connection, for example after an authentication failure. |
| `EXHAUSTED` | The client reached its retry limit. |
| `THROTTLE` | The server requested slower retries with code 4429. |
| `RETRY` | The client is reconnecting after a temporary interruption. |
| `DRAIN` | The server advised clients to reconnect before a drain or restart. |
| `AUTH` | The HTTP authentication preflight failed. |

**Show a service interruption**

The extensions package's pub/sub bus circuit breaker can publish `degraded` and `recovered` events on `__realtime`. The WebSocket may stay open throughout the outage.

The client needs no setup. The server has to [give the bus a `breaker` and call `bus.hooks.open(ws, ctx)`](redis.md#tell-clients-about-a-redis-outage) in its `open` hook. Without both, no notice arrives.

- On `degraded`, `degradation.current.active` becomes `true` even without mitigation. Check `mitigation.streams` and `mitigation.rpcs` for affected operations.
- On `recovered`, the outage ends and mitigation clears. Clear your retry deadline and apply any `recovery.clearCache` and `recovery.refetch` hints.

A refetch while healthy requests a refresh without starting an outage. The broader `health` store can still report problems with flow control, document synchronization or prediction.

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

When upgrading, replace `bannerCopy` with `messageKey` and `messageParams` on both transitions. The client discards legacy display text and omits invalid fields independently.

| Field | Limits |
| --- | --- |
| Message codes and parameter names | Up to 128 bytes each. Use ASCII letters, digits, dots, underscores or hyphens. |
| `messageParams` | Plain object with up to 64 entries and 4,096 UTF-8 bytes when serialized. |
| Each parameter value | A string of up to 1,024 UTF-8 bytes, a finite number, a boolean or `null`. |

An invalid parameter causes the client to omit the whole `messageParams` object.

Keep the notice region mounted with `role="status"`, `aria-live="polite"` and `aria-atomic="true"`. Update the text only on degradation and recovery transitions. Describe unavailable actions with `aria-describedby`.

For a control that may hold focus, use `aria-disabled="true"` and block activation in the handler, including form submission. Native `disabled` removes focus, so reserve it for controls that cannot hold focus at that moment.

Recovery should restore availability without moving focus. Derive a retry deadline once from the degraded event's receipt time plus `retryAfterMs`, and render its elapsed countdown outside the live region so timer updates are not announced.

If the `degraded` event includes a jitter window, each client waits a random time before updating `degradation` and `health`. This spreads retries across the cooldown.

Apps that need richer health detail (reason strings, timestamps) can listen to the topic directly:

```js
import { on } from 'svelte-adapter-uws/client';
on('__realtime').subscribe((envelope) => { /* full payload */ });
```
