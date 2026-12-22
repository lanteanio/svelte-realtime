# Undo and redo

Stream stores support history tracking for undo/redo.

```svelte
<script>
  import { todos } from '$live/todos';

  todos.enableHistory(100); // max 100 entries

  function handleUndo() {
    todos.undo();
  }
</script>

<button onclick={handleUndo} disabled={!todos.canUndo}>Undo</button>
<button onclick={() => todos.redo()} disabled={!todos.canRedo}>Redo</button>
```

Call `enableHistory()` once to start tracking.

**Undo changes only this tab.** `undo()` and `redo()` show an earlier or later state of the store and send nothing to the server. Other tabs and users keep the current state, and so does the server: a reload brings it back.

- The history holds every change of the store, also live events from other users. Undo can hide the change of somebody else, in this tab only.
- The next live event is applied on top of the restored state.
- Lists with more than 200 rows are not recorded.

This suits a view that only one person edits. On a shared list a deleted row would come back on one screen and stay deleted for everybody else.

## Undo for everyone

Write a live function that publishes the reverse change, and let each user undo only their own actions. Here a deletion only marks the row, and the `todos` loader leaves marked rows out:

<!-- doc-code: ambient names="db" -->
```js
// src/live/todos.js
import { live, LiveError } from 'svelte-realtime/server';

export const removeTodo = live(async (ctx, id) => {
  if (!ctx.user?.id) throw new LiveError('UNAUTHENTICATED', 'Sign in required');
  // Every signed-in user may delete every todo here. Add your own check if not.
  const removed = await db.todos.markDeleted(id, ctx.user.id);
  if (!removed) throw new LiveError('NOT_FOUND', 'Todo not found');
  ctx.publish('todos', 'deleted', { id });
});

export const restoreTodo = live(async (ctx, id) => {
  if (!ctx.user?.id) throw new LiveError('UNAUTHENTICATED', 'Sign in required');
  // One conditional update: the row must still be deleted, and by this user.
  const restored = await db.todos.restoreDeletedBy(id, ctx.user.id);
  if (!restored) throw new LiveError('NOT_FOUND', 'This todo can no longer be restored');
  ctx.publish('todos', 'created', restored);
});
```

```svelte
<script>
  import { todos, removeTodo, restoreTodo } from '$live/todos';

  let deleted = $state([]);
  let busy = $state(false);
  let problem = $state('');

  async function run(action) {
    if (busy) return;
    busy = true;
    problem = '';
    try {
      await action();
    } catch (error) {
      problem = error.message;
    } finally {
      busy = false;
    }
  }

  const remove = (id) => run(async () => {
    await removeTodo(id);
    deleted.push(id);
  });

  const undoDelete = () => run(async () => {
    const id = deleted.at(-1);
    try {
      await restoreTodo(id);
    } catch (error) {
      // Keep the ID only if another try can work.
      if (error.code !== 'NOT_FOUND') throw error;
      problem = error.message;
    }
    deleted.pop();
  });
</script>

{#each todos.current ?? [] as todo (todo.id)}
  <p>{todo.text} <button onclick={() => remove(todo.id)} disabled={busy}>Delete</button></p>
{/each}
<button onclick={undoDelete} disabled={busy || deleted.length === 0}>Undo delete</button>
{#if problem}<p role="alert">{problem}</p>{/if}
```

A restored row appears at the end of the list until the page is loaded again. Sort the rows in the component if their order matters.
