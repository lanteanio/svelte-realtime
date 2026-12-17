# Pipes

Composable server-side stream transforms for initial data. Fixed-source `live.derived()` also applies context-free pipes (`pipe.sort`, `pipe.limit`, `pipe.join`) to shared recomputes, and rejects `pipe.filter()` (always treated as per-subscriber `(ctx, item)`) and ctx-taking custom transforms. Use the stream's `transform` option for live publish projection. When using the Vite plugin, inline the wrapped stream declaration in its exported initializer so the plugin can generate its subscription stub.

```js
// src/live/notifications.js
import { live, pipe, LiveError } from 'svelte-realtime/server';

export const myNotifications = pipe(
  live.stream((ctx) => {
    if (!ctx.user?.id) throw new LiveError('UNAUTHENTICATED');
    return `notifications:${ctx.user.id}`;
  }, async (ctx) => {
    return db.notifications.forUser(ctx.user.id);
  }, { merge: 'crud', key: 'id' }),

  pipe.filter((ctx, item) => !item.dismissed),
  pipe.sort('createdAt', 'desc'),
  pipe.limit(20),
  pipe.join('authorId', async (id) => db.users.getName(id), 'authorName')
);
```

A loader that filters by user does not filter live events. The topic does.

| Transform | Initial data | Live events |
|-----------|-------------|-------------|
| `pipe.filter(predicate)` | Filters the array (per-subscriber) | Initial data only |
| `pipe.sort(field, dir)` | Sorts the array | Initial data & fixed `live.derived` |
| `pipe.limit(n)` | Slices to N items | Initial data & fixed `live.derived` |
| `pipe.join(field, resolver, as)` | Enriches each item | Initial data & fixed `live.derived` |

Piped functions preserve all stream metadata. The client receives already-transformed data.
