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

If two differently named live files export the same function, each route still uses the `_guard` of its own file. Loading or calling one file does not change the other's guard.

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

## One file for each name

A guard protects the module of its name, which is the path below `src/live/` without `.js` or `.ts`. So `admin.js` and `admin.ts` in one folder would share a name, and the build and the dev server stop with an error that names both files. Nobody could tell which guard holds for which functions. Merge the two files, rename one, or delete the JavaScript that a compiler left next to its source. This also applies when one of them has no live function.

When the second file appears while `vite dev` runs, the error is logged, and the functions and guards from before stay in force until one of the files is gone.

Files named `admin.d.ts`, `admin.shared.js`, `admin.test.ts` or `admin.mjs` are no live modules and can stay. `admin/index.js` is a module of its own, `$live/admin/index`.

In a test, `env.register()` throws when it gets a second module with the same name, another `_guard`, and without all functions of the first one.

## Public functions

The build warns about a live module without a `_guard`, because everybody who can connect may call its functions. It does not look into `export * from`, so export a shared guard by name. If everyone may call a function, say so with `live.public(fn)`, for example `export const serverTime = live.public(() => Date.now())`. It also wraps streams, as in `live.public(live.stream(...))`.

`live.public` changes no access. A `_guard`, middleware and transport authorization still apply.

One public function silences the warning for the whole module, so keep protected functions in a guarded module.
