# Server introspection

`introspect(options?)` returns a structured, PII-free snapshot of the server's live dispatch state - counts and code structure (handler kinds, topic load, cron schedule, lifecycle), never user identifiers or presence rosters. Use it for an admin dashboard, a readiness probe, or ad-hoc debugging.

```js
import { introspect } from 'svelte-realtime/server';

const snap = introspect();
// {
//   shuttingDown: false, inFlight: 0,
//   handlers: { total: 42, byKind: { rpc: 30, stream: 8, channel: 2, upload: 1, binary: 1, lazy: 0 },
//               modifiers: { deprecated: 1, rateLimited: 4, idempotent: 2, volatile: 3 } },
//   topics: { active: 17, subscribers: 134 },
//   push: { users: 12, sessions: 12 },
//   cron: { jobs: 3, running: 0, schedulerActive: true, secondResolution: false },
//   reactive: { derived: 2, effect: 1, aggregate: 1, watchedTopics: 4 },
//   capacity: { rateLimitBuckets: 9, throttles: 0, debounces: 0, presenceRefs: 0, lazyQueue: 0 },
//   tenants: 0, metrics: true, admission: false,
//   transport: { connections: 38, protection: 'normal', maxPayloadLength: 1048576,
//                pressure: { active: false, reason: 'NONE', ... }, closedWsAborts: 0, assertions: {} }
// }
```

It is **counts-only by default** - PII-conscious. Opt into the structural detail explicitly: `introspect({ handlers: true })` adds the registered handler `paths` (code structure), and `introspect({ topics: true })` adds the top 20 topics by subscriber count (topic names can embed ids, so they are off by default). The read is pure (no mutation) and cheap (in-memory registry sizes), so it is safe to call on a scrape interval.

## Check a worker's transport

After `init({ platform })`, `transport` reports connection counts, backpressure, protection level, payload cap and invariant counters. Before initialization it is `null`. Counts and enums contain no topic names and need no opt-in. `transport.diagnostics.recent` contains opaque IDs and counts without stream identifiers or sequence evidence.

If workers disagree, compare `transport.versions` across replicas and against each startup banner before changing dependencies.

- `adapter`, `protocolRevision`, `realtime` and `extensions` show what this process resolved.
- An absent optional package is `null`. A package that is installed but cannot be resolved or read is `'unresolvable'`.
- Unreadable adapter or protocol metadata is `null`.

## The admin route (`/__realtime`)

Opt into an auth-gated HTTP endpoint with `realtime({ admin: { requires } })`. It returns an `admin(request)` handler - a Web `Request` -> `Response` router for the reserved `/__realtime/*` path that serves the snapshot at `GET /__realtime/introspect` (`?handlers=true` / `?topics=true` opt-ins).

```js
// hooks.ws.js
import { realtime } from 'svelte-realtime/server';
export const { open, close, message, unsubscribe, init, shutdown, admin } = realtime({
  admin: { requires: (request) => request.headers.get('authorization') === `Bearer ${process.env.ADMIN_TOKEN}` }
});
```

When your handler exports `admin`, the adapter auto-wires the reserved `/__realtime/*` path to it (registered before the SSR catch-all, so it never hits page routing). Relocate it with `websocket.adminPath: '/__ops'` or turn the auto-mount off with `websocket.adminPath: false`. The handler is **mount-prefix agnostic** (it routes on the final path segment), so you can also mount it yourself at any path - on another adapter, behind your own middleware, or under a different prefix:

```js
// src/routes/__realtime/[...path]/+server.js  (only needed if NOT auto-mounted)
import { admin } from '../../../hooks.ws.js';
export const GET = ({ request }) => admin(request);
```

The route is **fail-closed**: with no `admin` configured there is no handler at all, and when configured **every** request runs `requires(request)` before any data is gathered. Only a strict `=== true` admits - a non-true return, a thrown check, or a rejected promise all deny with `403`, and the snapshot is never served on a denial. Responses carry `cache-control: no-store`. The `requires` check is yours: a bearer token, a session cookie, an IP allowlist, whatever your deployment trusts.

When the adapter reports a cross-worker state mismatch, its primary log contains
only an opaque id. Resolve the bounded evidence at
`GET <adminPath>/diagnostics/<diagnosticId>`. The auth gate runs before lookup;
unknown or expired ids return `404`, non-GET methods return `405`, and the
response is never cached. A record contains per-worker sequence maxima under
process-lifetime HMAC stream ids. It never contains raw topic names, but it is
still sensitive operational evidence and belongs only on this admin plane.
