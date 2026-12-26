# Merge strategies

Set `merge` on `live.stream()` to choose how each published event changes
the client store. The supported strategies are `crud`, `latest`, `set`,
`presence` and `cursor`. Streams, rooms, multiplayer rooms, derived streams
and channels reject unknown names when you declare them.

## crud (default)

Handles `created`, `updated`, `deleted` events. The store maintains an array, keyed by `id` (configurable with `key`).

Set `max` to cap the buffer size and drop the oldest items when exceeded (useful for live feeds with `prepend: true`). The cap applies to snapshots, hydration and live events. `loadMore()` on a `latest` stream or a crud stream with `prepend: true` grows the window to keep every fetched page, and the next snapshot, `refreshed` event or reset returns it to `max`.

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
| `updated` for a row the page does not have | Ignored. If two servers or workers can save a new row at the same moment, publish each save as `created`, which replaces a row that is there. |
| `deleted` | Ignore older deletes. Deleting a row also removes its version, so a late or repeated `created` can bring it back. If two servers or workers can write the row at the same moment, publish `created` with a mark such as `deleted: true` and a higher version instead, and hide marked rows. |
| Version absent or incomparable | Apply in arrival order. |

Use a number, or a string that spells a whole number without a sign, such as `'10'`. PostgreSQL drivers return a `BIGINT` column, `nextval()` and `COUNT()` as strings, and those work as they are, also next to a number. Other strings, such as ULIDs, ISO times or decimals, compare character by character and need a fixed width. So do digits that hold two values, such as a time followed by a counter. Dropped events emit no value notification in Node or in a browser animation frame. Pending optimistic mutations settle as usual.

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

With more than one server instance or [worker thread](clustering.md#two-workers-at-the-same-moment), two concurrent writes can reach browsers in opposite order, and a `'set'` stream shows whichever arrived last. For a value that several people change at once, use a `crud` stream with one row and `rowVersion` set to a number that only grows (for example, the counter itself), and publish each save as `created`:

<!-- doc-code: ambient names="live" -->
```js
const topic = 'count';

export const counter = live.stream(topic, async () => {
  const n = await db.counter.get();
  return [{ id: 1, n }];
}, { merge: 'crud', key: 'id', rowVersion: 'n' });

export const increment = live(async (ctx) => {
  const n = await db.counter.increment();
  ctx.publish(topic, 'created', { id: 1, n });
  return n;
});
```

## presence

Keeps a roster from the `join` and `leave` events your app publishes. Items are keyed by `.key`.

To show who is online, use [room presence](rooms.md). It lists everybody who is there, counts the tabs of a user, clears itself when a visitor disconnects and works across servers with `platform.redis`.

With a plain stream your app does this itself. The server keeps no list for it: a visitor sees those who came before only if the loader returns them. The hooks run once per tab, so count the tabs and publish `join` for the first one and `leave` after the last one.

```js
// src/live/room.js
import { live } from 'svelte-realtime/server';

// topic -> user id -> name and number of open tabs
const online = new Map();

export const presence = live.stream(
  (ctx, roomId) => 'presence:' + roomId,
  (ctx, roomId) => Array.from(
    online.get('presence:' + roomId) ?? [],
    ([key, { name }]) => ({ key, name })
  ),
  {
    merge: 'presence',
    onSubscribe(ctx, topic) {
      const { id, name } = ctx.user;
      const users = online.get(topic) ?? new Map();
      online.set(topic, users);
      const user = users.get(id);
      if (user) {
        user.tabs++;
        return;
      }
      users.set(id, { name, tabs: 1 });
      ctx.publish(topic, 'join', { key: id, name });
    },
    onUnsubscribe(ctx, topic) {
      const { id } = ctx.user;
      const users = online.get(topic);
      const user = users?.get(id);
      if (!user || --user.tabs > 0) return;
      users.delete(id);
      if (users.size === 0) online.delete(topic);
      ctx.publish(topic, 'leave', { key: id });
    }
  }
);
```

This list lives in one process. With several workers or servers, each one would know only its own visitors.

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

Use `join` to add or replace a member, `leave` to remove one and `set` to
replace the roster. An `update` changes only the supplied fields for that
key. For example, a typing update preserves the member's selection. An
optimistic update captures its accepted fields so a later rollback can
restore the previous entry without reading the input again.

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

A cursor stays until your app publishes `remove` for it, also when its tab was closed. `cursors: true` on a [multiplayer room](multiplayer.md) clears it on disconnect.

## Reserved keys in keyed rows

For `crud`, `presence` and `cursor`, the client checks each plain object
for three top-level keys of its own. If it finds `__proto__`, `constructor`
or `prototype`, it makes a copy without those keys. Other rows keep their
identity. The original data stays unchanged.

This check applies to the initial load, `loadMore()`, `hydrate()` and live
events. `createTestEnv()` applies the same check to keyed stream snapshots
and live events. `JSON.parse` creates plain objects. If you pass class
instances or objects from another realm to `hydrate()`, the client keeps
them as they are.

Nested values stay as `JSON.parse` returned them. There, `__proto__` is
an ordinary own property and leaves the prototype unchanged. The client
never assigns row data into existing objects, so a stream can't use these
keys to modify `Object.prototype`.

Be careful when writing your own deep merge or clone. An assignment such
as `copy[key] = value` can make the copy inherit from the value of an own
`__proto__` key. Svelte's `$state.snapshot()` also uses assignment to copy
plain objects.

Use a merge function that skips all three keys at every level. Apply the
same rule to JSON from any source, including RPC results and `set` or
`latest` streams.

See [stream options](stream-options.md) for more ways to control delivery.
