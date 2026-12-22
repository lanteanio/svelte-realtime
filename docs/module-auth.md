# Per-module auth

Every file in `src/live/` can export a `_guard` that runs before all functions in that file. It refuses a caller by throwing or by returning `false`; see [what refuses](access-control.md#what-refuses).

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

## One guard for several modules

Any export named `_guard` counts, whether the file declares it or passes it on. Keep the guard outside `src/live/` and export it from every module it protects:

```js
// src/lib/server/guards.js
import { guard } from 'svelte-realtime/server';

export const adminOnly = guard({ authenticated: true }, (ctx) => ctx.user.role === 'admin');
```

```js
// src/live/billing.js
import { live } from 'svelte-realtime/server';
export { adminOnly as _guard } from '$lib/server/guards.js';

export const refund = live(async (ctx, invoiceId) => db.invoices.refund(invoiceId));
```

A `_guard` that is not a function, for example a misspelled name from `import * as guards`, refuses every call to the module, and one log line names the module.

## Public functions

The build warns about a live module without a `_guard`, because everybody who can connect may call its functions. It does not look into `export * from`, so export a shared guard by name. If everyone may call a function, say so with `live.public(fn)`, for example `export const serverTime = live.public(() => Date.now())`. It also wraps streams, as in `live.public(live.stream(...))`.

`live.public` changes no access. A `_guard`, middleware and transport authorization still apply.

One public function silences the warning for the whole module, so keep protected functions in a guarded module.
