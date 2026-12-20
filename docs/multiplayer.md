# Multiplayer

`live.multiplayer()` bundles the collaborative surfaces - live cursors and presence - into a single declaration.

It reuses the same data, presence, and cursor machinery a room uses, so the data stream, presence auto-join, scoped actions, and the `history` / `ctx.compensate()` lag-compensation surface behave exactly like `live.room()`.

The difference is on the client: the generated export carries a connection-aware surface alongside the sub-streams - a `status` connection store, the `move` / `reportViewport` cursor methods, `identify(key)`, a `room(...)` factory that joins the room and returns the aggregated roster view, and `watch(...)`, the same view for someone who only looks on.

```js
// src/live/collab.js
import { live } from 'svelte-realtime/server';

export const board = live.multiplayer({
  topic: (ctx, boardId) => 'board:' + boardId,
  topicArgs: 1,
  init: async (ctx, boardId) => db.cards.forBoard(boardId),
  presence: (ctx) => ({ name: ctx.user.name, avatar: ctx.user.avatar }),
  cursors: true,
  actions: {
    addCard: async (ctx, boardId, title) => {
      const card = await db.cards.insert({ boardId, title });
      ctx.publish('created', card);
      return card;
    }
  }
});
```

## The roster view

`board.room(...)` aggregates the raw presence and cursor streams into the reactive surface an app renders. It is the recommended way to consume a multiplayer export.

```svelte
<script>
  import { board } from '$live/collab';

  let { data, boardId } = $props();    // data.identityKey from the SvelteKit load
  board.identify(() => data.identityKey);   // names self for me and self-exclusion

  // Follows boardId: navigating to another board leaves this one and joins the next.
  const room = board.room(() => boardId);

  function onPointerMove(e) {
    // move() is volatile (fire-and-forget) - lossy under disconnect is the contract.
    room.move({ x: e.clientX, y: e.clientY });
  }
</script>

<div role="presentation" onpointermove={onPointerMove}>
  <ul class="roster">
    {#each room.others as person (person.key)}
      <li style:color={person.color}>{person.data.name}</li>
    {/each}
  </ul>

  {#each room.cursors as c (c.key)}
    <Cursor x={c.x} y={c.y} color={c.color} />
  {/each}

  {#if room.me == null}
    <p>Pass a user key to <code>board.identify(...)</code> to highlight yourself.</p>
  {/if}
</div>

<button onclick={() => board.addCard(boardId, 'New card')}>Add</button>
```

The view has these members:

- `others` - the presence roster, deduped by user key (latest wins), each entry stamped with a deterministic color, and with the local user excluded once it is known. It holds joined members, so every entry carries `data`; `typing`, `locks` and `selections` count the same members.
- `cursors` - deduped by user key and colored. The local user is kept so you can render your own cursor.
- `me` - the local user's key, or `null` until you name it.
- `status` - the connection-status passthrough.
- `move(...)` / `reportViewport(...)` - forward to the cursor send path.
- `typing` / `selections` / `locks` / `reactions` and their send methods, when the matching field surfaces are declared (see [Field surfaces](#field-surfaces-typing-selections-locks-reactions)).
- `here()` - the send methods bound to the room the view names now, for a cleanup that undoes what its effect did (below).

The aggregated view ships from the `svelte-realtime/multiplayer` subpath and is reactive: `others` and `cursors` refresh whenever the underlying presence or cursor stream pushes. Reactivity uses Svelte 5 runes, and the generated namespace is built on them, so a multiplayer export with presence, cursors, an owner or a field surface requires Svelte 5.7 or later.

Name the current user once with `board.identify(() => data.identityKey)`. For a signed-in user, pass the trusted upgrade user to `getIdentityKey({ user, ws: null })` in the server load and return that key.

The getter keeps the key current when it comes from props; a plain key works too. `ctx.transferOwner(to)` takes the target's key from the room roster. Calling `identify(...)` after `board.room(...)` still enables `me` and self-exclusion. With no identity, `others` is the full deduped roster and `me` reads `null`.

`board.room(...)` joins the room. The view holds the export's data stream, which is where membership comes from: the local user appears in everyone else's `others`, can hold the owner role, and the room's `init` and `onJoin` run for it as they do for `board.data(...)` (a component that renders both shares one subscription).

How long it stays joined follows where you create it:

- **In a component's script** (`const room = board.room(() => boardId)`): until the component unmounts, whether or not anything renders it. A room created in an `$effect` stays until the effect re-runs or ends.
- **With a getter for its args**, as above: the view follows the getter. When the getter names another room, the view leaves the old room and joins the new one, and its views switch with it. One component keeps one view, and the prop is read inside a closure, so Svelte does not warn.

  A room with several args returns them as an array: `board.room(() => [orgId, boardId])`. A getter that returns `null` or `undefined` names no room: the view leaves, its views empty, and its send methods do nothing until the getter names a room again, so a layout can hold `board.room(() => page.params.board)` across routes that have no board.

  With plain args (`board.room(boardId)`) the view stays in that one room. In a component written in Svelte 4 syntax, create the room the same way, at the top of the script: a `$:` statement does not end what it created when it runs again, so a room built in one stays joined until the component unmounts.
- **Outside Svelte's reactivity** (module code, an event handler): from creation until `room.destroy()`, following its getter until then.
- **In a cleanup** (an effect's teardown, `onDestroy`, including the ones Svelte runs after an outro or on `unmount()`): never joined. Such a room only sends.

## Release a room

A room is also held while markup or an effect reads one of its views. `room.destroy()` releases the view's streams at once, whoever holds the view; the user leaves the room when nothing else on the page holds its data stream (another view of the same room, or a rendered `board.data(...)`), and drops off the other rosters after the presence grace window.

Creating a room in a `$derived` (`$derived(board.room(boardId))`) is not recommended: Svelte drops and re-runs a derived on its own schedule, so such a room is only guaranteed to be joined, and in the right room, while something reads it. A getter does the same job with one room per component.

A send method called in an effect ties the effect to the room: when the getter names another room, the effect re-runs and sends to the new room. Any other send - an event handler, a cleanup - goes to the room the view is in at that moment.

A cleanup that undoes what its effect did (typing, a selection, a lock) must reach the room the effect did it in, and after a room switch or a page transition's outro that is no longer the room the view is in. `room.here()` returns the send methods bound to the room the view names now; take them in the effect and undo through them in its cleanup:

```js
$effect(() => {
  const here = room.here();                // this run's room; the effect re-runs when it changes
  here.acquireLock('title');
  return () => here.releaseLock('title');  // released in that room, whenever Svelte runs this
});
```

Written as `room.releaseLock('title')`, the cleanup reaches the room the view is in when it runs, which after a switch is usually already the new room: the old room keeps showing the lock until the user's presence there ends, and after a page transition's outro the release can clear the lock the next page has just taken.

Taken outside an effect - an event handler, `onMount`, `untrack` - `here()` is bound to the room the view is in at that moment, and nothing follows the getter.

## Who can send

Rooms with presence or an owner accept cursor samples, field changes and reactions only from members on the same server instance. A watch-only view, an unheld namespace send or a former member past the grace window cannot send. Development builds warn once about dropped sends.

When Vite can see that `cursors` is missing or `false`, the generated `move` and `reportViewport` methods send nothing. If an imported configuration could enable cursors, Vite keeps the send methods active. Put `cursors: false` after the spread to disable them explicitly.

While a view holds the room, both view and namespace sends such as `board.move(id, ...)` wait for the join to complete with the room data. This includes locks on mount or after a switch and keystrokes while loading. The client keeps the latest value per field, the newest cursor position and the latest 64 reactions in order.

Rooms without presence or ownership accept every send. Cursor-only publishers join neither the roster nor the owner rotation.

Cursor samples disappear when the identity releases its last membership and cursor-only reference. Intentional or terminal close and erasure remove them immediately. A reconnectable close allows the grace window.

## Watch without joining

To show a room without entering it - a lobby preview, a moderator's view - use `board.watch(...)`, which takes plain args or a getter the same way (`board.watch(() => boardId)`). It returns the same reactive view, typed as `MultiplayerView`, without the data stream and without the send methods: the viewer is on nobody's roster and cannot become the owner.

## Ordering cursor and field updates

The server stamps cursor frames and presence-field updates with `_p` for the connection and `_n` for its publication count. These names are reserved and overwrite payload fields. This order matches sticky writes to the roster, so subscribers and late joiners agree on accepted fields.

Relays can reorder or repeat frames. For the same publisher the client keeps the newest sample per cursor key and per presence field. This also applies to cursor samples within one animation frame. A stale typing flag or lock cannot override a newer release.

Different connections and frames without tokens use arrival order. Reconnection creates a new publisher. No wall clock is involved, so skew between workers cannot cause a release to be discarded.

## Raw sub-streams

The raw `data` / `presence` / `cursors` factory stores stay on the export for back-compat and lower-level use; `board.room(...)` composes them for you.

```svelte
<script>
  import { board } from '$live/collab';
  let { boardId } = $props();

  const data = $derived(board.data(boardId));
  const cursors = $derived(board.cursors(boardId)); // raw cursor stream
  const status = board.status;            // connection status store
</script>

{#each data.current as card (card.id)}
  <Card {card} />
{/each}
```

## Field surfaces: typing, selections, locks, reactions

Declare a collaborative field surface on the export and the room view lights up a reactive projection plus a send method for it. Typing, selections, and locks are published onto the same presence roster `room.others` reads, so they cost no extra subscription; reactions ride a dedicated stream.
<!-- doc-code: ambient names="live" -->
```js
export const board = live.multiplayer({
  topic: (ctx, boardId) => 'board:' + boardId,
  topicArgs: 1,
  init: async (ctx, boardId) => db.cards.forBoard(boardId),
  presence: (ctx) => ({ name: ctx.user.name }),
  cursors: true,
  typing: true,
  selections: 'offset',
  locks: ['title', 'body'],
  reactions: true
});
```

- **Typing** - `room.typing` is the list of remote collaborators' user keys currently flagged as typing (self excluded). Toggle the local flag with `room.setTyping(true)` / `room.setTyping(false)`. Typing is a transient flag and is never persisted on the roster. An effect that sets the flag and clears it in its cleanup sends both through `room.here()` (see [The roster view](#the-roster-view)).
- **Selections** - `room.selections` is a `{ userKey: range }` map of remote selection ranges (self excluded). In the default `selections: 'offset'` mode you publish a raw range with `room.setSelection({ start, end, nodePath })` (pass `null` to clear); a selection is stamped on the caller's roster entry, so a late joiner loads the current selections from the roster snapshot.

  Raw offsets are correct only while the document does not change underneath them - the moment another user inserts before a selection, the offsets point at the wrong text. For collaborative editors, declare `selections: 'crdt'` and bind the room to the document the selections index into:

  ```svelte
  <script>
    import { board, notes } from '$live/collab';  // notes: the live.doc the selections index into
    let { boardId } = $props();

    const room = board.room(() => boardId);
    // Bind this board's document, and the next board's when the room moves.
    $effect.pre(() => {
      const doc = notes.doc(boardId);
      room.bindDoc(doc);
      return () => doc.destroy();
    });

    // publish a selection against a named text container - still plain offsets
    function onSelect(range) {
      room.setSelection({ field: 'body', start: range.from, end: range.to });
    }
  </script>

  {#each Object.entries(room.selections) as [user, sel]}
    <Highlight field={sel.field} start={sel.start} end={sel.end} />  <!-- survives others' edits -->
  {/each}
  ```

  In `'crdt'` mode `setSelection` encodes the range into a position anchor bound to the document, and `room.selections` resolves every collaborator's anchor back to current `{ field, start, end }` offsets - reactively, so a rendered highlight re-resolves onto the right characters as the document is edited. An edit exactly at a selection edge stays outside it, one strictly inside extends it, and a selection whose text is deleted collapses to a caret.

  The value on the wire stays opaque (the server never interprets it), and an anchor that cannot resolve is dropped rather than rendered wrong. A crdt selection without `bindDoc` is dropped with a dev warning.
- **Locks** - `room.locks` is a `{ lockKey: holderUserKey }` map. `room.acquireLock('title')` announces an advisory claim on a key and `room.releaseLock('title')` clears it; an effect that releases in its cleanup takes the lock through `room.here()` (see [The roster view](#the-roster-view)).

  A holder disconnecting drops its claims on the next roster push. These are soft, collaborative-awareness locks (they tell collaborators who is editing what), not distributed mutual exclusion - a second caller is not blocked. A held lock is stamped on the caller's roster entry, so a late joiner sees who holds what from the roster snapshot.
- **Reactions.** Send an emote with `room.react('heart', { x, y })`. Each tap sends a separate reaction. While a join is pending, the view keeps the latest 64 taps in order. `room.reactions` holds a bounded list of recent emotes and drops older ones as new ones arrive.

Use a non-empty token of at most 256 UTF-8 bytes. Optional metadata such as `{ x, y, color }` must be a plain JSON object. The client and server limit the serialized `{ token, ...metadata }` to 2,048 UTF-8 bytes after removing reserved fields and before adding the sender's key.

## Field lifetime

A held room remembers its last selection, held locks and typing flag and restores them after its data stream rejoins, including after the server's presence grace window expires. Background suspension keeps sending on the live socket without rejoining. Sends made during an outage wait for the confirmed rejoin; a release made while offline wins over the remembered claim.

A terminal connection failure rejects held and new awaitable sends with `CONNECTION_CLOSED` and discards queued updates and retained fields; explicitly reopen the connection before sending again. Destroying the final view of a room clears this retained state. Cursor samples and reactions are only sent once.

## Which fields persist

Selections and locks live on the roster. Set `platform.redis` to share it across a cluster. These fields sit beside `data` in `room.others` on snapshots, joins and updates. Reserve `selection` when selections are enabled and the declared `lock:*` names when locks are enabled. Typing remains ephemeral.

The Vite plugin and `live.multiplayer()` require a `presence` function for typing, selections and locks. Return a plain object for selections and locks. A string, number or array prevents persistence and broadcast and triggers a one-time development warning. Reactions use their own ephemeral stream and require no presence.

| Input | Rule |
| --- | --- |
| Field delta | Only enabled typing, selection and lock fields update the caller's entry. The server ignores `key` and `data`. The presence function supplies `data`. |
| Cursor or reaction | Ignores `key`. Reaction metadata also ignores `token`, `_p` and `_n`. |
| Reaction metadata | At most 32 entries or elements in total, depth 4 and 64 UTF-8 bytes per key. Invalid or oversized reactions are dropped in full. The browser warns once per reason, including in production. The server warns in development. |
| New sticky values | Up to 64 per delta. Declare the feature and respect the locks allowlist, value size bound and serialized roster entry limit of 16 KB. |
| Releases (`null`) | Up to 2,048 releases per delta for enabled features. Send any remainder separately. |
| Lock releases outside the allowlist | Share a limit of 16 fields and a 2,048-byte budget with typing. The server silently skips any that exceed either limit. |
| Lock names, including releases | Up to 128 UTF-8 bytes excluding `lock:`. |

Undeclared values and updates over the applicable bound are neither stored nor broadcast.

```svelte
<script>
  import { board } from '$live/collab';
  let { boardId } = $props();
  const room = board.room(() => boardId);
</script>

<input
  oninput={() => room.setTyping(true)}
  onblur={() => room.setTyping(false)} />

{#if room.typing.length}
  <p>{room.typing.length} editing...</p>
{/if}

<button onclick={() => room.react('heart', { x: 100, y: 40 })}>React</button>
```

Calling a field method on the namespace (rather than a `room(...)` instance) is a safe no-op that points you at `room(...)`. On a `watch(...)` view the send methods are no-ops too, and absent from its type.

The client namespace carries these members beside your actions, so an action may not share a name with one of them (`data`, `presence`, `cursors`, `owner`, `status`, `move`, `reportViewport`, `identify`, `room`, `watch`, the field views and their send methods, and the internal `_setField` and `_emitReaction`), whether or not the export declares that surface: `live.multiplayer()` throws at declaration if it does, and renaming the action is the fix.

## Deterministic user colors

`colorForKey(key)` and `hueForKey(key)` derive a stable color from a user key with a 32-bit FNV-1a hash, so a server render and the first client paint compute the identical color with no hydration mismatch.

The palette has 4,320 colors: 360 hues, three saturation levels and four lightness levels. Text stays legible on every one. `hueForKey(key)` returns only the hue, for building your own color expression.

```js
import { colorForKey } from 'svelte-realtime/client';

const fill = colorForKey(user.id);
// saturation and lightness vary per key, e.g.
// colorForKey('alice') -> 'hsl(239, 70%, 45%)'
// colorForKey('carol') -> 'hsl(2, 85%, 55%)'
```
