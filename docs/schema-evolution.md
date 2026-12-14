# Schema evolution

Versioned streams with declarative migration functions. When you change a data shape, old clients receive migrated data automatically.
<!-- doc-code: ambient names="live" -->
```js
export const todos = live.stream('todos', async (ctx) => {
  return db.todos.all();
}, {
  merge: 'crud',
  key: 'id',
  version: 3,
  migrate: {
    // v1 -> v2: add priority field
    1: (item) => ({ ...item, priority: item.priority ?? 'medium' }),
    // v2 -> v3: rename 'done' to 'completed'
    2: (item) => {
      const { done, ...rest } = item;
      return { ...rest, completed: done ?? false };
    }
  }
});
```

The Vite plugin includes the stream version in the client stub. On reconnect, the client sends its version. If the server is ahead, migration functions chain in order (v1 -> v2 -> v3). If versions match, no migration runs.

## Try a migration

A migration normally only runs when an old client reconnects to a new server, so you cannot see it in a fresh tab. `subscribeAt(stream, { schemaVersion })` from `svelte-realtime/testing/client` subscribes as if it were a client at that older version. The server runs the migration functions and the returned store shows the result. Use it for demos and end-to-end tests.

```svelte
<script>
  import { todos } from '$live/todos';
  import { subscribeAt } from 'svelte-realtime/testing/client';

  // Production store at the current server version (no migration on its responses).
  // Parallel stores pretending to be stale clients - each triggers the migrate
  // chain forward from its declared schemaVersion to the server's current version.
  const todosAsV1 = subscribeAt(todos, { schemaVersion: 1 });
  const todosAsV2 = subscribeAt(todos, { schemaVersion: 2 });
</script>

<section>
  <h3>Live (v3): {JSON.stringify(todos.current)}</h3>
  <h3>Stale v1 client would see: {JSON.stringify(todosAsV1.current)}</h3>
  <h3>Stale v2 client would see: {JSON.stringify(todosAsV2.current)}</h3>
</section>
```

For dynamic streams, call the factory first and pass the cached store:

```js
import { messages } from '$live/chat';
import { subscribeAt } from 'svelte-realtime/testing/client';

const v1Messages = subscribeAt(messages('room-1'), { schemaVersion: 1 });
```

**Faithful production semantics.** Migration is applied ONCE on the initial subscribe response, just as in production. Subsequent live publishes arrive as raw current-version events and merge into the migrated base, exactly as a real reconnected stale client would experience - the panel shows the migrated initial state, then forward-merges new events at the server's current shape.

Use `svelte-realtime/testing/client` to simulate an older client catching up after a long disconnect. Production clients negotiate their schema version automatically.
