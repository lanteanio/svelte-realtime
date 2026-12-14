# Svelte 5 store helpers

Every store-shaped client value has a readonly `.current` getter. Read it directly in Svelte 5 components, `$derived`, `$effect`, or `.svelte.ts` classes. The `$store` syntax remains valid in components and is the Svelte 4 reactive path.

## `store.current` - reactive cached value

`current` covers streams, their `error` / `status` / `pending` / `phase` stores, room and multiplayer sub-streams, connection and health stores, offline indicators, `empty`, and `map()` / `when()` / `combine()` results. A reaction acquires the source on the next microtask and releases it when its last reader goes away. Plain reads return cached state without starting or stopping a wire subscription. Before a stream has loaded or been hydrated, its value is `undefined`.

Reading a detached `$derived` in an event handler uses the cached snapshot. When a component renders that same value, the subscription starts. A `combine()` with a foreign Svelte store may briefly subscribe to that store to obtain its current value. The Realtime inputs stay idle until observed.

The Svelte 5 bridge checks for support for detached reads at startup. On older runtimes without that support, development builds warn once and use Svelte's `fromStore` behavior, which can retain a detached subscription. Upgrade Svelte or read the store inside a mounted component.

`rune()` remains a compatible alias of the same stream or mapped-store handle. No extra call or import is needed.

```svelte
<script>
  import { todos } from '$live/todos';
  import { status } from 'svelte-realtime/client';
</script>

<p>{status.current}: {todos.current?.length ?? 0} items</p>
{#each todos.current ?? [] as todo}<li>{todo.title}</li>{/each}
```

The same access works in a state class:

```ts
// src/lib/todo-state.svelte.ts
import { todos } from '$live/todos';
export class TodoState {
  remaining = $derived((todos.current ?? []).filter((todo: { done: boolean }) => !todo.done));
}
```

## `createReactiveStream(source)` - foreign stores

Wrap a foreign Svelte store or subscribe function when it has no `.current` of its own. This helper needs Svelte 5 for foreign sources and follows Svelte's `fromStore` semantics, including a temporary subscription for a read outside a reaction. Passing a realtime store returns that same store.

## `store.map(fn)` - per-item projection

`todos.map(todo => todo.title).current` exposes the projected array. The mapped store keeps the store contract and supports chained `map()` calls. Null and undefined inputs yield `[]`; a non-array input also yields `[]` with a development warning. A projection subscribes to its source only while observed.

## Smaller adapter imports

With `svelte-adapter-uws` 0.6.0-next.99, standalone browser code that only sends messages and answers server requests can import `connectCore` from `svelte-adapter-uws/client/core`. A later `connect()` adds topic subscriptions to the same connection. Keep the generated `$live` imports for RPCs. They listen on the `__rpc` topic to match replies to calls.

For adapter cursor positions without canvas rendering, import `cursor` from `svelte-adapter-uws/plugins/cursor/store`. Its store yields a `Map` keyed by participant. A generated room's `cursors(...)` stream yields an array and handles the room subscription itself.

## `empty` - bundled placeholder store

Generated client modules provide an `empty` store that holds `undefined` for conditional streams. If your module declares a client export named `empty`, that export takes precedence. You can always import the placeholder from `svelte-realtime/client`.

```svelte
<script>
  import { todos, empty } from '$live/todos';
  let { user, orgId } = $props();
  const items = $derived(user ? todos(orgId) : empty);
</script>

{#each items.current ?? [] as todo}
  <li>{todo.title}</li>
{/each}
```

Here, the fallback stays empty until a user is available.
