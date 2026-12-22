# Channels

A channel delivers events from the moment you subscribe. It has no initial value and the server keeps nothing. Each subscriber of this one keeps the last 20 notices it received.

```js
// src/live/notices.js
// realtime-allow-public
import { live } from 'svelte-realtime/server';

export const notices = live.channel('notices:lobby', { merge: 'latest', max: 20 });

export const announce = live((ctx, text) => {
  ctx.publish('notices:lobby', 'notice', { text: String(text).slice(0, 200) });
});
```

```svelte
<script>
  import { notices, announce } from '$live/notices';
</script>

<button onclick={() => announce('Maintenance at noon')}>Announce</button>

{#each notices.current ?? [] as notice}
  <p>{notice.text}</p>
{/each}
```

Dynamic channels work the same way:
<!-- doc-code: ambient names="live" -->
```js
export const cursors = live.channel(
  (ctx, docId) => 'cursors:' + docId,
  { merge: 'cursor' }
);
```

An entry of a `presence` channel stays until your app publishes `leave` for its key, an entry of a `cursor` channel until `remove`. Closing the tab publishes neither, and a subscriber that misses the event keeps the entry, also across a reconnect. To show who is here, use [room presence](rooms.md). To show who is typing, use the [typing field](multiplayer.md#typing) of a room. For cursors that clear themselves, set `cursors: true` on a [multiplayer room](multiplayer.md). All of these end when a visitor disconnects.

For high-frequency streams where a missed frame is acceptable (telemetry pings, raw cursor positions you don't need replayed on reconnect), set `volatile: true` on the stream:
<!-- doc-code: ambient names="live" -->
```js
export const cursors = live.stream(
  (ctx, roomId) => `room:${roomId}:cursors`,
  loader,
  { merge: 'cursor', volatile: true }
);
```

Two effects: per-event seq stamping is skipped for the topic (so reconnect with `lastSeenSeq` won't try to backfill), and the option declares intent at the call site. Wire-level "drop on backpressure" is the adapter's default behavior already - uWS auto-skips a subscriber whose outbound buffer is over `maxBackpressure` (default 1 MB). Cannot combine with `coalesceBy` (queue vs drop - different intents) or `replay` (volatile messages aren't buffered for resume).
