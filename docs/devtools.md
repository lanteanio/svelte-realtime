# DevTools

In Vite dev mode the plugin adds an overlay that shows active streams, RPC history and connection status. Open it with the DevTools button or `Ctrl+Shift+L`. Close or Escape returns focus to the control that opened it. The panel does not trap focus.

Production builds contain no overlay and no keyboard listener, and `__devtools` is `null`. The instrumentation needs `import.meta.env.DEV === true` and a falsy `import.meta.env.PROD`, so importing `configureDevtools` without a bundler has no effect either.

Vite production builds can also remove recording hooks for streams, RPCs and smoothed entities.
In these builds, unbatched RPC replies settle the original promise directly. Runtime
errors and invariant checks still work with DevTools disabled.

## Theme and language

The overlay uses a fixed dark theme for contrast. In forced-color mode it
uses system colors. To customize the theme, set these CSS variables on
the document root and check that text and focus indicators remain legible.

| Element | CSS variables |
| --- | --- |
| Surfaces and borders | `--svr-dt-surface`, `--svr-dt-raised`, `--svr-dt-border` |
| Text and accents | `--svr-dt-text`, `--svr-dt-muted`, `--svr-dt-accent` |
| Status | `--svr-dt-success`, `--svr-dt-warning`, `--svr-dt-error` |
| Focus indicator | `--svr-dt-focus` |

Use `configureDevtools` from `svelte-realtime/devtools` in development to set
`locale`, optional `direction` (`ltr` or `rtl`), and a `messages` map from English
labels to translated labels. Numbers and event times use the configured Intl locale; untranslated labels and relative ages stay English with `lang="en"` and left-to-right reading.
With translated messages, labels and relative ages use that locale and its reading direction; runtime identifiers have independent bidirectional isolation.

## Streams

The Streams tab lists every store currently mounted on the page. For each one it shows:

| Field | Meaning |
|---|---|
| topic | Omitted with character-count metadata by default; the raw wire topic appears only during explicit unsafe payload capture. |
| merge | The store's merge strategy (`crud`, `latest`, `set`, `presence`, `cursor`). |
| subs | Active subscriber count; the entry disappears when this hits zero. |
| Last event | Event name of the most recent pub/sub frame and its localized relative age (`12 seconds ago` in English). |
| err | Stable error code plus an omitted-message marker by default; cleared on recovery. |

**Click any stream row to expand its most recent 20 envelopes.** The safe
default shows time, event name, and metadata such as value type, field count,
or array/string length; it does not retain the payload value.

- **Pause** is on at each page load. Turn it off to capture events. Turning it on again stops capturing without affecting the live `Last event:` timestamp.
- **Clear events** empties every stream ring and offers Undo clear for 30 seconds. Undo merges new arrivals within the 20-event cap. Another clear replaces the snapshot, and disabling unsafe capture purges it.
- **Raw** affects payload rendering only when unsafe capture is enabled. The setting persists via `localStorage`.

## Privacy

DevTools is metadata-only by default across every retained
surface: RPC args/results, pending calls, fire-and-forget args, stream topics,
stream payloads, stream error messages, and Smooth topic/self identifiers. Object property values are not
read; own property names may be enumerated only to count fields, but the names
are never retained. Bare strings become type/length metadata. Unreadable or
revoked proxies degrade to metadata instead of affecting the observed call.
This closes the credential gap that a key denylist cannot close.

Payload inspection is an explicitly unsafe, development-only opt-in:

```js
import { __devtools } from 'svelte-realtime/client';
if (__devtools) {
  __devtools.unsafeCapturePayloads = true;
  __devtools.redactKeys.add('paymentMethod');
  __devtools.redactKeys.add('ssn');
}
```

The opt-in applies case-insensitive exact-key redaction: `token` matches but
`sessionToken` does not. Bare strings, including echoed error text, have no key
to redact. Keep it off on shared machines, recorded demos, or pages that load
untrusted scripts. Capture stops at depth 5 and at 50 items per array.

Disabling `unsafeCapturePayloads` immediately purges payloads
from history, pending calls, volatile sends, topics, errors, stream previews,
undo snapshots, and visible previews.

Pending calls retain their path and start
time so later results enter History as metadata only, even after capture is re-enabled.
Disconnect also clears captures, disables unsafe capture, and pauses streams.
Use Clear captured data or `__devtools.clear()` when changing accounts on the
same connection.

## RPC and connection

The RPC tab shows pending calls (with elapsed time) and a 50-entry ring buffer of recent results (ok/err, duration).

The Connection tab shows the bound connection state, time since its transition, stable failure class/code, recovery guidance, and counters. The header also shows the state. External close reasons and authentication text are never retained. Opening DevTools does not create a connection.

## Smooth streams

The Smooth tab is a per-stream inspector for `live.smooth` views (multiplayer prediction + lag compensation).

| Value | Meaning |
| --- | --- |
| `predicting` | Prediction runs. `Prediction paused - waiting for resync` means the command window is full; it resumes after the next acknowledgement. |
| `unacked` / `windowCap` | Commands the server has yet to acknowledge, and how many fit. |
| `divergence`, `easing` | Size of the last correction, and whether it is still being smoothed out. |
| `interp delay` | How far in the past remote entities are drawn. |
| `synced` | Whether the client knows the server clock. |

The tab also counts remote entities. It reads the channel's `stats()` only while it is open, so a smoothed view costs nothing until then.

## Turn it off
<!-- doc-code: ambient names="realtime" -->
```js
realtime({ devtools: false })
```
