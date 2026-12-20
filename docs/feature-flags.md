# Feature flags

Declare a server-controlled value with `live.flag()`. Clients read it as
a store. Each flag wraps a `live.stream` topic with `merge: 'set'`, so
`.set(value)` replaces the value for every subscriber.

```js
// src/live/flags.js
import { live } from 'svelte-realtime/server';

export const maintenance = live.flag('flag:maintenance', false);
```

Any handler can change the flag. Realtime publishes the update through
the server platform to all local subscribers. A configured bus relays it
to the other replicas.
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

Read the flag on the server with `.get()`. Before calling `.set(value)`,
make the platform available through `realtime().init`. With custom
`hooks.ws.js` hooks, call `setCronPlatform` or `_activateDerived` from
`init({ platform })`. Cron and the top-level `publish()` helper use the
same setup.

## Share a flag across workers

Flags are cluster-consistent by default. A single-entry shared replay buffer is enabled automatically, so a `.set()` on any replica writes the cluster-shared buffer, and a client that connects fresh - to any replica, including one that never set the flag locally - is served the cluster-latest value on connect.

Already-subscribed clients stay in sync wherever they connected, because `.set()` relays the update across the cluster. Pass a custom `replay` object (for example `{ replay: { size: 5 } }`) to size the buffer, or `{ replay: false }` to opt out - a single-process app loses nothing by opting out, since the locally cached value is authoritative in one process.

On every running replica an internal watcher keeps the cached value behind `.get()` fresh from boot.

The registry installs the watcher before anything subscribes to the flag. With a [sharded Redis bus](redis.md), `realtime({ bus })` follows the flag topic during startup. A relayed `set` updates the value returned by `.get()` even on a worker with no connected clients.

A replica that started after the last `set` has not received it yet. To read the right value there at once, use the asynchronous `getLatest()`, which reads the shared buffer directly:

```js
const on = await maintenance.getLatest();
```
