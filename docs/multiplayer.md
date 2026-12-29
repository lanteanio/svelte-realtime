# Multiplayer

`live.multiplayer()` adds live cursors and presence to a room in one declaration. It shares the data stream, presence auto-join, scoped actions and lag compensation (`history` and `ctx.compensate()`) with `live.room()`. Its `guard` protects every stream, action and cursor report of the room, and refuses by throwing or by returning `false` ([what refuses](access-control.md#what-refuses)).

On the client, use `room(...)` to join and display the roster or `watch(...)` to observe it. The generated export also provides the underlying streams, a connection `status` store, `identify(key)` and the cursor methods `move` and `reportViewport`.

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

The view comes from `svelte-realtime/multiplayer`. Its `others` and `cursors` values update whenever the corresponding stream publishes.

| Member | What it provides |
| --- | --- |
| `others` | Joined members with `data` and a stable color. The latest entry for each user key wins. Once identified, the local user disappears from this list. |
| `cursors` | One colored cursor per user key, including your own. |
| `me` | Your user key, or `null` until identified. |
| `status` | The current connection status. |
| `move(...)`, `reportViewport(...)` | Send cursor and viewport updates without waiting for a reply. |
| `typing`, `selections`, `locks`, `reactions` | Declared [field views](#field-surfaces-typing-selections-locks-reactions) and their send methods. Typing, selections and locks use the same joined roster as `others`. |
| `here()` | Send methods bound to the current room so a cleanup can undo an earlier change there. |

The view and generated namespace use Svelte 5 runes. Exports with presence, cursors, an owner or a field require Svelte 5.7 or later.

Name the current user once with `board.identify(() => data.identityKey)`. For a signed-in user, pass the trusted upgrade user to `getIdentityKey({ user, ws: null })` in the server load and return that key.

Pass a getter when the key comes from props, or a plain key when it's fixed. You can call `identify(...)` after `board.room(...)`. Until you do, `others` includes the full deduplicated roster and `me` is `null`. For `ctx.transferOwner(to)`, use the target's key from the roster.

`board.room(...)` joins by subscribing to the data stream. Other members see you in `others`, you can become the owner, and the room runs `init` and `onJoin` just as it does for `board.data(...)`. A component that renders both shares one subscription.

### How long a room stays joined

| Where you call `board.room(...)` | Lifetime |
| --- | --- |
| Component script | Until unmount, even if the component never renders the room. |
| `$effect` | Until the effect runs again or ends. |
| Module code or event handler | Until `room.destroy()`. The view follows its getter until then. |
| Effect cleanup or `onDestroy` | Never joins. The view can only send. This includes cleanups after an outro or `unmount()`. |

Use `const room = board.room(() => boardId)` to follow a prop. When the getter changes rooms, the view leaves the old room and joins the new one. The component keeps one view and reads the prop inside a closure, avoiding Svelte's warning.

For multiple arguments, return an array such as `board.room(() => [orgId, boardId])`. A getter returning `null` or `undefined` leaves the room, empties the views and disables sends until it names another room. A layout can therefore use `board.room(() => page.params.board)` even on routes without a board.

Passing a plain argument like `board.room(boardId)` fixes the room for the view's lifetime. In a component using Svelte 4 syntax, create the room at the top of the script. A `$:` statement leaves each room it creates joined until unmount, even when the statement runs again.

## Release a room

Reading a view from markup or an effect also holds the room. Calling `room.destroy()` releases that view's streams immediately, even if something still reads it.

You stay joined while another view or a rendered `board.data(...)` holds the same data stream. After the last reference goes away, other rosters drop you once the presence grace window ends.

Creating a room in a `$derived` (`$derived(board.room(boardId))`) is not recommended: Svelte drops and re-runs a derived on its own schedule, so such a room is only guaranteed to be joined, and in the right room, while something reads it. A getter does the same job with one room per component.

A send from an effect tracks the room. When the getter switches rooms, the effect runs again and sends to the new room. An event handler or cleanup sends to whichever room the view names at the time.

When undoing a typing flag, selection or lock, a cleanup must target the original room. Call `room.here()` inside the effect to bind the send methods to that room, even if the view switches before cleanup runs.

```js
$effect(() => {
  const here = room.here();                // this run's room; the effect re-runs when it changes
  here.acquireLock('title');
  return () => here.releaseLock('title');  // released in that room, whenever Svelte runs this
});
```

Calling `room.releaseLock('title')` directly in cleanup can release the wrong lock. After a switch, the old room may show the lock until your presence ends there. A delayed cleanup after a page transition's outro can even release a lock the next page just acquired.

Taken outside an effect - an event handler, `onMount`, `untrack` - `here()` is bound to the room the view is in at that moment, and nothing follows the getter.

## Who can send

Rooms with presence or an owner accept cursor samples, field changes and reactions only from members on the same server instance. A watch-only view, an unheld namespace send or a former member past the grace window cannot send. Development builds warn once about dropped sends.

When Vite can see that `cursors` is missing or `false`, the generated `move` and `reportViewport` methods send nothing. If an imported configuration could enable cursors, Vite keeps the send methods active. Put `cursors: false` after the spread to disable them explicitly.

The view's `room.move(pos)` and `room.reportViewport(bounds)` are fire-and-forget, including through `room.here()`. They return an already fulfilled promise so existing `.catch()` calls still work. A dropped sample does not reject it. Keep these sends outside `batch()`. For a server reply, use `await board.move(id, pos)` or `await board.reportViewport(id, bounds)`.

While a view holds the room, both view and namespace sends such as `board.move(id, ...)` wait for the join to complete with the room data. This includes locks on mount or after a switch and keystrokes while loading. The client keeps the latest value per field, the newest cursor position, the newest viewport and the latest 64 reactions in order.

Rooms without presence or ownership accept every send. Cursor-only publishers join neither the roster nor the owner rotation.

Cursor samples disappear when the identity releases its last membership and cursor-only reference. Intentional or terminal close and erasure remove them immediately. A reconnectable close allows the grace window.

## Watch without joining

Use `board.watch(...)` for a lobby preview or moderator view. Pass plain arguments or a getter, such as `board.watch(() => boardId)`.

The returned `MultiplayerView` shows the same reactive roster without joining the data stream. A viewer has no send methods in the type, appears on nobody's roster and cannot become the owner.

## Cursor sample limits

Pass an object to `room.move({ x, y })` or something with a JSON form, such as `room.reportViewport(el.getBoundingClientRect())`. `x` and `y` must be finite numbers, or `null` when the pointer has no position. Both are optional, so a text or grid cursor can send `{ line, ch }` or `{ row, col }`. The same rule applies to `width`, `height`, `w` and `h` in `reportViewport`.

The client and server drop the entire sample when it exceeds a limit. The browser warns once, and the server warns once in development. Keep large content in a separate stream and send a short reference with the position.

| Limit | What counts |
| --- | --- |
| 2,048 UTF-8 bytes | The serialized JSON sample, including escaping, before the server adds `key`, `viewport`, `_p` or `_n`. The client cannot set these fields. |
| 32 entries | All coordinates, dimensions, metadata properties and array elements together. A single array can hold 31, because `value` counts too, also as a level. |
| 4 levels | Objects and arrays, including the sample itself. |
| 64 UTF-8 bytes | Each field name. |

Everything is copied as `JSON.stringify` would write it. An object with a `toJSON()` sends only what that returns, a class instance sends its own fields, and undefined properties and functions are left out. The limits count the result. These invalidate the sample:

- No fields at all
- A number that is not finite
- An array with gaps, `undefined` or functions in it
- An object that keeps its content elsewhere, such as a `Map` or a `new String()`
- A `toJSON()` or getter that throws

A single array, text, boolean or `null` is published under `value`. Positional calls accept up to two finite numbers for moves or four for viewport reports and publish them under `value` too.

## Ordering cursor and field updates

The server stamps cursor frames and presence-field updates with `_p` for the connection and `_n` for its publication count. These names are reserved and overwrite payload fields. This order matches sticky writes to the roster, so subscribers and late joiners agree on accepted fields.

Relays can reorder or repeat frames. For the same publisher the client keeps the newest sample per cursor key and per presence field. This also applies to cursor samples within one animation frame. A stale typing flag or lock cannot override a newer release.

Different connections and frames without tokens use arrival order. Reconnection creates a new publisher. No wall clock is involved, so skew between workers cannot cause a release to be discarded.

## Raw sub-streams

The raw `data` / `presence` / `cursors` factory stores stay on the export for back-compat and lower-level use; `board.room(...)` composes them for you.

The sub-streams use the room's topic plus `:presence`, `:owner`, `:cursors` and `:reactions`. A room whose own topic ends in one of these is refused with `INVALID_TOPIC`; see [rooms](rooms.md).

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

Each field you declare adds a reactive value and a send method to the room view. Typing, selections and locks share the presence subscription behind `room.others`. Reactions use a separate stream.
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

### Typing

`room.typing` lists the user keys of other people who are typing. Toggle your own flag with `room.setTyping(true)` and `room.setTyping(false)`. The roster never persists this flag. It ends with the tab that set it, see [Field lifetime](#field-lifetime).

If an effect sets the flag and its cleanup clears it, send both calls through `room.here()` as shown in [The roster view](#the-roster-view).

### Selections

`room.selections` maps each remote user's key to a range (`{ userKey: range }`). It excludes your own selection.

With the default `selections: 'offset'`, call `room.setSelection({ start, end, nodePath })` to publish a range or pass `null` to clear it. Your roster entry carries the selection so late joiners see it in the snapshot.

An insertion before a selection makes raw offsets point to the wrong text. For collaborative editing, declare `selections: 'crdt'` and bind the room to the document being edited.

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

In `'crdt'` mode, `setSelection` encodes the range as a document anchor. As the document changes, `room.selections` resolves each collaborator's anchor to current `{ field, start, end }` offsets. Highlights follow the selected text.

- An edit at either edge stays outside the selection.
- An edit strictly inside extends the selection.
- Deleting the selected text collapses the range to a caret.
- A caret, with `start` equal to `end`, stays a caret in front of text that others type at the same place. While its owner types, the others see it in front of the new text until your next `setSelection`.
- `start` and `end` may come in either order, as the anchor and focus of a browser selection do.

The last two need `svelte-adapter-uws` later than `0.6.0-next.99`. Up to that version a caret turned into a selection of the text that others typed there.

The server treats anchors as opaque values. The client skips any anchor it cannot resolve. Sending a CRDT selection without `bindDoc` drops the selection and warns in development.

### Locks

`room.locks` maps lock keys to holders (`{ lockKey: holderUserKey }`). Call `room.acquireLock('title')` to announce that you're editing the title and `room.releaseLock('title')` when you finish. These advisory locks let collaborators see who's editing. They never block another caller.

Claims appear on the holder's roster entry, so late joiners see them in the snapshot. A claim ends with the tab that made it, see [Field lifetime](#field-lifetime).

If an effect releases a lock in cleanup, use `room.here()` for both calls. See [The roster view](#the-roster-view).

### Reactions

Send an emote with `room.react('heart', { x, y })`. Use a non-empty token of at most 256 UTF-8 bytes. Optional metadata such as `{ x, y, color }` must be an object, not an array or text. A named TypeScript interface needs no string index signature. A helper such as `function wave<T extends Point>(p: T) { room.react('wave', p); }` can forward a named point even when `Point` extends `Iterable<number>` and has a `forEach` method. A point with membership or conversion methods still sends its own fields, such as `x` and `y`. It is copied by the [rules of cursor samples](#cursor-sample-limits). The client and server limit the serialized `{ token, ...metadata }` to 2,048 UTF-8 bytes after removing reserved fields and before adding the sender's key.

Each tap sends a separate reaction. While a join is pending, the view keeps the latest 64 taps in order. `room.reactions` holds a bounded list of recent emotes and drops older ones as new ones arrive.

## Field lifetime

Typing, a selection and a lock belong to the tab that set them. Five seconds after that tab has closed, lost its connection or left the room, they are cleared for everybody, also when the user is still there with another tab. A reloaded page starts without the fields of the old one.

- A lock that another tab of the same user holds too stays.
- A selection goes back to the one an older tab on the same server had set.
- A connection closed for good (4403 or 4410) clears its fields at once.
- A release from any tab clears the field for all tabs of the user.
- With `platform.redis`, the selections and locks of a crashed server are cleared together with its members.

The server does not store who is typing. If a tab comes back on another server, or another tab on another server is typing too, the flag can be cleared until the next `room.setTyping(true)`. After a crash it stays until the user types again or leaves.

A held room remembers its last selection, held locks and typing flag and restores them after its data stream rejoins, including after the server's presence grace window expires. Background suspension keeps sending on the live socket without rejoining. Sends made during an outage wait for the confirmed rejoin; a release made while offline wins over the remembered claim.

A terminal connection failure rejects held and new awaitable sends with `CONNECTION_CLOSED` and discards queued updates and retained fields; explicitly reopen the connection before sending again. Destroying the final view of a room clears this retained state. Cursor samples and reactions are only sent once.

## Which fields persist

Selections and locks live on the roster. Set `platform.redis` to share it across a cluster. These fields sit beside `data` in `room.others` on snapshots, joins and updates. Reserve `selection` when selections are enabled and the declared `lock:*` names when locks are enabled. Typing remains ephemeral.

The Vite plugin and `live.multiplayer()` require a `presence` function for typing, selections and locks. Return a plain object for selections and locks. A string, number or array prevents persistence and broadcast and triggers a one-time development warning. Reactions use their own ephemeral stream and require no presence.

| Input | Rule |
| --- | --- |
| Field delta | Only enabled typing, selection and lock fields update the caller's entry. The server ignores `key` and `data`. The presence function supplies `data`. |
| Cursor or reaction | Ignores `key`, `_p` and `_n`. Cursors also ignore `viewport`, and reaction metadata also ignores `token`. |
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

Actions share the generated client namespace. `live.multiplayer()` throws at declaration if an action uses a reserved name, even if you haven't enabled the feature. Rename the action to resolve the conflict.

| Reserved for | Names |
| --- | --- |
| Streams and status | `data`, `presence`, `cursors`, `owner`, `status` |
| Cursor and room methods | `move`, `reportViewport`, `identify`, `room`, `watch` |
| Field views | `typing`, `selections`, `locks`, `reactions` |
| Field methods | `setTyping`, `setSelection`, `acquireLock`, `releaseLock`, `react` |
| Internal methods | `_setField`, `_emitReaction` |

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
