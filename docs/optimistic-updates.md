# Optimistic updates

Apply changes to a stream store instantly, then roll back if the server call fails. The [`addTodo` handler](schema-validation.md) stores the supplied `id` and publishes it with the row.

```svelte
<script>
  import { todos, addTodo } from '$live/todos';

  async function add(text) {
    const id = crypto.randomUUID();
    const rollback = todos.optimistic('created', { id, text });

    try {
      await addTodo({ id, text });
      // Server keeps the same id and broadcasts 'created', which replaces the
      // optimistic entry (matched by key) with the confirmed data.
    } catch {
      rollback();
    }
  }
</script>
```

Call the function returned by `optimistic(event, data)` to undo that edit once. Calling it again does nothing. Rollback keeps server updates, accepted pages and successful `mutate()` changes received since the edit. A later authoritative list replacement supersedes earlier manual edits.

For keyed lists, rollback starts from the current server window. Evicted server rows stay out. Surviving local edits keep their positions within the configured cap. The newest write to a key wins, so a server write replaces earlier local edits to that key.

| Merge | Events | Behavior |
|---|---|---|
| `crud` | `created`, `updated`, `deleted`, `refreshed` | Reapplies the remaining keyed edits to the server window. |
| `presence`, `cursor` | `join`, `update`, `leave`, `remove`, `set`, `refreshed` | Uses the same keyed replay and keeps server ordering marks per publisher. A presence `update` merges fields. A server `set` or `refreshed` replaces earlier edits. |
| `latest` | any event name | Rollback removes that append (or local `refreshed` list) and keeps the most recent `max` remaining entries in arrival order. Equal-valued entries remain distinct. |
| `set` | any event name | Rollback keeps a later server replacement. If none has arrived, it restores the preceding value. |

For capped lists, overlapping server events and rollback handle lifetime, see [manual optimistic rollback](optimistic-rollback.md).

## Auto-rollback with `store.mutate()`

`store.mutate(asyncOp, optimisticChange)` computes the change, starts the RPC and shows the change synchronously. A subscriber reacting to it can only send after the original call goes out. If the RPC rejects, the store rolls back the change and rethrows the error.

If the optimistic change throws, `mutate()` rejects before starting the RPC.

**Store subscribers must not throw.** By the time they run, the call has already gone out. Realtime reports a subscriber exception through `reportError`, and the RPC still determines how `mutate` settles.

Svelte stops processing its shared notification queue after a subscriber throws, so stores on the page stay stale until reload.

```js
// Event-based: make the id once, before the call, and send it along,
// so the confirming event reconciles by key
const id = crypto.randomUUID();
const todo = await todos.mutate(
  () => addTodo({ id, text }),
  { event: 'created', data: { id, text } }
);

// Free-form mutator: arbitrary local change, no merge-strategy assumptions
await todos.mutate(
  () => removeTodo(id),
  (current) => current.filter((t) => t.id !== id)
);
```

Returns the result of `asyncOp` on success. The free-form mutator receives a shallow copy: top-level array shape changes (push, pop, filter, splice) roll back cleanly; in-place item field mutations (`draft[0].name = 'x'`) do NOT, because the draft and the prior items share item references.

Replace whole items instead: `draft[i] = { ...draft[i], name: 'x' }`. A change that edits rows in place also edits the server state it replays over, so a failed call or a change that throws leaves the edit behind.

## Concurrent edits

**Concurrent mutations roll back independently.** After each server event or completed call, the store rebuilds the displayed value by replaying pending mutations over the latest server state. A function change therefore runs several times. It must not create IDs or have other side effects.

For example, if A and B both fail, neither placeholder survives. The user sees the latest server state.

A server event with a matching key confirms the earliest pending change of the same kind (a write by `created` or `updated`, a delete by `deleted`), and a delete is never confirmed by a write, so the typical "client generates UUID, server confirms with same id" flow does not flicker and overlapping edits do not snap back. On unkeyed `set` and `latest` streams, an event-shaped change is confirmed only by a server event with the same event name and equal data, so another writer's event does not hide your pending value.

On success, the store applies a change to the server state only if no relevant server event arrived during the call. For a keyed change, that means an event for the same key. For a function, it means an event touching an edited row. Any event counts on a `set` or `latest` stream.

Publish the committed change from the handler before returning. Once a relevant event arrives, replaying the change again could overwrite a later write.

## RPC-bound shorthand: `rpc.createOptimistic()`

Every generated RPC stub also exposes a `.createOptimistic(store, callArgs, optimisticChange)` method. It threads `callArgs` into the optimistic-change callback so the call site doesn't have to capture them in a closure:

```js
import { sendMessage, messages } from '$live/chat';

await sendMessage.createOptimistic(
  messages,
  [{ id: crypto.randomUUID(), text: 'Hello!' }],
  (current, [message]) => [...current, message]
);
```

The handler stores the row under the ID from the arguments and publishes it. With an ID made inside the change, the server's row has another key, and the sender sees both until a reload.

In the three-argument form, pass `callArgs` as an array, even for one argument (`[arg]`). The third argument accepts a function `(current, args) => newValue` or an object `{ event, data }`.

You can write the same operation with `store.mutate()`.

```js
store.mutate(() => rpc(...callArgs), wrappedChange);
```

Both forms handle success, rollback and server confirmation the same way. Use `store.mutate()` directly for an `asyncOp` such as a third-party API call or a multi-step operation.

**Curried form** - bind once, call many times. Pass two arguments instead of three (`store, change`) and `createOptimistic` returns a callable bound to that store + change:

```js
const optimisticSend = sendMessage.createOptimistic(
  messages,
  (current, [message]) => [...current, message]
);
await optimisticSend({ id: crypto.randomUUID(), text: 'Hello!' });
await optimisticSend({ id: crypto.randomUUID(), text: 'There!' });
```

**Stream-side spelling** - the same flow can be expressed from the stream's perspective via `store.createOptimistic(rpc, callArgs, change)`:

```js
await messages.createOptimistic(
  sendMessage,
  [{ id: crypto.randomUUID(), text: 'Hello!' }],
  (current, [message]) => [...current, message]
);
```

Identical semantics to the RPC-side spelling; pick whichever reads more naturally for your call site (stream-focused code prefers `store.createOptimistic`; RPC-focused code prefers `rpc.createOptimistic`).
