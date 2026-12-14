# Rooms

Bundle data, presence, cursors, and scoped actions into a single declaration.

```js
// src/live/collab.js
import { live, LiveError } from 'svelte-realtime/server';
export const board = live.room({
  topic: (ctx, boardId) => 'board:' + boardId,
  topicArgs: 1,
  init: async (ctx, boardId) => db.cards.forBoard(boardId),
  presence: (ctx) => ({ name: ctx.user.name, avatar: ctx.user.avatar }),
  cursors: true,
  guard: async (ctx, boardId) => {
    if (!ctx.user?.id) throw new LiveError('UNAUTHENTICATED');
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
lookup using the authenticated user's ID.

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

A presence entry is `{ key, data }`. `key` identifies the user and `data` is what the room's `presence` function returned.

Derive each store from `boardId` so they all follow the same board when the parent changes the prop.

`cursors: true` adds a `board.cursors(boardId)` stream. See [Multiplayer](multiplayer.md) for sending and drawing cursors and for a roster that names the current user and leaves them out of the list.

With several server instances, [set `platform.redis`](redis.md#share-room-lists-between-instances) so everyone sees the same list.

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

How it behaves:

- **Recording.** After every successful action, `capture` runs and the snapshot joins a per-room-topic ring (`maxEntries`, default 300; `maxAgeMs` rewind window, default 2000ms; topics LRU-capped via `maxTopics`, default 100). A failed action records nothing. Snapshots are frozen - return plain data from `capture`, not live references. Worst-case retention is `maxTopics * maxEntries` snapshots per room export (a quiet topic keeps its ring until it is touched again or LRU-evicted), so size your `capture` output with that envelope in mind.
- **Capture is room-global by design.** It receives only the room-identifying arguments, never the acting user's `ctx`: a snapshot recorded during one player's action is served to *every* room member's later evaluations, so an API that cannot see the acting user cannot accidentally record one user's private view into state another user will read.
- **Trust model.** The client stamps when it acted; the server only honors stamps inside the window it recorded itself. A stamp older than the history window, an empty ring, or a nested `compensate` call all fail safe to *current* state - never the oldest marker - and report `meta.fallback: true`.

  Production game servers run windows of 500-2000ms; longer windows widen the peek advantage a high-latency client gets, so tune `maxAgeMs` to your tolerance. The ring's topic cap is per room export: if your action guard lets a user act on arbitrarily many room ids, that user can cycle honest rooms' history out of the cap - the guard is the mitigation.
- **Clock skew matters.** The stamp is compared against the *server's* wall clock. A client clock running ahead makes every stamp look fresh (no rewind, reported as `fallback: false`); one running behind by more than the window gets permanent `fallback: true`. Both degrade safely but silently - so derive the stamp from a server-synced clock instead of raw `Date.now()`. A [smoothed-entity view](smoothed-entities.md) maintains exactly that clock: stamp with `view.now()` and the compensation window and the prediction loop share one time axis.
- **Publishes during evaluation** are ordinary room publishes, delivered immediately - the same semantics as a publish anywhere else in an action (a publish followed by a throw is delivered there too). The recommended pattern is evaluate first, publish from the result, as in the example above.
- **Cost.** Without `history`, actions are unchanged. With it, recording adds roughly the cost of your `capture` (a 32-player snapshot measures ~2-4us per action with `NODE_ENV=production node bench/compensate.mjs` in a checkout; plain dev mode reads several times that because dev deep-freezes each snapshot to catch mutations), and a ring-hit rewind is a clock read plus a binary search - the cheapest compensate path, since it reuses an already-frozen snapshot.
- **With client prediction.** If clients predict and reconcile, capture every field the reconciliation compares (position-only snapshots suffice for hitscan, not for replaying movement), and stamp commands with the same clock the prediction loop uses - `view.now()` on a [smoothed-entity view](smoothed-entities.md).

`tolerance` (per call: `ctx.compensate(t, fn, { tolerance: 20 })`) skips the rewind when the stamp is within that many milliseconds of now - the low-latency common case.

## Room enumeration (lobby browser)

The generated client imports `RoomsList` from `svelte-realtime/rooms` for the lobby. In a component, list active rooms and player counts through the generated room export. Opt in with a `meta` function (or `enumerable: true` for a count-only list) and the export gains a `rooms()` view:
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

- **A room is "active" while it has a subscriber.** The first client to subscribe to a topic (`game:7`) opens that room in the enumeration; the last to leave closes it. `count` is the live subscriber count and moves as players join and leave. The view is a snapshot on subscribe, then live deltas - no polling.
- **`lobby.rooms` is a reactive `Map` keyed by the room args** - the single arg (a `gameId`) when the room takes one, else a JSON-encoded arg tuple. Each value is `{ args, count, meta }`. `lobby.list()` returns a one-shot snapshot array without opening a live subscription (a refresh button, a one-off fetch).
- **Both are browser reads.** The server render gets an empty view: `rooms` is an empty `Map` and `list()` resolves to `[]`, and the client takes over on hydration. A `+page.server` load has no roster read, and a universal `+page.js` load that calls `list()` gets `[]` on the server render, so call it in the browser (`$effect`, an event handler, or behind `browser` from `$app/environment`).
- **This is the lobby occupancy read.** A room that is missing from the view has no subscribers (or, with a predicate, is hidden from this caller), so show it as 0. `count` counts connections subscribed to the room's data stream, so two tabs of one user count twice.

  It carries no identities, which makes it safe to show to anyone who can see the room; to see who is in a room, join it and read its `presence`. The extensions `createPresence()` store is a separate registry: its `count(topic)` and `list(topic)` do not see `live.room` presence or membership and report 0 for a room with players in it.
- **`meta(args)` is resolved once, when the room opens** (its first subscriber), and frozen - it is the room's display card (name, map, cap). A throwing `meta` never blocks the room; the room appears with an empty meta. Mutable per-room state belongs in the room's own data stream, not in `meta`.
- **Off by default.** A room without `meta` or `enumerable` installs no registry and no enumeration stream, so it is byte-identical to a plain room - you pay only when you browse.

- **Cluster-wide when `platform.redis` is wired.** With the same Redis client presence uses, `rooms()` aggregates across every instance: a room opens on the first subscriber anywhere, `count` is the live subscriber total summed across the cluster, and the room closes only when its last subscriber leaves anywhere. The snapshot is a shared Redis roster (one hash per room export) and the live deltas ride the publish bus to every instance, so a lobby browser works behind a load balancer.

  `meta(args)` is resolved once per open (by the instance that opens the room) and crosses the wire as JSON, so it must be a pure, JSON-serializable function of the room args.

  Each server instance tracks its own room memberships under a short-lived Redis lease that refreshes in the background. On graceful shutdown, the lease switches to the five-second reconnect grace window so visitors reconnecting to another instance keep their place without immediately tearing down the room, while visitors who do not return drop off after five seconds. If an instance crashes hard, its lease expires within about a minute and surviving instances clean up its entries automatically, even in active rooms. Stream reloads on an open socket do not double-count in `rooms()`, and after a Redis outage each instance re-syncs its live memberships and pushes the updated list once Redis answers again - keeping what connected clients already show while Redis is unreachable, while still letting new visitors load the page. Without `platform.redis` (zero-config dev, or a single instance) `rooms()` lists the rooms active on the connected instance, byte-identical to before.

### Per-caller visibility (`enumerable` as a predicate)

Some rooms should not appear in everyone's lobby - private matches, clan lobbies, invite-only sessions. Pass `enumerable` a predicate instead of `true` and each caller sees only the rooms it is allowed to see:
<!-- doc-code: ambient names="live" -->
```js
export const game = live.room({
  topic: (ctx, id) => 'game:' + id,
  topicArgs: 1,
  init: async (ctx, id) => loadGame(id),
  meta: (id) => ({ name: nameFor(id), clan: clanFor(id), private: isPrivate(id) }),
  enumerable: (ctx, room) => !room.meta.private || ctx.user?.clan === room.meta.clan
});
```

The predicate receives the requesting connection's `ctx` and the room's card (`{ topic, args, count, meta }`) and returns a boolean (or a promise of one). What it guarantees:

- **A denied room never crosses the wire to that caller.** Not in the `rooms()` snapshot, not in `list()` - and not in the live deltas either: the enumeration channel stops broadcasting and delivers each delta per subscriber, so a caller cannot learn a hidden room's existence, its player count, or its meta by simply staying subscribed.
- **Visibility is live.** The predicate runs on every delta, so an answer that changes later converges the lobby in place: a room the caller could not see arrives as a fresh entry the moment access is granted, and a room it could see disappears the moment access is revoked - carrying nothing but the key the caller already knew.
- **Fail closed.** A predicate that throws or rejects denies. There is no configuration in which a hidden room degrades to visible.
- **Cost is opt-in and local to the export.** `enumerable: true` (and every other stream in the app) keeps the shared single-frame fan-out. With a predicate, each of this export's lobby deltas walks that channel's local subscribers and evaluates the predicate per subscriber - fine for lobby-scale channels; keep the predicate cheap and synchronous when you can. Async predicates can use the callback's abortSignal for cancellation.

  They have a five-second decision budget and live deltas stay ordered per channel. If bounded work must be skipped, the affected lobby requests a fresh, per-caller snapshot without closing the connection.
- **Cluster and multi-worker deploys need the pub/sub bus** (the standard cluster wiring): filtered deltas are evaluated on the instance that holds each subscriber, which the bus already delivers to. The Redis roster snapshot is filtered per caller the same way the local one is.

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

Per-caller visibility hides a room's *existence*, but a room a user joins by a **code or share link** has a second exposure: if the code is the room's sequential id (`?game=1`, `?game=2`, ...), anyone can scan the id space to find and address rooms. `shortCodes()` turns a monotonic counter into an unguessable, non-sequential code and back:

```js
import { shortCodes } from 'svelte-realtime/server';

const codes = shortCodes({ secret: process.env.CODE_SECRET }); // 6-char codes by default

const code = codes.encode(gameId);   // 42        -> "7Qm2xK"  (unguessable, fixed length)
const id   = codes.decode('7Qm2xK'); // "7Qm2xK"  -> 42        (or null if malformed)
```

- **Bijective and reversible.** Built on a keyed Feistel network, so the mapping is collision-free with no lookup table, and `decode` recovers the id with your secret - no database round-trip to resolve a code.
- **Unguessable, not sequential.** Adjacent ids map to unrelated codes, so a code cannot be incremented to reach the next room. Keyed by your `secret`, which is what makes the scrambling unpredictable.
- **Deterministic.** The same `secret` yields the same codes on every instance and across restarts, so a code minted anywhere resolves everywhere. Set a stable `secret` (an env var); without one a per-process random key is used and a dev warning fires - fine for a single dev instance, but codes then change on restart and differ per instance.
- **Not a substitute for a guard.** A code is a hard-to-guess *handle*, not proof of authorization: `decode` is total over the code space, so validate the decoded id against your store and keep your room `guard` - exactly as you would treat any id a client sends. Pair the two and a private room is hidden from enumeration *and* unaddressable by a guessed code.

`length` (default 6, `62^6` ~ 56.8 billion codes; max 8) and `rounds` (minimum and default 4) are configurable. Each Feistel round mixes one 32-bit round key, so a low round count caps the effective key space no matter how strong your `secret` is - values below 4 are rejected for that reason. The codec is pure and deterministic (safe under the DST simulator).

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

- **The first member claims; succession follows join order.** Every member gets a monotonically increasing join sequence when it enters the room. When the owner leaves, the live member with the lowest sequence inherits - the longest-joined member, computed from tracked state, never from message arrival order. A member who leaves and rejoins goes to the back of the order.
- **The handoff is observable twice.** Clients get the `owner(...roomArgs)` sub-stream: a `{ key, reason }` value that snapshot-loads the current owner and replaces in place on every change (`reason` is `'claimed'`, `'succeeded'`, `'transferred'`, or `'vacated'`; `null` on the snapshot itself). The server gets `onOwnerChange`, fired **exactly once per change cluster-wide** - on the instance that performed it - so a side effect (log, notification, scoreboard write) never fans out N ways.
- **Owner-gated actions.** `ownerOnly: ['start', 'kick']` rejects any other caller with `FORBIDDEN` before the handler runs; a room with no owner rejects too (fail closed - an owner-only action never runs ownerless). Misconfiguration is loud: naming an action that does not exist throws at declaration time, because a typo here would silently leave the action ungated.
- **Inside actions**, `ctx.owner()` reads the current owner, `ctx.isOwner()` answers for the caller, and `ctx.transferOwner(to)` hands the role off explicitly - a compare-and-set that succeeds only when the caller still holds the role and the target is a current member (it returns `false` otherwise and changes nothing). In a `live.multiplayer()` room the aggregated view carries `room.owner` and `room.isOwner` directly.
- **Identity and reconnect.** Members use their authenticated user ID or a per-connection guest key. An unsubscribe or a reconnect-eligible close (1000, 1001, 1005, 1006, 1011, 1012 or 1014 with `leave !== true`) keeps presence, ownership and cursor state for five seconds. An authenticated owner who reconnects within the window keeps the role. Intentional leave (4410), revocation (4403), other close codes and a close hook with no code release the final reference immediately.
- **Works without `presence`.** `owner: true` alone tracks membership for the role without publishing any roster - and composes with `presence` on the same join/leave transitions when both are declared.
- **Cluster-wide when `platform.redis` is wired.** Join order and the role live in a shared per-room roster (one hash per room, TTL-refreshed on activity, exactly like cluster presence), and every transition runs as one atomic script - concurrent joins and leaves on different instances serialize, exactly one instance decides each change, and the handoff event rides the publish bus to every subscriber.

  Ownership shares the same per-instance Redis leases and recovery as presence and `rooms()`: graceful shutdown holds the host role across the five-second reconnect window so rolling deploys do not hand off ownership while the host reconnects to another instance, a crashed instance's lease expires within about a minute so succession runs automatically even in busy rooms, and a Redis read outage keeps connected clients' current host view until Redis recovers and pushes the authoritative host. Without `platform.redis`, ownership is tracked per instance (like presence).
- **The owner is a role, not a permission system.** It answers "who is in charge of this room" - pair it with your room `guard` for who may *enter*, and with [per-caller visibility](#per-caller-visibility-enumerable-as-a-predicate) and [`shortCodes`](#unguessable-join--share-codes-shortcodes) for who can *find* the room. It is also distinct from cluster leadership (`configureCron({ leader })`), which elects an instance, not a member.
