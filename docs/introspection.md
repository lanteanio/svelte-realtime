# Server introspection

Call `introspect(options?)` to see the mix of registered handler types, how
busy topics are, what cron has scheduled and where the server is in its
lifecycle. The snapshot works for admin dashboards, readiness probes
and debugging. By default it omits personal identifiers and presence
rosters. It shows the [worker](clustering.md#what-each-worker-keeps-for-itself) that answers, not the whole server.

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

The default snapshot reads counts from in-memory registries without
changing server state. You can collect it on each scrape. Ask for extra
detail only where you need it.

- `introspect({ handlers: true })` adds the registered handler `paths`.
- `introspect({ topics: true })` lists the 20 topics with the most
  subscribers. Topic names can contain IDs, so keep this option off
  when you need counts alone.

## Check a worker's transport

After `init({ platform })`, `transport` reports connection counts, backpressure, protection level, payload cap and invariant counters. Before initialization it is `null`. Counts and enums contain no topic names and need no opt-in. `transport.diagnostics.recent` contains opaque IDs and counts without stream identifiers or sequence evidence.

If workers disagree, compare `transport.versions` across replicas and against each startup banner before changing dependencies.

- `adapter`, `protocolRevision`, `realtime` and `extensions` show what this process resolved.
- An absent optional package is `null`. A package that is installed but cannot be resolved or read is `'unresolvable'`.
- Unreadable adapter or protocol metadata is `null`.

## The admin route (`/__realtime`)

To serve the snapshot over HTTP, configure `realtime({ admin: { requires } })`
and export the returned `admin(request)` handler. It takes a Web `Request`
and returns a `Response` for the reserved `/__realtime/*` routes.

Request `GET /__realtime/introspect` for the default snapshot. Add
`?handlers=true` or `?topics=true` for the same details as in a local call.

```js
// hooks.ws.js
import { realtime } from 'svelte-realtime/server';
export const { open, close, message, unsubscribe, init, shutdown, admin } = realtime({
  admin: { requires: (request) => request.headers.get('authorization') === `Bearer ${process.env.ADMIN_TOKEN}` }
});
```

The adapter mounts the exported `admin` handler at `/__realtime/*` before
the SSR catch-all, so admin requests skip page routing. Set
`websocket.adminPath: '/__ops'` to move it or `websocket.adminPath: false`
to disable automatic mounting.

The handler routes the snapshot by its final path segment. You can mount
it yourself under a different prefix, behind middleware or on another
adapter.

```js
// src/routes/__realtime/[...path]/+server.js  (only needed if NOT auto-mounted)
import { admin } from '../../../hooks.ws.js';
export const GET = ({ request }) => admin(request);
```

Without an `admin` configuration, Realtime creates no handler. With it,
every request must pass `requires(request)` before Realtime gathers any
data. Use a bearer token, session cookie, IP allowlist or another check
your deployment trusts.

The `requires` check must return exactly `true` (`=== true`). Any other
result, thrown error or rejected promise returns `403` without a snapshot.
Responses include `cache-control: no-store`.

When the adapter reports a cross-worker state mismatch, its primary log contains
only an opaque id. Resolve the bounded evidence at
`GET <adminPath>/diagnostics/<diagnosticId>`. The auth gate runs before lookup;
unknown or expired ids return `404`, non-GET methods return `405`, and the
response is never cached. A record contains per-worker sequence maxima under
process-lifetime HMAC stream ids. It never contains raw topic names, but it is
still sensitive operational evidence and belongs only on this admin plane.
