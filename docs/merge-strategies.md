# Merge strategies

The `merge` option on `live.stream()` controls how live pub/sub events are applied to the store. Streams, rooms, multiplayer rooms, derived streams and channels reject unknown merge strategies at declaration. Choose `crud`, `latest`, `set`, `presence` or `cursor`.

## crud (default)

Handles `created`, `updated`, `deleted` events. The store maintains an array, keyed by `id` (configurable with `key`).

Set `max` to cap the buffer size and drop the oldest items when exceeded (useful for live feeds with `prepend: true`). The cap applies to snapshots, hydration, live events, and pagination.

Keyed streams ignore rows missing their key field and report the stream path and key once in development; explicit `null` keys remain valid.
<!-- doc-code: ambient names="live" -->
```js
// Server
export const todos = live.stream('todos', async (ctx) => {
  return db.todos.all();
}, { merge: 'crud', key: 'id' });

export const addTodo = live(async (ctx, text) => {
  const todo = await db.todos.insert({ text });
  ctx.publish('todos', 'created', todo);
  return todo;
});
```

```svelte
<!-- Client -->
<script>
  import { todos, addTodo } from '$live/todos';
</script>

{#each todos.current as todo (todo.id)}
  <p>{todo.text}</p>
{/each}
```

### Ordering writes to one row

Clients apply `created`, `updated` and `deleted` in arrival order, including duplicates. Two replicas can deliver absolute values in opposite orders to different clients. By default, each client keeps the last value it received.

For ordered writes, have the publisher set a monotonic revision from a shared store and specify `rowVersion: 'rev'`. Two writes can share the same millisecond, so a wall clock alone is insufficient.

| Incoming row | What happens |
| --- | --- |
| `created` or `updated` | Ignore versions at or below the current row's version. |
| `deleted` | Ignore older deletes. Deleting a row also removes its version, so a repeated `created` can bring it back. |
| Version absent or incomparable | Apply in arrival order. |

Use numbers or fixed-width strings such as `'0009'` and `'0010'`. Strings compare character by character, so `'10'` sorts before `'9'`. Dropped events emit no value notification in Node or in a browser animation frame. Pending optimistic mutations settle as usual.

`seq` only advances the resume cursor. It keeps the highest sequence until the next subscribe answer sets it. If the socket drops before an earlier event arrives, the next resume skips it.

This option only applies to CRUD. A `set` stream keeps the last arrival and a `latest` stream lists a repeated event again.

## latest

Ring buffer of the last N events. Good for activity feeds and logs. An event published while the loader runs reaches the client both in the snapshot and live, and is listed twice; give events an id and dedupe on it where that matters.
<!-- doc-code: ambient names="live" -->
```js
export const activity = live.stream('activity', async (ctx) => {
  return db.activity.recent(100);
}, { merge: 'latest', max: 100 });
```

## set

Replaces the entire value. Good for counters, status indicators, and aggregated data.
<!-- doc-code: ambient names="live" -->
```js
export const stats = live.stream('stats', async (ctx) => {
  return { users: 42, messages: 1337 };
}, { merge: 'set' });
```

With more than one server instance, two concurrent writes can reach browsers in opposite order, and a `'set'` stream shows whichever arrived last. For a value that several people change at once, use a `crud` stream with one row and `rowVersion` set to a number that only grows (for example, the counter itself):

<!-- doc-code: ambient names="live" -->
```js
const topic = 'count';

export const counter = live.stream(topic, async () => {
  const n = await db.counter.get();
  return [{ id: 1, n }];
}, { merge: 'crud', key: 'id', rowVersion: 'n' });

export const increment = live(async (ctx) => {
  const n = await db.counter.increment();
  ctx.publish(topic, 'updated', { id: 1, n });
  return n;
});
```

## presence

Tracks connected users with `join` and `leave` events. Items are keyed by `.key`.
<!-- doc-code: ambient names="live" -->
```js
export const presence = live.stream(
  (ctx, roomId) => 'presence:' + roomId,
  async (ctx, roomId) => [],
  { merge: 'presence' }
);

export const join = live(async (ctx, roomId) => {
  ctx.publish('presence:' + roomId, 'join', { key: ctx.user.id, name: ctx.user.name });
});
```

```svelte
<script>
  import { presence } from '$live/room';
  let { data } = $props();
  const users = $derived(presence(data.roomId));
</script>

{#each users.current as user (user.key)}
  <span>{user.name}</span>
{/each}
```

Events: `join` (add/update by key), `leave` (remove by key), `set` (replace all).

## cursor

Tracks cursor positions with `update` and `remove` events. Items are keyed by `.key`.
<!-- doc-code: ambient names="live" -->
```js
export const cursors = live.stream(
  (ctx, docId) => 'cursors:' + docId,
  async (ctx, docId) => [],
  { merge: 'cursor' }
);

export const moveCursor = live(async (ctx, docId, x, y) => {
  ctx.publish('cursors:' + docId, 'update', { key: ctx.user.id, x, y, color: ctx.user.color });
});
```

Events: `update` (add/update by key), `remove` (remove by key), `set` (replace all).

## Reserved keys in keyed rows

`crud`, `presence` and `cursor` rows arrive without own `__proto__`, `constructor` and `prototype` keys at their top level, whether they come from the first load, `loadMore()`, `hydrate()` or a live event. A clean row keeps its identity. A row that carried one of these keys is replaced by a copy without it; the data you passed in is not modified. This covers plain objects, which is what `JSON.parse` produces. Class instances and objects from another realm that you pass to `hydrate()` are kept as they are.

Values below the top level are delivered exactly as `JSON.parse` produced them. There a `__proto__` key is an ordinary own property and changes no prototype. The client never copies row data into existing objects by assignment, so these keys cannot reach `Object.prototype` through a stream. They only matter to code that copies or merges received JSON with assignment semantics (`copy[key] = value`), such as a hand-written deep merge or clone helper; Svelte's `$state.snapshot()` copies plain objects this way too. A copy made like that from an object with an own `__proto__` key inherits from that key's value. That holds for every JSON source alike, RPC results and `set` or `latest` streams included: merge received data with a function that skips these three keys.

See [stream options](stream-options.md) for more ways to control delivery.
