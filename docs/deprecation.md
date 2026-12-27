# Deprecating an endpoint

Use `live.deprecate(fn, options)` to mark a stream, channel or RPC handler for removal. Every field in `options` is optional. This helper does not support `live.upload` handlers.

<!-- doc-code: ambient names="live" -->
```js
// src/live/feed.js
export const legacyFeed = live.deprecate(
  live.stream('legacy-feed', async (ctx) => loadFeed(ctx)),
  { since: '0.6', use: 'feed', removeBy: '0.7', message: 'paginated feed replaces it' }
);
```

Only the wrapped export is deprecated. Reuse the original handler on a new path without a warning. The marker works in any order with `live.rateLimit`, `live.validated`, `live.idempotent`, `live.lock`, `live.breaker` and stream wrappers.

A cron job or an effect stays what it is. `live.deprecate(job)` and `live.public(job)` return the job itself and do not make it callable from a page, also when the job is imported from another module. Export `live(job)` when a page should be able to run it, or `live.volatile(job)` for a [one-way call](volatile-rpc.md). Only that export becomes callable.

The server adds one small `deprecation` field to the first response for that path on each connection. Fire-and-forget calls leave the signal available for the next response.

In development, the client logs one `console.warn` per path per session. It names the path, the replacement (`use`) and the planned removal version (`removeBy`) when supplied.

## Deprecated package names

A deprecated name keeps working until the next major version. This does not cover prereleases (`-next`): names can change between them.

This promise starts with stable 0.6.0. While the version starts with 0, the next major version is 1.0. See [version compatibility](compatibility.md#deprecated-names).
