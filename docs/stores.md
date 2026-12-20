# Svelte 5 store helpers

In Svelte 5, read `store.current` in markup, a `$derived` expression, an `$effect` or a `.svelte.ts` class. The getter is read-only. You can still use `$store` in components, and that's how to get reactive updates in Svelte 4.

## `store.current` - reactive cached value

A stream returns `undefined` until it loads or receives hydrated data. After that, a plain read gives you the cached value without starting or stopping a subscription.

For example, an event handler can read a detached `$derived` that uses `todos.current` without subscribing to `todos`. Render that same value in a component and Svelte tracks the read. The store subscribes on the next microtask and unsubscribes once the last reader goes away.

The `current` getter is available across the Realtime client.

- Streams and their `error`, `status`, `pending` and `phase` stores
- Room and multiplayer sub-streams
- Connection status, health and offline indicators
- `empty` and the results of `map()`, `when()` and `combine()`

If you combine Realtime inputs with a foreign Svelte store, `combine()` may briefly subscribe to the foreign store to read its value. The Realtime inputs stay idle until observed.

At startup, the Svelte 5 bridge checks whether the runtime can distinguish a detached read. Older runtimes fall back to Svelte's `fromStore`, which can keep a detached subscription alive. Development builds warn once. Upgrade Svelte or move the read into a mounted component.

Existing calls to `rune()` return the same stream or mapped store. You can read `.current` directly without an extra import.

```svelte
<script>
  import { todos } from '$live/todos';
  import { status } from 'svelte-realtime/client';
</script>

<p>{status.current}: {todos.current?.length ?? 0} items</p>
{#each todos.current ?? [] as todo}<li>{todo.title}</li>{/each}
```

A state class can use the same getter in a derived field.

```ts
// src/lib/todo-state.svelte.ts
import { todos } from '$live/todos';
export class TodoState {
  remaining = $derived((todos.current ?? []).filter((todo: { done: boolean }) => !todo.done));
}
```

## `createReactiveStream(source)` - foreign stores

Pass a Svelte store without `.current` or a standalone subscribe function to `createReactiveStream(source)`. For these sources the helper requires Svelte 5 and uses `fromStore`. A read outside a reaction briefly subscribes to get the value.

If you pass a Realtime store, you get the original store back.

## `store.map(fn)` - per-item projection

Read `todos.map(todo => todo.title).current` for an array of titles. The result of `map()` is itself a store, so you can chain another `map()`. It subscribes to its source only while observed.

Both `null` and `undefined` produce `[]`. Other non-array values also produce `[]` and trigger a warning in development.

## Smaller adapter imports

For a standalone browser client that only sends messages and answers server requests, import `connectCore` from `svelte-adapter-uws/client/core` with `svelte-adapter-uws` 0.6.0-next.99. Calling `connect()` later adds topic subscriptions to the existing connection.

Keep the generated `$live` imports for RPCs. They subscribe to `__rpc` to match each reply to its call.

For cursor positions without a canvas, `cursor` from `svelte-adapter-uws/plugins/cursor/store` gives you a `Map` keyed by participant. A generated room's `cursors(...)` stream handles the room subscription and returns an array.

## `empty` - bundled placeholder store

Use `empty` when a condition leaves you without a stream to read. Its value is always `undefined`.

Generated client modules export this placeholder unless your module has its own client export named `empty`. You can always get the placeholder from `svelte-realtime/client`.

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

While `user` is absent, `items.current ?? []` gives the loop an empty array.
