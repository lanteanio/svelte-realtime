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

`optimistic(event, data)` returns a function that removes that local change when called, keeping server updates, accepted pages, and successful `mutate()` changes that arrived since. A later authoritative list replacement supersedes earlier manual edits. Calling the same rollback again has no effect.

| Merge | Events | Behavior |
|---|---|---|
| `crud` | `created`, `updated`, `deleted`, `refreshed` | Rollback starts with the current server window (evicted server rows do not reappear). Surviving local edits keep their positions, the newest write to a key wins, and the configured cap applies. A server write to the same key supersedes earlier local edits. |
| `presence`, `cursor` | `join`, `update`, `leave`, `remove`, `set`, `refreshed` | Same keyed server-window replay as `crud` (with field-merge for `presence` `update`), preserving per-publisher ordering marks for server events. A server `set`, `refreshed`, or write to the same key supersedes earlier local edits. |
| `latest` | any event name | Rollback removes that append (or local `refreshed` list) and keeps the most recent `max` remaining entries in arrival order. Equal-valued entries remain distinct. |
| `set` | any event name | Rollback keeps a later server replacement. If none has arrived, it restores the preceding value. |

For capped lists, overlapping server events and rollback handle lifetime, see [manual optimistic rollback](optimistic-rollback.md).

## Auto-rollback with `store.mutate()`

`store.mutate(asyncOp, optimisticChange)` wraps the apply-await-rollback pattern. Starts the RPC, applies the optimistic change synchronously, awaits the RPC, and on rejection rolls back and re-throws. The call goes out before subscribers see the change, so a subscriber that sends in reaction to it never gets its frame onto the wire first.

An optimistic change that throws rejects the mutate before the RPC starts. Store subscribers must not throw: the call is already out when they run, so a subscriber that throws is reported through `reportError` and the mutate still settles as its call did, but Svelte's stores share one notification queue and stop notifying after a subscriber throws, so the page's stores stay stale until it reloads.

```js
// Event-based: pass the client-generated id so the confirming event reconciles by key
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

**Concurrent mutates roll back independently.** Pending mutations are tracked in an in-flight queue and the displayed value is recomputed by replaying that queue against the un-overlaid server state after every server event and every settle. If `mutate` A and `mutate` B are both in flight and both fail, the displayed state returns to the latest server state with no phantom traces of either A or B.

Server events with a key matching a queue entry's optimistic key absorb the entry, so the typical "client generates UUID, server confirms with same id" flow does not flicker.

On success a change is applied to the server state only when no server event reached what it changed while the call was in flight (its key, the rows a function change touched, or any event on a `set` or `latest` stream). Otherwise the server's own event already carries it, and applying it again would overwrite a later write, so publish the committed change from the handler before it returns.

## RPC-bound shorthand: `rpc.createOptimistic()`

Every generated RPC stub also exposes a `.createOptimistic(store, callArgs, optimisticChange)` method. It threads `callArgs` into the optimistic-change callback so the call site doesn't have to capture them in a closure:

```js
import { sendMessage, messages } from '$live/chat';

await sendMessage.createOptimistic(
  messages,
  ['Hello!'],
  (current, args) => [...current, { id: tempId(), text: args[0] }]
);
```

`callArgs` is always passed as an array (so multi-argument RPCs work the same as single-argument ones; pass `[arg]` for the single-arg case). The third argument accepts the same two shapes as `store.mutate()`: a `(current, args) => newValue` function or a `{ event, data }` object. Equivalent to:

```js
store.mutate(() => rpc(...callArgs), wrappedChange);
```

so behavior on success/rollback/server-confirmation is identical to `store.mutate()`. The shorthand is purely syntactic; reach for `store.mutate()` directly when the asyncOp isn't an RPC (third-party API call, multi-step flow, etc.).

**Curried form** - bind once, call many times. Pass two arguments instead of three (`store, change`) and `createOptimistic` returns a callable bound to that store + change:

```js
const optimisticSend = sendMessage.createOptimistic(
  messages,
  (current, args) => [...current, { id: tempId(), text: args[0] }]
);
await optimisticSend('Hello!');
await optimisticSend('There!');
```

**Stream-side spelling** - the same flow can be expressed from the stream's perspective via `store.createOptimistic(rpc, callArgs, change)`:

```js
await messages.createOptimistic(
  sendMessage,
  ['Hello!'],
  (current, args) => [...current, { id: tempId(), text: args[0] }]
);
```

Identical semantics to the RPC-side spelling; pick whichever reads more naturally for your call site (stream-focused code prefers `store.createOptimistic`; RPC-focused code prefers `rpc.createOptimistic`).
