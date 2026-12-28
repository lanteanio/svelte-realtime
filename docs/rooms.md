# Rooms

Bundle data, presence, cursors, and scoped actions into a single declaration.

```js
// src/live/collab.js
import { live, LiveError } from 'svelte-realtime/server';
const signedIn = live.access.owner();

export const board = live.room({
  topic: (ctx, boardId) => 'board:' + boardId,
  topicArgs: 1,
  init: async (ctx, boardId) => db.cards.forBoard(boardId),
  presence: (ctx) => ({ name: ctx.user.name, avatar: ctx.user.avatar }),
  cursors: true,
  guard: async (ctx, boardId) => {
    if (!signedIn(ctx)) throw new LiveError('UNAUTHENTICATED');
    if (!await db.members.has(boardId, ctx.user.id)) {
      throw new LiveError('FORBIDDEN', 'You are not a member of this board');
    }
  },
  actions: {
    addCard: async (ctx, boardId, title) => {
      const card = await db.cards.insert({ boardId, title });
      ctx.publish('created', card);
      return card;
    }
  }
});
```

In room and multiplayer actions, `ctx.publish(event, data)` sends to the current room. Use `RoomActionContext` from `svelte-realtime/server` when typing an action separately.

Whenever a room or multiplayer declaration includes `actions`, set `topicArgs` to the number of room arguments, excluding `ctx` and action payloads. Here only `boardId` identifies the room, so the count is one. Use zero for a fixed room.

Room actions may not be named `data`, `presence`, `cursors`, `owner` or `rooms`, whether or not the corresponding surface is enabled. `live.room()` throws at declaration for these names.

`guard(ctx, ...roomArgs)` checks access to the data stream, sub-streams and
actions. On action calls the payload follows the room arguments, so
`addCard` passes `(ctx, boardId, title)` to the guard. This example uses
only the first two parameters. Replace `db.members.has` with your membership
lookup using the authenticated user's ID. A guard may also return a boolean:
`false` refuses, but `undefined` admits. See [what refuses](access-control.md#what-refuses).

A room publishes its presence, owner, cursor and reaction streams on its own topic plus `:presence`, `:owner`, `:cursors` or `:reactions`. A room whose own topic ends in one of these four is refused with `INVALID_TOPIC` on its streams and actions, whether or not the corresponding surface is enabled. With the topic `'board:' + id`, the room `sales:presence` would otherwise share a topic with the presence stream of the room `sales` without asking that room's guard. The id `owner` alone is refused too, because `board:owner` has the same ending. To allow such ids, put the id elsewhere in the topic, for example `'board:' + id + ':room'`.

A `live.stream` or `live.channel` of your own may use such a topic. It then receives the events of that room without asking the room's guard, so guard it yourself.

The generated client exposes the streams and actions declared on the room. When you define the room in TypeScript, the client also infers action parameters and return types. Pass the topic arguments (here, `boardId`) before the action payload.

```svelte
<script>
  import { board } from '$live/collab';

  let { boardId } = $props();
  const data = $derived(board.data(boardId));
  const users = $derived(board.presence(boardId));
</script>

<ul>
  {#each users.current ?? [] as person (person.key)}
    <li>{person.data.name}</li>
  {/each}
</ul>

{#each data.current as card (card.id)}
  <Card {card} />
{/each}

<button onclick={() => board.addCard(boardId, 'New card')}>Add</button>
```

A presence entry is `{ key, data }`. `key` identifies the user and `data` is what the room's `presence` function returned for the user's newest connection. When a member reloads the page or opens a second tab after a change of name, everybody sees the new name. Selection, locks and typing stay as they are.

The data needs a JSON form. If the function throws or returns a BigInt, a cycle or a function, the connection gets the room's data but is not listed as a member, and the server reports [`room.presence.failed`](errors.md).

Derive each store from `boardId` so they all follow the same board when the parent changes the prop.

`cursors: true` adds a `board.cursors(boardId)` stream. See [Multiplayer](multiplayer.md) for sending and drawing cursors and for a roster that names the current user and leaves them out of the list.

With several servers, or several [workers](clustering.md#what-each-worker-keeps-for-itself) of one server, [set `platform.redis`](redis.md#share-room-lists-between-instances) so everyone sees the same list.

## How the config is read

Vite builds the client from your `live.room()` or `live.multiplayer()` declaration. Keep the config and actions visible in the same file.

| Form | What the plugin can read |
| --- | --- |
| Object literal or local `const` | Shorthand keys, methods, local spreads and later overrides, including `actions: boardActions` and `live.multiplayer(config)`. Spreads require an exactly readable object. |
| `Object.freeze({ ... })` or `Object.assign({}, a, b)` | The resulting object. |
| Inline `withDefaults(config)` or `withDefaults({ ... })` | The single object argument. The wrapper can add unseen keys. |
| A `const` holding another call, such as `z.object({ ... })` | No visible config or action members. |
| Other expressions for config, `actions` or `windows` | The first written object, including `name: value`, `name()` and, in actions, local function shorthands like `withAudit({ save })`. This includes multi-argument wrappers, curried calls, conditionals and function results. |
| Imports, `let`, `var` or local constants later modified by assignment or `Object.assign` | Unknown values. A flag supplied this way counts as enabled. |

Changes made inside a function that receives the object are invisible to the build. An unreadable later entry can override a key the plugin saw.

The keys that shape the client - `presence`, `cursors`, `owner`, `typing`, `locks`, `reactions`, `selections`, `actions`, `merge`, `key`, `enumerable` and `meta` - need to be readable in that file. Spreading an imported object is fine for server-only keys such as `guard`, `init`, `onJoin` or `history`; a client-shaping key that only arrives through it gives the client no member for it.

When part of the config cannot be read and could supply `presence` or `owner`, a `board.room(...)` the client does have still joins the room, so its sends are not dropped.

`actions` (and an aggregate's `windows`) set to an object literal, a `const` object, `Object.freeze(...)` or `Object.assign(...)` give all their keys.

Set to anything else - a wrapper call such as `withAudit({ ... })` among them - they give the `name: value` and `name()` members of the first object written there, and a shorthand that names a function in the file; in an object that may be a wrapper's options rather than the config (no `topic` the build can see), only an `actions` object written there is read.

A `merge`, `key` or `selections` value written as a template literal with `${...}` cannot be read at build time and fails the build, whether written in the call or reached through a spread or a const - except in a wrapper's options reached through a const that declares no `topic`, where it is left unknown.

## Room hooks shortcut

Rooms expose a `.hooks` property for one-liner wiring in `hooks.ws.js`.

It is the hook set `realtime()` returns with no options (one frozen object shared by every room), so `init` arms strict wire-subscribe authorization at startup and a raw subscribe frame cannot reach a guarded room's topic; use `realtime({ ... })` itself when the app needs options:

```js
// src/hooks.ws.js
import { board } from './live/collab.js';

export const { open, close, message, unsubscribe, init, shutdown } = board.hooks;
```

## Lag compensation

For real-time games, the moment a player acts and the moment the server evaluates that action are separated by network latency - by the time a shot arrives, the target has moved on the server.

A room can opt into a bounded history of state snapshots and evaluate actions against the state *as it was when the player acted*. Declare `history` with a `capture` function that returns a snapshot of your own state, and call `ctx.compensate()` inside an action with the client-stamped command time, passed as an ordinary action argument:
<!-- doc-code: ambient names="live" -->
```js
export const game = live.room({
  topic: (ctx, gameId) => 'game:' + gameId,
  init: async (ctx, gameId) => loadWorld(gameId),
  topicArgs: 1,
  history: {
    capture: (gameId) => snapshotPlayers(gameId)  // plain data, recorded after every action
  },
  actions: {
    move: async (ctx, gameId, dir) => applyMove(gameId, ctx.user.id, dir),
    shoot: async (ctx, gameId, targetId, firedAt) => {
      const result = await ctx.compensate(firedAt, (state, meta) => {
        const target = state.players[targetId];
        const hit = target && hitscan(state.players[ctx.user.id].pos, target.pos);
        return { hit, rewoundMs: meta.age };
      });
      if (result.hit) ctx.publish('hit', { by: ctx.user.id, target: targetId });
      return result;
    }
  }
});
```

```js
// Client: stamp the moment the player fired with the local clock.
game.shoot(gameId, targetId, Date.now());
```

After each successful action, the server calls `capture` to record a snapshot in the room topic's history. Return the snapshot synchronously. If capture throws or returns a promise, the server skips recording and preserves the action result. A failed action records nothing.

| History option | Default | What it limits |
| --- | ---: | --- |
| `maxEntries` | 300 | Snapshots in each topic's ring buffer |
| `maxAgeMs` | 2000 | How far the server can rewind, in milliseconds |
| `maxTopics` | 100 | Topics per room export. The least recently used topic is evicted first. |

A quiet topic keeps its ring until the next access or eviction. Allow space for `maxTopics * maxEntries` snapshots per room export.

Every member can evaluate an action against the same snapshot. To keep private views out of history, `capture` receives only the room arguments. It never sees the acting user's `ctx`. Return plain data with no live references. The server freezes the snapshots.

- **Rewind window.** The client stamps the action. The server can rewind only within its own history. An expired stamp, an empty ring or a nested `compensate` call uses the current state and reports `meta.fallback: true`. The server never substitutes the oldest snapshot.

  A common window for games is 500-2000ms. A longer `maxAgeMs` gives high-latency players more time to peek. Guard the room ids a user can act on, too. Otherwise a single user can fill the topic limit and evict other rooms' histories.
- **Clock skew.** The server compares stamps with its wall clock. A fast client clock can skip the rewind with `fallback: false`. A clock behind by more than the window always gets `fallback: true`.

  Both cases are silent. Use a server-synced clock instead of raw `Date.now()`. With a [smoothed-entity view](smoothed-entities.md), use `view.now()` for both prediction and compensation.
- **Publishing.** Evaluate first, then publish the result. A room publish inside the evaluation goes out immediately, even if the action later throws.
- **Cost.** Without `history`, actions skip recording. With it, most of the cost is `capture`. A 32-player snapshot takes about 2-4us per action in a checkout with `NODE_ENV=production node bench/compensate.mjs`. Development mode takes several times longer because it deep-freezes snapshots to catch mutations.

  A rewind that finds a snapshot in the ring costs a clock read and a binary search. It reuses the frozen data.
- **With client prediction.** If clients predict and reconcile, capture every field the reconciliation compares (position-only snapshots suffice for hitscan, not for replaying movement), and stamp commands with the same clock the prediction loop uses - `view.now()` on a [smoothed-entity view](smoothed-entities.md).

`tolerance` (per call: `ctx.compensate(t, fn, { tolerance: 20 })`) skips the rewind when the stamp is within that many milliseconds of now - the low-latency common case.

## Room enumeration (lobby browser)

To show a lobby, supply `meta` on the room or use `enumerable: true` for counts alone. This adds `rooms()` to the generated room export. The client imports `RoomsList` from `svelte-realtime/rooms` for you.
<!-- doc-code: ambient names="live" -->
```js
export const game = live.room({
  topic: (ctx, id) => 'game:' + id,
  topicArgs: 1,
  init: async (ctx, id) => loadGame(id),
  meta: (id) => ({ name: nameFor(id), map: mapFor(id), cap: 32 })   // opt-in; resolved once when a room opens
});
```
```svelte
<script>
  import { game } from '$live/game';
  const lobby = game.rooms();   // a snapshot, then live
  $effect(() => () => lobby.destroy());
</script>

{#each [...lobby.rooms] as [id, r] (id)}
  <a href={'/game/' + id}>{r.meta.name} - {r.count}/{r.meta.cap}</a>
{/each}
```

How it behaves:

- **Active rooms.** The first subscriber to `game:7` opens the room. The last to leave closes it. The lobby gets a snapshot on subscribe, then live updates to `count` as players join or leave. There is no polling.
- **`lobby.rooms` is a reactive `Map` keyed by the room args** - the single arg (a `gameId`) when the room takes one, else a JSON-encoded arg tuple. Each value is `{ args, count, meta }`. `lobby.list()` returns a one-shot snapshot array without opening a live subscription (a refresh button, a one-off fetch).
- **`lobby.status`** is the `status` of the stream behind the lobby. It tells an empty lobby (`connected`) from one that has not loaded (`loading`, `error`).
- **Browser reads.** Call `list()` in an event handler, in `$effect` or behind `browser` from `$app/environment`. A `+page.server` load cannot read the roster.

  During server rendering, `rooms` is an empty `Map` and `list()` resolves to `[]`, even in a universal `+page.js` load. The client takes over on hydration.
- **This is the lobby occupancy read.** A room that is missing from the view has no subscribers (or, with a predicate, is hidden from this caller), so show it as 0. `count` counts connections subscribed to the room's data stream, so two tabs of one user count twice.

  It carries no identities, which makes it safe to show to anyone who can see the room; to see who is in a room, join it and read its `presence`. The extensions `createPresence()` store is a separate registry: its `count(topic)` and `list(topic)` do not see `live.room` presence or membership and report 0 for a room with players in it.
- **Room details.** Opening the room runs `meta(args)`. The result stays until the room closes, so use it for details like name, map and cap. `meta` must be synchronous. If it throws or returns a promise, the room still opens with empty metadata. Put changing values in the room's data stream.
- **Off by default.** Omitting both `meta` and `enumerable` skips the registry and enumeration stream.


With `platform.redis`, all servers share one list of rooms, members and hosts. The first subscriber anywhere opens the room. `count` sums subscribers across servers, and the room closes when the last one leaves.

Redis holds one roster hash per room export. The publish bus carries updates to every instance, so the lobby works behind a load balancer.

Each server runs `meta(args)` once for its first subscriber of an open room. The result of the server that opened the room is the one everybody sees. Make it a pure function of the room arguments and return a JSON-serializable value.

Assign the Redis client of the extensions or an ioredis client. Each server stores how many sockets it has in the room and repeats the write until Redis confirms it, so a lost answer or a reload on the same socket never counts twice. Presence and the host role count each user once per server, also with several tabs. With a client that has no `eval` or `pipeline`, every server keeps lists of its own and logs a warning.

- **Graceful shutdown.** Visitors have five seconds to reconnect elsewhere and keep their place and the host role. Anyone who does not return drops off about 5-10 seconds after the stop.
- **Crash.** Each server renews a 45-second lease every five seconds. The others remove the members of a crashed server within about a minute and choose one new host per room. A room that no server uses at that time is cleaned up when somebody opens it or lists the rooms.
- **Quiet rooms.** A running server keeps its rooms in Redis. A room without a server expires after an hour.
- **Redis outage.** Connected clients keep their last list and new visitors can still load the page. Once Redis answers, the server writes the joins and leaves it missed and refreshes the affected views. If Redis came back empty, or lost only some of the rooms, the members are back within about a minute. A `room.store.failed` event reports the start of an outage.
- **Lost updates.** Every server counts the changes that reach its viewers. When one is missing, because its server died or the bus lost it, the view is loaded again within about a minute.

**Upgrading a cluster.** Servers on 0.6.0-next.93 or older keep plain counts that do not say which server they belong to, so nobody can take them off when such a server stops. Stop all old servers before you start the new version. It ignores their lists and starts each room over with the first person who joins. With old and new servers side by side, neither sees everybody, and people who join on an old server can stay in the lists.

Without `platform.redis`, `rooms()` lists the rooms active on the connected [worker](clustering.md#what-each-worker-keeps-for-itself).

### Per-caller visibility (`enumerable` as a predicate)

Some rooms should not appear in everyone's lobby - private matches, clan lobbies, invite-only sessions. Pass `enumerable` a predicate instead of `true` and each caller sees only the rooms it is allowed to see:
<!-- doc-code: ambient names="live" -->
```js
export const game = live.room({
  topic: (ctx, id) => 'game:' + id,
  topicArgs: 1,
  init: async (ctx, id) => loadGame(id),
  meta: (id) => ({ name: nameFor(id), clan: clanFor(id), private: isPrivate(id) }),
  enumerable: (ctx, room) => !room.meta.private || (!!ctx.user?.clan && ctx.user.clan === room.meta.clan)
});
```

The predicate receives the requesting connection's `ctx` and the room's card (`{ topic, args, count, meta }`) and returns a boolean (or a promise of one). What it guarantees:

- **Hidden rooms.** A denied room stays out of both the `rooms()` snapshot and `list()`. The server sends deltas individually to subscribers, so a hidden room's existence, player count and metadata stay private.
- **Changes to access.** The predicate runs on each delta. A newly visible room arrives as a fresh entry. If access ends, the client gets a removal with only the key it already knew.
- **Fail closed.** A predicate that throws or rejects denies. There is no configuration in which a hidden room degrades to visible.
- **Across instances.** The receiving server checks each lobby update for each local viewer, including updates delivered together over Redis. Server-side effects, derived streams and aggregates see the original events. Apply the same visibility rules to any data you expose through those handlers.
- **Cost is opt-in and local to the export.** `enumerable: true` (and every other stream in the app) keeps the shared single-frame fan-out. With a predicate, each of this export's lobby deltas walks that channel's local subscribers and evaluates the predicate per subscriber - fine for lobby-scale channels; keep the predicate cheap and synchronous when you can. Async predicates can use the callback's abortSignal for cancellation.

  They have a five-second decision budget and live deltas stay ordered per channel. If bounded work must be skipped, the affected lobby requests a fresh, per-caller snapshot without closing the connection.
- **Multiple workers.** Connect the usual cluster pub/sub bus so the instance holding each subscriber can filter incoming deltas. Each caller also gets a filtered snapshot, whether the roster lives in Redis or in memory.

**Limits for filtered lobbies.** One worker admits 16 snapshots at once, up to
four per socket and eight per tenant when tenancy is configured. A snapshot
can inspect at most 1,024 rooms. The Redis roster is read in full before that
check. Each room entry needs to fit in 64 KiB.

Snapshots share 1 MiB of
projection space per worker, so one large read can temporarily block even
a small one. A busy or oversized snapshot fails with `UNAVAILABLE` and
never replaces the lobby with a partial list.

A timed-out decision releases its worker slot. Until it settles, the same
socket cannot start another lookup with that predicate. Each predicate
retains charges for up to 64 outstanding decisions and 16 roster reads,
including abandoned work. Give the underlying query its own timeout.

When the server asks a viewer to refresh after a missed update, the client
spreads requests over one second. A busy refresh gets up to three retries
after one, two and four seconds plus jitter. If those fail, retry after
the underlying store or predicate recovers.

### Unguessable join / share codes (`shortCodes`)

A lobby can hide a room while its share link still exposes a sequential id like `?game=1` or `?game=2`. Use `shortCodes()` to turn a counter into a hard-to-guess, non-sequential code and back.

```js
import { shortCodes } from 'svelte-realtime/server';

const codes = shortCodes({ secret: process.env.CODE_SECRET }); // 6-char codes by default

const code = codes.encode(gameId);   // 42        -> "7Qm2xK"  (unguessable, fixed length)
const id   = codes.decode('7Qm2xK'); // "7Qm2xK"  -> 42        (or null if malformed)
```

- **Bijective and reversible.** Built on a keyed Feistel network, so the mapping is collision-free with no lookup table, and `decode` recovers the id with your secret - no database round-trip to resolve a code.
- **Unguessable, not sequential.** Adjacent ids map to unrelated codes, so a code cannot be incremented to reach the next room. Keyed by your `secret`, which is what makes the scrambling unpredictable.
- **Keep codes stable.** Set the same `secret` on every server, for example through an environment variable. Codes then survive restarts and resolve on every worker and server. Omitting it generates a random key per worker and triggers a development warning. Use that only for local development.
- **Keep the room `guard`.** A code identifies a room. It grants no permissions. Because `decode` covers the whole code space, check that the decoded id exists in your store and that the caller may join. Use the visibility predicate to hide the room from the lobby as well.

The default `length` of 6 gives `62^6` possible codes (about 56.8 billion). The maximum length is 8.

`rounds` defaults to 4. Each Feistel round mixes one 32-bit round key. Too few rounds limit the effective key space even with a strong `secret`, so values below 4 are rejected. The codec is pure and deterministic and works in the DST simulator.

> **Upgrading from 0.6.0-next.89 or earlier: existing codes change.** The key is now derived by HMAC-SHA256 over your `secret` instead of being squashed into a 32-bit seed (which one known `(id, code)` pair could recover offline in about 30 seconds).
>
> The same `secret` therefore produces a **different code for the same id**, and because `decode` is total over the code space an old link does not fail cleanly - it resolves to a *different* id. If you have codes in circulation (share links, printed invites), validate the decoded id against your store before trusting it - the guidance above, which now carries real weight - or mint fresh codes and retire the old links.

## Room ownership (`owner: true`)

A lobby needs someone in charge: the member who can start the game, kick a troll, or close the room. Modeling that as a boolean on your own state breaks the moment the host disconnects - now nobody can act.

Opt in with `owner: true` and the room tracks an **owner role with deterministic succession**: the first member to join holds it, the longest-joined remaining member inherits it when the owner leaves, and an emptied room clears it.
<!-- doc-code: ambient names="live" -->
```js
export const game = live.room({
  topic: (ctx, id) => 'game:' + id,
  topicArgs: 1,
  init: async (ctx, id) => loadGame(id),
  owner: true,
  actions: {
    start:  async (ctx, id) => beginMatch(id),          // owner-only (below)
    kick:   async (ctx, id, who) => removePlayer(id, who),
    invite: async (ctx, id, who) => addInvite(id, who)  // any member
  },
  ownerOnly: ['start', 'kick'],
  onOwnerChange: ({ topic, owner, previous, reason }) => {
    log.info('room %s owner: %s -> %s (%s)', topic, previous, owner, reason);
  }
});
```
```svelte
<script>
  import { game } from '$live/game';
  let { gameId } = $props();
  const owner = $derived(game.owner(gameId));   // { key, reason } - live
</script>

{#if owner.current?.key}
  <p>Host: {owner.current.key}</p>
{/if}
```

How it behaves:

- **Join-order succession:** Each member receives a monotonic join sequence; the first member claims ownership, and when the owner leaves, the earliest remaining member inherits (computed from tracked state, not arrival order). Leaving and rejoining moves a member to the back.
- **Client and server handoff:** `owner(...roomArgs)` snapshots `{ key, reason: null }` and replaces in place on changes (`'claimed'`, `'succeeded'`, `'transferred'`, `'vacated'`). `onOwnerChange` runs once per change, on the server that made it. A change made during a Redis outage is announced when Redis has it.
- **Recovery after a missed transfer:** If replay misses a transfer, for example behind an open breaker, a reload checks the room's current owner even on the first member's original connection. It checks Redis with `platform.redis` and the server's own membership otherwise. The new owner's key then comes with `reason: null`. If Redis cannot confirm the owner, a page that already has a value keeps it while the server retries.
- **Owner-gated actions:** `ownerOnly` rejects non-owners and ownerless rooms with `FORBIDDEN` before the handler runs; naming a missing action throws at declaration time.
- **Action helpers.** Read `ctx.owner()` and `ctx.isOwner()` inside an action. `ctx.transferOwner(to)` uses compare-and-set. It returns `false` unless the caller still owns the room and `to` is a member. On the client, `live.multiplayer()` exposes `room.owner` and `room.isOwner`.
- **Reconnect grace.** The server holds presence, ownership and cursor state for five seconds on unsubscribe or an eligible close. It uses authenticated user IDs and per-connection guest keys. An authenticated owner who returns in time keeps the role.

  Codes 1000, 1001, 1005, 1006, 1011, 1012 and 1014 qualify without `leave: true`. Leave (`4410`), revocation (`4403`), other close codes or a close hook called without a code release state immediately.
- **Standalone or with presence:** `owner: true` tracks membership on its own and shares join/leave transitions when paired with `presence`.
- **Cluster coordination:** With `platform.redis`, join order and ownership are shared by all servers. The host role survives the five seconds of a graceful shutdown and passes on within about a minute after a crash. See [room enumeration](#room-enumeration-lobby-browser) for stops, crashes and Redis outages. Without `platform.redis`, each server process names a host of its own, so set it as soon as a room can have members on more than one server. With several worker threads (`CLUSTER_WORKERS`) and no `platform.redis`, no room has a host: `ownerOnly` actions answer `FORBIDDEN`, `ctx.owner()` is `null`, and each worker reports [`REALTIME-ERR-DEPLOYMENT-CAPABILITY`](errors.md#realtime-err-deployment-capability) once with the reason `room-owner-workers`.
- **Role, not authorization:** Pair ownership with your room `guard` for access control, and with [per-caller visibility](#per-caller-visibility-enumerable-as-a-predicate) and [`shortCodes`](#unguessable-join--share-codes-shortcodes) for discovery. Room ownership is separate from instance-level cron leadership (`configureCron({ leader })`).
