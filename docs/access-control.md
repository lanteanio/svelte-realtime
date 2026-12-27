# Access control

Use the `filter` / `access` option on `live.stream()` to control who can subscribe. The predicate receives `ctx` and is checked once at subscription time. If it returns `false`, the subscription is denied and no data is sent: with `FORBIDDEN` for a signed-in caller, with `UNAUTHENTICATED` for a visitor [without an ID](#require-a-signed-in-user).

After that every subscriber of a topic receives every event on it. If not everybody may see every row, choose one of these:

- Give the rows a topic of their own, per user or group, such as `(ctx) => 'tasks:' + ctx.user.id`.
- Check each message for each recipient with [delivery authorization](delivery-authorization.md).

The `transform` option of `live.stream()` does not decide who gets a row. It does not know the subscriber and gives everybody the same result.

```js
import { live } from 'svelte-realtime/server';

// Only admins can subscribe
export const adminFeed = live.stream('admin-feed', async (ctx) => {
  return db.adminEvents.recent();
}, {
  merge: 'crud',
  access: (ctx) => ctx.user?.role === 'admin'
});

// Role-based: different roles get different access
export const items = live.stream('items', async (ctx) => {
  return db.items.all();
}, {
  merge: 'crud',
  access: live.access.role({
    admin: true,
    viewer: false
  })
});
```

For **per-user data isolation**, use dynamic topics so each user subscribes to their own topic. `access` runs before the topic function, so a visitor who is not signed in is refused before `ctx.user.id` is read:
<!-- doc-code: ambient names="live" -->
```js
// Each user gets their own topic - no cross-user data leakage
export const myOrders = live.stream(
  (ctx) => `orders:${ctx.user.id}`,
  async (ctx) => db.orders.forUser(ctx.user.id),
  { merge: 'crud', key: 'id', access: live.access.owner() }
);
```

| Helper | Description |
|---|---|
| `live.access.owner(field?)` | Subscription allowed if `ctx.user[field]` identifies somebody (default: `'id'`) |
| `live.access.team()` | Subscription allowed if `ctx.user.teamId` identifies a team |
| `live.access.role(map)` | Role-based: `{ admin: true, viewer: (ctx) => ... }` |
| `live.access.org(opts?)` | Subscription allowed if `args[0]` matches `ctx.user.organization_id`. Configurable via `{ from, orgField }` |
| `live.access.user(opts?)` | Subscription allowed if `args[0]` matches `ctx.user.user_id`. Configurable via `{ from, userField }` |
| `live.access.any(...predicates)` | OR: any predicate returning true allows the subscription |
| `live.access.all(...predicates)` | AND: all predicates must return true (with no predicates it denies) |

The `from` function of `live.access.org()` and `live.access.user()` must extract the ID synchronously. An `async` function is refused at declaration; a function that returns a promise fails that subscription. Use a custom async `access` predicate if the ID needs a lookup.

### What counts as an ID

| Value | `owner()`, `team()` | `org()`, `user()` |
| --- | --- | --- |
| Non-empty string, number (including `0`) | Accepted | Compared with `===`, so a numeric ID needs a numeric argument |
| Empty string, `null`, boolean, plain object | Refused | Refused |
| Object ID such as a Mongo `ObjectId`, a `Buffer` or a Prisma `Decimal` | Accepted | Never equal to a value from the wire |

`live.push`, `live.revoke` and `live.forget` take the text form of an ID instead: user 42 is `'42'`. See [which ids work](push.md#which-ids-work).

The empty string is refused because `{ id: session?.userId ?? '' }` is a common way to say "no session".

If `ctx.user` holds a string and the argument is a number, convert the argument: `live.access.org({ from: (ctx, id) => String(id) })`. For object IDs, store a string on `ctx.user` in `upgrade()` or compare both sides in your own predicate.

`role(map)` only matches roles your map declares itself. A role named `'constructor'` does not match. A mapped value other than `true` or a function denies.

`live.access.org` and `live.access.user` follow the SQL `[table]_id` convention. Override the field for non-default user shapes:
<!-- doc-code: ambient names="live" -->
```js
// Stream that takes an orgId arg and verifies the caller belongs to that org
export const auditFeed = live.stream(
  (ctx, orgId) => `audit:${orgId}`,
  async (ctx, orgId) => loadAudit(orgId),
  { access: live.access.org() }
);

// Custom user-shape (e.g. SvelteKit locals.user with camelCase)
access: live.access.org({ orgField: 'organizationId' })
```

## Require a signed-in user

`ctx.user` is the object your `upgrade()` hook returned. The adapter adds the address, so a visitor you accept with `{}` arrives as `{ remoteAddress: '...' }`. `if (!ctx.user)` therefore never refuses anyone.

In `upgrade()`, return `false` to turn a visitor away and `{}` to accept one without a user. An empty answer (`null`, `undefined`, `0`, `''` or no `return`) refuses too, but `svelte-adapter-uws` up to `0.6.0-next.99` accepts it. Do not return what a session lookup answered: `await` it, test it, and return `false` when it found nobody. Some session libraries answer with an object such as `{ user: null }` when nobody is signed in. An object is an accepted visitor, so test the field inside.

In guards and handlers, check for an ID instead of `!ctx.user`. In a module guard:

```js
// src/live/orders.js
import { guard } from 'svelte-realtime/server';

export const _guard = guard({ authenticated: true });
```

This refuses a connection with `UNAUTHENTICATED` unless `ctx.user` carries an `id`, `user_id` or `userId` that [counts as an ID](#what-counts-as-an-id). A handler that reads `ctx.user.id` needs that exact field, so check it with `live.access.owner()`. It follows the same ID rules:

```js
import { live } from 'svelte-realtime/server';

export const saveDraft = live.scoped(live.access.owner(), async (ctx, draft) => {
  return db.drafts.save(ctx.user.id, draft);
});
```

On a stream, use `access: live.access.owner()`. For sessions that carry `user_id` or `userId`, name the field in both places, as in `live.access.owner('user_id')` and `ctx.user.user_id`, or map it to `id` in `upgrade()`. The guard and `owner()` then admit the same users.

Some sessions have no ID field. Auth.js returns `{ name, email, image }` and OIDC payloads use `sub`. Map one of their fields to `id` in `upgrade()`, or those users are refused too. Return `false` to refuse a connection outright:

<!-- doc-code: fragment reason="Upgrade hook body; session is supplied by application authentication." -->
```js
// src/hooks.ws.js, inside upgrade()
return session ? { id: session.user.sub, ...session.user } : false;
```

Add your own check after the built-in one:

```js
import { guard } from 'svelte-realtime/server';

export const _guard = guard({ authenticated: true }, (ctx) => ctx.user.role === 'admin');
```

A refusal reaches the client as `UNAUTHENTICATED` for an anonymous caller and as `FORBIDDEN` for a signed-in one. The same goes for a plain `Error` thrown from a guard, which stays on `.cause` for your server logs. Throw `LiveError(code, message)` to choose the code and message the client sees.

### What refuses

| Check | Refuses when it | Admits when it |
| --- | --- | --- |
| Module `_guard`, each function of `guard(a, b)`, `guard` of a room, multiplayer or smooth room | throws, or returns `false`, `null`, `0`, `''`, `NaN` or an `Error` | returns `undefined` or anything else |
| `access` and `filter` of a stream, `live.scoped` | throws, or returns any falsy value, `undefined` included | returns any truthy value |
| `guard` of a [document](shared-documents.md) | throws, or returns no `read` right, `undefined` included | returns `true` or `{ read: true }` |

A guard that returns nothing admits, so that one that only throws or only fills `ctx` works. A lookup that gives `undefined` for "not a member" therefore admits as well: write `return row != null`, or throw.

A check cannot be a generator function (`function*`): a call returns an iterator without running the body. Realtime refuses one where it is declared, and refuses the caller when a plain function returns such an iterator.

In development, one log line per guard says when its return value refused a caller, and one when it admitted with a value other than `true`. A guard whose last expression happens to be falsy, such as `(ctx) => ctx.user.banned && deny()`, needs braces around its body.

`live.room({ guard })` works the same way. A room guard runs **before** the subscription, so a refused visitor never appears in the room list or the presence roster.

## A protective option under the wrong name

Streams are protected by `access` or `filter`. Rooms, multiplayer rooms, smooth rooms and documents are protected by `guard`. Around `live()`, `live.binary()`, `live.upload()` and `live.derived()` put `live.scoped(predicate, fn)`, or export a [module guard](module-auth.md).

A declaration throws when it gets a protective option it does not have, such as `guard` on a stream, or a misspelled one, such as `acces`. The message names the right form. These are `access`, `filter`, `guard`, `auth`, `authorize`, `validate`, `rateLimit`, `maxSize`, `piiRedact`, `transform` and `authorizeDelivery` on every declaration, and misspellings of whatever else checks, hides or limits something where it exists, such as `ownerOnly` or `privacy`. `vite build` stops with the same message when the option is written directly into the call.

`guard()` accepts only `authenticated` as an option. Other conditions go in a function, for example `guard({ authenticated: true }, (ctx) => ctx.user.role === 'admin')`. An unknown option in `guard()` throws on load, and `vite build` stops when it can read the option in source. Other declarations ignore unrelated unknown options and name them once in the development log. An option set to `undefined` counts as absent.

## Masking path existence (`maskNotFound`)

By default, unknown text, batch, binary and upload paths return the same denial as a guard. Anonymous callers get `UNAUTHENTICATED` and signed-in callers get `FORBIDDEN`. Binary and upload type and limit checks run after authorization.

Set `maskNotFound` to `false` if callers need to recognize missing paths.

<!-- doc-code: ambient names="realtime" -->
```js
realtime({ maskNotFound: false });
```

## What clients see

With masking disabled, `NOT_FOUND` distinguishes a missing path from a protected endpoint. With masking enabled, calling a stream as a plain RPC also returns the generic denial.

Masking only changes response contents. Guard timing can still vary. Keep your custom `LiveError` guard messages and middleware responses generic if path existence is private.

Server metrics still record `NOT_FOUND`. In development, the server can warn about unknown paths on all four transports.

Each socket has four slots for uploads awaiting authorization, independent of private handler limits. Further attempts receive `TOO_MANY_UPLOADS`. Cancelling frees buffered bytes immediately. A pending guard keeps its slot until it settles.

## `live.scoped(predicate, fn)`

Wrap an RPC handler with a per-call access predicate that throws `UNAUTHENTICATED` (no authenticated identity) or `FORBIDDEN` (predicate rejects). Composes with `live.validated`, `live.rateLimit`, etc.
<!-- doc-code: ambient names="live" -->
```js
export const editOrgSettings = live.scoped(
  live.access.org({ from: (ctx, input) => input?.orgId }),
  live.validated(SettingsSchema, async (ctx, { orgId, ...patch }) => {
    return db.orgs.update(orgId, patch);
  })
);
```

## Subscribe-time checks

Put `live.scoped` on a stream or channel declaration. It runs once per subscription after the stream's `access` and before the socket joins. It receives arguments parsed by the `args` schema and covers loader, channel, replay, `delta` and `delta.fromSeq` answers.

A refusal returns `UNAUTHENTICATED` or `FORBIDDEN` without subscribing or sending data. A thrown `LiveError` keeps its code. Other exceptions return `INTERNAL_ERROR`. Refusals bypass the stream's `onError`.

| Declaration | Where to check access |
| --- | --- |
| `live.stream`, `live.derived` | Leading `live.scoped` layers on the loader run outermost first after `access`. |
| `live.room`, `live.multiplayer` | Scoped `init` gates the data stream after `guard`. Use `guard` for sub-streams, actions and cursor sends. |
| `live.channel` | There is no `access` option. Use `live.scoped((ctx) => ctx.user?.role === 'admin', live.channel('admin:alerts'))`. |
| `live.flag`, `live.aggregate` | Wrap the declaration. Flag methods `.get`, `.set` and `.getLatest` and per-window aggregate streams stay available. |
| [Circuit breaker](circuit-breaker.md) | Use `live.scoped(predicate, live.breaker(options, fn))`. The reverse order fails at declaration. |

## Wrapper order

Use `live.public`, `live.gate`, `live.scoped`, `live.breaker` or `pipe` to preserve a stream export for generated clients, subject to each wrapper's rules.

- `REALTIME-ERR-SCOPED-BELOW-WRAPPER` means a loader has another wrapper outside `live.scoped`. Move the predicate outermost. Use `live.stream(..., { args: schema })` for validated input. Plain RPCs keep declaration order.
- `REALTIME-ERR-NESTED-STREAM-LOADER` means a loader is a realtime export or lazy wrapper. Supply the actual loader function.
- `REALTIME-ERR-STREAM-RPC-WRAPPER-ORDER` means `live.validated`, `live.rateLimit`, `live.idempotent` or `live.lock` wrapped a completed stream or channel. Wrap the loader instead, as in `live.stream(topic, live.rateLimit(config, loader))`.

## Refreshes and delivery

A check inside the loader body, including a closure, `bind` or an opaque wrapper, runs only when that body runs. Channel, replay and delta responses can bypass it. Put the predicate on the declaration or in `access`.

Loader refreshes check the selected context. Fixed-source derived recomputes share one value and skip scoped admission checks. Dynamic derived recomputes check the chosen subscriber and publish to the topic. Use [delivery authorization](delivery-authorization.md) for a current check on every recipient.

## Subscribe-denial codes on stream stores

When a server denies a subscription, the stream store's `error` holds an `RpcError` with the denial code. This page subscribes to the audit feed for the `orgId` returned by its `load` function.

```svelte
<script>
  import { errorText } from '#lib/error-text.js';
  import { auditFeed } from '$live/audit';

  let { data } = $props();
  const feed = $derived(auditFeed(data.orgId));
  const err = $derived(feed.error.current);
</script>

{#if feed.current !== undefined && !err}
  <p>{feed.current.length} audit entries</p>
{:else if err?.code === 'UNAUTHENTICATED'}
  <p>Please sign in to view audit history.</p>
{:else if err?.code === 'FORBIDDEN'}
  <p>You don't have access to this organization's audit log.</p>
{:else if err?.code === 'RATE_LIMITED'}
  <p>Too many requests. Please wait a moment.</p>
{:else if err}
  <p>Audit feed unavailable: {errorText(err)}</p>
{/if}
```

Custom denial reasons returned from a server-side `subscribe` hook (e.g. `'KYC_PENDING'`) flow through verbatim as the `code` field. Any string refuses, the empty string included: a hook that builds its reason and ends up with none, such as `errors.join(', ')`, refuses with the code `FORBIDDEN`. Return nothing, `null` or `true` to admit. The same denial fans out to every stream subscribed to the topic.

## Revoking access to open subscriptions

Guards run at subscription time. If you can revoke a role, assignment or session while the stream stays open, add `realtime({ authorizeDelivery: (ctx, delivery) => ... })`.

Each worker checks every outbound message per recipient, except RPC, upload and protocol responses. The policy sees `kind`, wire `topic`, `event`, `data` and the admitting stream's `rpc` and `args`. Only a literal `true` permits delivery.

A refusal closes the connection with code 1013. Startup fails unless you use svelte-adapter-uws 0.6.0-next.99 or newer.

Export `init` from the same `realtime()` call. Otherwise the policy and the strict wire subscription check take effect only after a connection reaches a realtime hook. See [delivery authorization](delivery-authorization.md).
