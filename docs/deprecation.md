# Deprecating an endpoint

Mark any live function deprecated with `live.deprecate(fn, options)`. It is additive - wrap a stream, channel, or RPC handler and the marker composes with the function's other markers:
<!-- doc-code: ambient names="live" -->
```js
// src/live/feed.js
export const legacyFeed = live.deprecate(
  live.stream('legacy-feed', async (ctx) => loadFeed(ctx)),
  { since: '0.6', use: 'feed', removeBy: '0.7', message: 'paginated feed replaces it' }
);
```

The marker composes with the handler's other markers in any wrap order (rateLimit / validated / idempotency / lock / breaker, and the stream re-wrappers), and leaves a plain handler unmarked so a replacement export built from the same function does not warn. The server attaches a one-shot `deprecation` signal to the first response each connection receives for the deprecated path; the client surfaces it as a single dev-mode `console.warn` naming the path, the replacement (`use`), and the removal target (`removeBy`).

Cost is negligible - one small field, sent once per connection per path, with the warning itself dev-only on the client - and fire-and-forget calls never consume the one-shot. Every `options` field is optional. (Not wired for `live.upload` handlers.)

## Deprecated package names

A deprecated name keeps working until the next major version. This does not cover prereleases (`-next`): names can change between them.

This promise starts with stable 0.6.0. While the version starts with 0, the next major version is 1.0. See [version compatibility](compatibility.md#deprecated-names).
