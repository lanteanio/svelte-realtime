# Schema evolution

Versioned streams with declarative migration functions. When a tab reports an older version of a stream, the server runs the functions on the rows of its answer.

Each `migrate` function must return a row synchronously. An `async` function is refused when the stream is declared. If a function returns a promise anyway, that subscriber receives an error; other subscriptions continue.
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
      return { ...rest, completed: item.completed ?? done ?? false };
    }
  }
});
```

**The functions run on the rows that your loader returns today.** After a deploy these usually have the new shape already, and only the tab is old. So every function has to leave a new row as it is: `item.completed ?? done ?? false` keeps a finished todo finished, while `done ?? false` alone would show it as open.

A tab that reconnects sends the version of its last answer. If the server is ahead, the functions chain in order (v1 -> v2 -> v3) over that one answer. If the versions match, or the tab sends none, no function runs. Live events and pages from `loadMore()` are not changed.

## Rename, retype or remove a field

The functions lead forward. The code in an open tab still reads `done` and does not know `completed`, so after a rename it shows every todo as open until somebody reloads the page. A new field with a default is no problem. For any other change do one of these:

- Send both fields for one release, in the rows and in every event you publish. Then `migrate` has to keep `done` as well.
- Raise a plain number in `configure({ protocolVersion })` and `realtime({ protocolVersion })`, and ask for a reload when [`health`](connection-state.md) becomes `'outdated'`. With a [range policy](connection-hooks.md#coordinated-protocol-rollout-and-rollback) raise `minimum` as well and look for `'incompatible'`: a policy never gives `'outdated'`.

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

The panel migrates the initial subscription response once. That gives you the same starting state a stale client sees after reconnecting in production. Each live event then merges into that state in the server's current format, with no further migration.

Use `svelte-realtime/testing/client` to simulate an older client catching up after a long disconnect. Test with rows in the old and in the new shape.
