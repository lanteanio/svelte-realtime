# Per-module auth

Every file in `src/live/` can export a `_guard` that runs before all functions in that file.

```js
// src/live/admin.js
import { live, guard, LiveError } from 'svelte-realtime/server';

export const _guard = guard((ctx) => {
  if (ctx.user?.role !== 'admin')
    throw new LiveError('FORBIDDEN', 'Admin only');
});

export const deleteUser = live(async (ctx, userId) => {
  await db.users.delete(userId);
});

export const banUser = live(async (ctx, userId) => {
  await db.users.ban(userId);
});
```

Both `deleteUser` and `banUser` require admin access. No need to check in each function.

The guard runs for calls from the browser and for `.load()` of a stream. Server code cannot call a live function through `$live/...`, because no guard would run. See [calling live functions on the server](ssr-hydration.md#calling-live-functions-on-the-server).

`guard()` accepts several checks and runs them in order. Earlier ones can enrich `ctx` for later ones. Start with `{ authenticated: true }` to [require a signed-in user](access-control.md#require-a-signed-in-user):
<!-- doc-code: ambient names="LiveError, guard" -->
```js
export const _guard = guard(
  { authenticated: true },
  (ctx) => { ctx.permissions = lookupPermissions(ctx.user.id); },
  (ctx) => { if (!ctx.permissions.includes('write')) throw new LiveError('FORBIDDEN'); }
);
```

## Public functions

The build warns about a live module without a `_guard`. If everyone may call a function, say so with `live.public(fn)`, for example `export const serverTime = live.public(() => Date.now())`. It also wraps streams, as in `live.public(live.stream(...))`.

`live.public` changes no access. A `_guard`, middleware and transport authorization still apply.

One public function silences the warning for the whole module, so keep protected functions in a guarded module.
