# Pipes

Use pipes to transform initial data on the server. To project live publishes, use the stream's `transform` option.

A fixed-source `live.derived()` also runs `pipe.sort`, `pipe.limit` and `pipe.join` when it recomputes shared data. These transforms need no subscriber context.

Shared recomputes reject custom transforms that take `ctx`. They always reject `pipe.filter()` because its `(ctx, item)` predicate runs per subscriber.

With the Vite plugin, write the wrapped stream declaration inline in the exported initializer so the plugin can generate its subscription stub.

```js
// src/live/notifications.js
import { live, pipe } from 'svelte-realtime/server';

export const myNotifications = pipe(
  live.stream((ctx) => `notifications:${ctx.user.id}`, async (ctx) => {
    return db.notifications.forUser(ctx.user.id);
  }, { merge: 'crud', key: 'id', access: live.access.owner() }),

  pipe.filter((ctx, item) => !item.dismissed),
  pipe.sort('createdAt', 'desc'),
  pipe.limit(20),
  pipe.join('authorId', async (id) => db.users.getName(id), 'authorName')
);
```

The `pipe.filter` predicate may be async. It then runs for all rows at once, and the rows keep their order. If it throws or rejects, the load fails and the subscriber gets the error.

A loader that filters by user does not filter live events. The topic does.

Piped streams skip [`delta.diff`](delta-sync.md#delta-sync). Sorting and limiting only the changed rows could leave the wrong items in view. If the client's version is stale or the server cannot verify it, the loader rebuilds the full list, even when the client also sends a sequence number.

A matching version can still return `unchanged` when no replay check is required. A sequence-only resume uses replay or `delta.fromSeq` as usual. These events follow the same rules as live events and skip the pipes.

| Transform | Initial data | Live events |
|-----------|-------------|-------------|
| `pipe.filter(predicate)` | Filters the array (per-subscriber) | Initial data only |
| `pipe.sort(field, dir)` | Sorts the array | Initial data & fixed `live.derived` |
| `pipe.limit(n)` | Slices to N items | Initial data & fixed `live.derived` |
| `pipe.join(field, resolver, as)` | Enriches each item | Initial data & fixed `live.derived` |

**`pipe.filter()` is no access control.** It filters the first load only. A row that is added or changed later goes to every subscriber of the topic. If each user may see only their own rows, give each user a topic, as the example above does with `` `notifications:${ctx.user.id}` ``, and publish each row to the topic of its owner. See [access control](access-control.md).

Piped functions preserve all stream metadata. The client receives already-transformed data.
