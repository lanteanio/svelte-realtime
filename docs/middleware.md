# Global middleware

Use `live.middleware()` to register cross-cutting logic that runs before per-module guards on every RPC and stream call, and around the loader re-runs described below.

```js
import { live, LiveError } from 'svelte-realtime/server';

// Logging middleware
live.middleware(async (ctx, next) => {
  const start = Date.now();
  const result = await next();
  console.log(`[${ctx.user?.id}] took ${Date.now() - start}ms`);
  return result;
});

// Auth middleware - rejects unauthenticated requests globally
live.middleware(async (ctx, next) => {
  if (!ctx.user?.id) throw new LiveError('UNAUTHENTICATED', 'Login required');
  return next();
});
```

Check the ID, not `ctx.user` itself. Visitors without a session [also have a `ctx.user` object](access-control.md#require-a-signed-in-user).

Middleware runs in registration order and applies to RPC, stream and upload calls. Each must call `next()` and return its result, or return `{ ok: false, code, error }` (or throw a `LiveError`) to refuse the call.

A refusal answers at once, so a middleware can time a call out with `Promise.race`; a handler already started still runs to its end. A failure from `next()` that the middleware swallows answers with that failure, a middleware that returns without calling `next()` and without an envelope fails the call with `INTERNAL_ERROR`, and calling `next()` after the call was answered rejects without running the handler. When no middleware is registered, there is zero overhead.

Middleware encloses the module guard, `beforeExecute` and the handler, so it is the place to establish request-scoped context. Run `next` inside an `AsyncLocalStorage` store and every await in that call sees it, even when two sockets' calls interleave:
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

The chain also runs around the loader re-runs the server makes later on behalf of a topic's subscribers, so those reads carry a subscriber's context rather than the publisher's:

- **`ctx.rerun` tells them apart.** It is `null` on every client call and `'invalidateOn'`, `'staleAfterMs'` or `'derived'` on a re-run, so a rate-limit, quota or audit middleware can skip or label them. A re-run does not run the module guard or `beforeExecute` again and is not counted against the per-connection RPC rate limit. A stream reload keeps the subscribe's `ctx.requestId`; a derived recompute's fresh `ctx` carries no subscriber's request id.
- **One current subscriber per re-run.** A shared topic re-runs once for all its subscribers, under the earliest one, in the order their subscribes completed, that is still subscribed; when it leaves, the next one takes over. A subscriber that resumed from a replay or a delta counts like one that ran the loader.

  A stream reload gets a copy of that subscriber's subscribe `ctx` (with what the guard attached to it). A `live.derived` recompute gets a fresh `ctx` with `ctx.ws` set to `null`, as in a `.load()` call, because its output serves every subscriber.
- **Skip or refuse.** Middleware that returns without calling `next` skips the re-run: nothing is loaded or published, and subscribers keep their current value. Middleware that throws before calling `next` refuses that subscriber, and the re-run tries the next one, so each refusal costs one more middleware call; to skip re-runs outright, return instead of throwing.

  When every subscriber is refused, the re-run is skipped and the error reaches the stream's `onError` (a derived failure goes to the server error handler). A throw from the loader itself ends the re-run.

Work with no subscriber identity (cron jobs, effects, aggregates, static derived streams, webhooks) runs outside middleware.
