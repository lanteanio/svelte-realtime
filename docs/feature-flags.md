# Feature flags

Declare a server-controlled value with `live.flag()`. Clients read it as
a store. Each flag wraps a `live.stream` topic with `merge: 'set'`, so
`.set(value)` replaces the value for every subscriber.

```js
// src/live/flags.js
// realtime-allow-public: every client may read the flag
import { live } from 'svelte-realtime/server';

export const maintenance = live.flag('flag:maintenance', false);
```

Any handler can change the flag. Realtime publishes the update through
the server platform to all local subscribers. A configured bus relays it
to the other replicas.

Changing a flag is an admin action. Put it in a module with its own
[guard](module-auth.md). In `flags.js` that guard would also stop everybody
else from reading the flag. The comment there turns off the build warning
about the missing guard.

```js
// src/live/admin.js
import { live, guard, LiveError } from 'svelte-realtime/server';
import { maintenance } from './flags.js';

export const _guard = guard((ctx) => {
  if (ctx.user?.role !== 'admin') throw new LiveError('FORBIDDEN', 'Admin only');
});

export const setMaintenance = live(async (ctx, on) => {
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

With several workers this needs a [Redis bus](redis.md) and a replay store that all of them share. Between `CLUSTER_WORKERS` threads without either, open pages get a new value, but `.get()` on the other workers keeps the old one, and so does a page that is opened there. Without the shared store, two workers that set a flag [at the same moment](clustering.md#two-workers-at-the-same-moment) can leave open pages with different values. See [what server code sees of other workers](clustering.md#what-server-code-sees-of-other-workers).

Already-subscribed clients stay in sync wherever they connected, because `.set()` relays the update across the cluster. Pass a custom `replay` object (for example `{ replay: { size: 5 } }`) to size the buffer, or `{ replay: false }` to opt out - a single-process app loses nothing by opting out, since the locally cached value is authoritative in one process.

`.get()` answers at once from memory. On every running replica an internal watcher takes in each `set` as it arrives.

The registry installs the watcher before anything subscribes to the flag. With a [sharded Redis bus](redis.md), `realtime({ bus })` follows the flag topic during startup. A relayed `set` updates the value returned by `.get()` even on a worker with no connected clients.

### How far `.get()` can be behind

A `set` can fail to arrive: Redis was away for a moment, the replica started later, or two replicas set the flag at the same time. So `.get()` also compares its value with the shared buffer. A call that comes 10 seconds or more after the last read starts a new one in the background and returns the value at hand. A later call returns the corrected value. If the read fails, the value stays and the next read follows after the same interval. If it gets no answer, the next one can start after 30 seconds. Only `set` events count; other events on the topic do not change the value.

Code that calls `.get()` often is therefore right again about 10 seconds after Redis is back. Code that asks rarely, such as a job every five minutes or the first call after a start, can get an old answer once. Use the asynchronous `getLatest()` there and wherever a wrong answer matters. It reads the shared buffer directly:

```js
const on = await maintenance.getLatest();
```

This needs a buffer that all replicas share, such as `redis/replay` or `postgres/replay` from `svelte-adapter-uws-extensions`. The in-memory replay plugin knows only the values that were set in its own process, so `.get()` does not read it. The same goes for a flag with `{ replay: false }`. A `set` that the shared buffer did not store is not kept: `.get()` returns to the stored value, and so do the pages, which load again once the buffer accepts writes. Call `set` again then. The refused write is reported as [`replay.publish.incomplete`](errors.md#diagnostic-replay.publish.incomplete).
