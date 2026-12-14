# Feature flags

Use `live.flag()` to declare a server-controlled value that every client reads as a readable store. A flag is a thin wrapper over `live.stream`: it declares a `merge: 'set'` topic carrying the value, and `.set(value)` pushes a new value to every subscriber.

```js
// src/live/flags.js
import { live } from 'svelte-realtime/server';

export const maintenance = live.flag('flag:maintenance', false);
```

Flip it from any handler - the `.set(value)` call publishes through the framework-owned platform, so the new value reaches every local subscriber and relays across the cluster when a bus is wired:
<!-- doc-code: ambient names="live" -->
```js
export const toggleMaintenance = live(async (ctx, on) => {
  maintenance.set(on);
});
```

On the client, the flag is a readable store carrying the current value:

```svelte
<script>
  import { maintenance } from '$live/flags';
</script>

{#if maintenance.current}
  <Banner>Down for maintenance</Banner>
{/if}
```

`.set(value)` requires that the platform has been captured (`realtime().init`, `setCronPlatform`, or `_activateDerived` from your `hooks.ws.js` `init({ platform })` hook) - the same wiring cron and the top-level `publish()` helper need. Read the current value on the server with `.get()`.

## Share a flag across workers

Flags are cluster-consistent by default. A single-entry shared replay buffer is enabled automatically, so a `.set()` on any replica writes the cluster-shared buffer, and a client that connects fresh - to any replica, including one that never set the flag locally - is served the cluster-latest value on connect.

Already-subscribed clients stay in sync wherever they connected, because `.set()` relays the update across the cluster. Pass a custom `replay` object (for example `{ replay: { size: 5 } }`) to size the buffer, or `{ replay: false }` to opt out - a single-process app loses nothing by opting out, since the locally cached value is authoritative in one process.

On every running replica an internal watcher keeps the cached value behind `.get()` fresh from boot.

The watcher starts when the registry module loads, before anything imports the flag or subscribes to it. A `set` relayed from any replica updates the cached value within a tick, so `.get()` is current on every running instance.

A replica that started after the last `set` has not received it yet. To read the right value there at once, use the asynchronous `getLatest()`, which reads the shared buffer directly:

```js
const on = await maintenance.getLatest();
```
