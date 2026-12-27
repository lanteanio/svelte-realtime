# Global middleware

Use `live.middleware()` to register cross-cutting logic that runs before per-module guards on every RPC and stream call, and around the loader re-runs described below.

Call it in `src/hooks.ws.js` or a file that this one imports. There it is in place before the first call, and an error in it stops the start.

```js
// src/hooks.ws.js
import { live, guard } from 'svelte-realtime/server';

// Logging middleware
live.middleware(async (ctx, next) => {
  const start = Date.now();
  const result = await next();
  console.log(`[${ctx.user?.id}] took ${Date.now() - start}ms`);
  return result;
});

// Auth middleware - rejects unauthenticated requests globally
const signedIn = guard({ authenticated: true });
live.middleware(async (ctx, next) => {
  await signedIn(ctx);
  return next();
});
```

The guard checks the ID, not `ctx.user` itself. Visitors without a session [also have a `ctx.user` object](access-control.md#require-a-signed-in-user).

Middleware runs in registration order and applies to RPC, stream and upload calls. Each must call `next()` and return its result, or return `{ ok: false, code, error }` (or throw a `LiveError`) to refuse the call.

A refusal answers immediately. You can enforce a timeout with `Promise.race`,
though a handler that already started keeps running.

- If middleware swallows a failure from `next()`, the caller still receives
  that failure.
- Returning without calling `next()` or providing a response envelope fails
  the call with `INTERNAL_ERROR`.
- Calling `next()` after the response rejects without running the handler.

When no middleware is registered, the chain adds no overhead.

A file in `src/live` that calls `live.middleware()` loads before the first call is answered, and every call waits for it. The same holds when `live` is imported under another name, assigned to a `const`, accessed with brackets, or wrapped in a TypeScript cast; whitespace and comments between the name and the dot do not defer it. If the build cannot inspect a possible middleware call, it stops and names the file. If the file fails to load, its check would be missing, so every call is refused with `UNAVAILABLE` until you fix it and restart the server. The log names the file and the reason. Calls wait for the end of the `init` hook in `src/hooks.ws.js` first, so such a file may use at its top what `init` prepares, unless a page or an endpoint imports something from it: a request for that page runs the file at once. For such a file prepare it in `init` of `src/hooks.server`. After 30 seconds from the start they no longer wait: until `init` has ended, for 5 minutes at most, every call is refused with `OVERLOADED` and `.load()` throws `UNAVAILABLE`. Streams and the [offline queue](offline-queue.md#retrying-a-busy-server) ask again by themselves. After the 5 minutes the file loads even if `init` still runs. Make connections that can take longer in `init` of `src/hooks.server`, which ends before a built server listens. Export `init` by name: calls do not wait for one that arrives through `export * from`. Do not await a request to the own server in `init`: a page that uses `.load()` would wait for `init` as well, until the 30 seconds are over, and could then fail. After 5 seconds the log says that calls wait ([`lazy.init.waiting`](errors.md#diagnostic-lazy.init.waiting)). With a sharded Redis bus or for a live function that `init` calls itself, the file can load earlier. The Vite plugin reads the text of the live file. It does not see the call in a file that the live file imports: that middleware is missing until the live file is loaded, and the log warns once. A live file that has no exports and only imports the middleware is never loaded, without a warning: import the middleware in `src/hooks.ws.js`.

The order between several such files is not fixed, because each one registers its middleware when it has finished loading. What `src/hooks.ws.js` registers at its top runs first. Where the order matters, for example when one middleware reads what another has put on `ctx`, register them all there, in that order.

To keep context local to a request, run `next` inside an `AsyncLocalStorage`
store. The module guard, `beforeExecute` and the handler can all read that
store across awaits, even as calls from two sockets interleave.
<!-- doc-code: ambient names="live" -->
```js
import { AsyncLocalStorage } from 'node:async_hooks';

export const requestContext = new AsyncLocalStorage();

live.middleware((ctx, next) =>
  requestContext.run({ userId: ctx.user?.id, impersonatorId: ctx.user?.impersonatorId }, next)
);
```

Avoid `enterWith()` in `beforeExecute`: it leaks the store into whatever runs next on the event loop.

## Loader refreshes

Middleware also runs when the server refreshes a loader for subscribers.
These reads use a subscriber's context, even when a different user
published the event that triggered the refresh.

Use `ctx.rerun` to skip or label refreshes in rate-limit, quota or audit
middleware.

| `ctx.rerun` | Source | Request ID |
| --- | --- | --- |
| `null` | Client call | The call's own `ctx.requestId` |
| `'invalidateOn'` or `'staleAfterMs'` | Stream reload | The original subscribe's `ctx.requestId` |
| `'derived'` | Derived recomputation | No subscriber request ID |

A refresh skips the module guard and `beforeExecute` and doesn't count
against the per-connection RPC rate limit.

### Which subscriber supplies the context?

A shared topic runs the loader once for all subscribers. It starts with
the earliest completed subscription still active. If that subscriber
leaves, the next takes over. A resume from replay or a delta counts just
like a subscription that ran the loader.

A stream reload copies the subscriber's `ctx`, including anything the
guard attached. A dynamic `live.derived` recomputation creates a fresh
`ctx` with `ctx.ws` set to `null`, as in `.load()`, because the result
serves every subscriber.

### Skipping a refresh

- Return without calling `next` to skip the whole refresh. Nothing loads
  or publishes, and subscribers keep their current value.
- Throw before calling `next` to refuse just that subscriber. The server
  runs middleware again for the next one.
- If every subscriber is refused, the server skips the refresh and
  reports the error to the stream's `onError` or, for a derived stream,
  the server error handler.
- If the loader itself throws, the refresh ends.

Work with no subscriber identity (cron jobs, effects, aggregates, static derived streams, webhooks) runs outside middleware.
