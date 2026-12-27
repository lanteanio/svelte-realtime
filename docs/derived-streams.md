# Derived streams

Use `live.derived` to publish a single value when any of several source topics
changes. For example, a dashboard can refresh its counts after an order, stock
change or sign-up.

```js
import { live } from 'svelte-realtime/server';

export const dashboardStats = live.derived(
  ['orders', 'inventory', 'users'],
  async () => {
    return {
      totalOrders: await db.orders.count(),
      lowStock: await db.inventory.lowStockCount(),
      activeUsers: await db.users.activeCount()
    };
  },
  { debounce: 500 }
);
```

On the client, derived streams work like regular streams:

```svelte
<script>
  import { dashboardStats } from '$live/dashboard';
</script>

<p>Orders: {dashboardStats.current?.totalOrders}</p>
```

## Recomputing a value

A derived stream can recompute as soon as any source publishes. It can show
the result of a fast query while a slower query is still running, then update
again when the slow result arrives. Several synchronous aggregate updates
from one publish trigger one recomputation after the reducers finish.

A [source gap notice](delta-sync.md#external-change-source-gaps) also triggers a recomputation so the stream can pick up changes missed during an outage.

Chained publishes can trigger nine rounds of watchers per process. Awaiting
a result keeps the count. A timer created inside a handler starts a new chain
if it runs after that handler settles. See [chained publishes](effects.md#chained-publishes).

Each derived instance normally runs one recomputation at a time. Source changes during a
computation invalidate its result and schedule one fresh computation of the latest
state. Debounced streams also discard stale results while the next timer is
waiting. Closing the last dynamic subscriber or replacing its module discards
pending results.

After 30 seconds a pending recomputation releases its slot and reports
`TIMEOUT` to `onError('derived', error, { kind, path })`. A waiting update can
then start. The original query keeps running and can still supply its result
if nothing has invalidated it. To discard late results, set an explicit
deadline, for example `live.derived(['orders'], recount, { timeoutMs: 5000 })`.
Use an integer from 100 to 2147483647 ms or `Infinity` to wait indefinitely.
This option applies to background recomputations only.

At most two unresolved calls can overlap per output. If both stall, the
latest update waits until one settles. Set a deadline on the database or
remote call itself so it can release its resources.

The function of a stream with fixed sources gets a `ctx` when a viewer loads
the stream, and none when a source changes. You can wrap it in
[`live.lock`](concurrency.md) so that it does not run next to another holder of
the same lock. Give the lock a key that does not read `ctx`:

```js
import { live } from 'svelte-realtime/server';

export const board = live.derived(
  ['scores'],
  live.lock('board', async () => db.scores.top(10))
);
```

`live.rateLimit` and `live.idempotent` around such a function apply to the
loads of viewers. A recomputation has no caller and always runs. Do not put a
function of your own around these two: it hides them, and the recomputation
fails. A recomputation also has no tenant, so with [tenants](multi-tenancy.md)
it does not wait for a viewer's load.

## A function of your own around the computation

A derived stream with fixed sources recomputes once for all subscribers, so nobody's `ctx` is there. The computation, and any function you put around it or around the declaration, then runs without arguments. If that function reads `ctx.user`, the recomputation fails and the value stays as it was.

Check access with `live.scoped()` on the outside. It runs for each subscriber and not on a recomputation:
<!-- doc-code: ambient names="live" -->
```js
export const totals = live.scoped(
  (ctx) => ctx.user?.role === 'admin',
  live.derived(['orders'], withoutPrices(countOrders))
);
```

## Dynamic derived streams

When source topics depend on runtime arguments (e.g., an org ID, a room ID), pass a source factory function instead of a static array. The factory receives the same args the client passes at subscribe time. It must synchronously return the topic array; asynchronous work belongs in the compute function. An async factory is refused when the stream is declared, and a plain function returning a promise fails that subscription.
<!-- doc-code: ambient names="live" -->
```js
export const orgStats = live.derived(
  (orgId) => [`memberships:${orgId}`, `emails:${orgId}`, `audit:${orgId}`],
  async (ctx, orgId) => {
    const [members, emails, auditCount] = await Promise.all([
      db.query('SELECT count(*) FROM memberships WHERE org_id = $1', [orgId]),
      db.query('SELECT count(*) FROM emails WHERE org_id = $1', [orgId]),
      db.query('SELECT count(*) FROM audit_log WHERE org_id = $1', [orgId])
    ]);
    return { members, emails, auditCount };
  },
  { debounce: 100 }
);
```

On the client, dynamic derived streams are called like functions:

```svelte
<script>
  import { orgStats } from '$live/dashboard';
  let { orgId } = $props();
  const stats = $derived(orgStats(orgId));
</script>

<p>Members: {stats.current?.members}</p>
```

Dynamic instances are isolated by authenticated identity, tenant, and arguments. Anonymous connections each get their own instance. Instances are created when the first subscriber connects and cleaned up when the last subscriber disconnects.

An instance runs on the worker that serves the page. It gets events from other workers [only through a bus](clustering.md#what-server-code-sees-of-other-workers).

Recomputations use the current user data of an active subscriber, and discard pending results when that subscriber leaves. The shared recomputation context has `ctx.ws === null`; scope callbacks receive the actual subscribing socket.

Use `scopeKey(ctx, ...args)` to define an explicit sharing boundary. It must be deterministic and synchronously return a string or finite number. Callers with the same scope and arguments share every update, so the key must include all permissions that affect the result.

For example, sessions of the same user with different roles can use `scopeKey: (ctx) => JSON.stringify([ctx.user.id, ctx.user.role])`. Only use an organization-wide key when every member is authorized to receive the same output. Continue to check authorization in the compute function.

Realtime checks both the scope and the tenant before each computation and
again before delivery. The scope callback sees current session data and
the platform's current clock, random number generator and hybrid logical
clock. If you replace any of those sources, the next check uses the
replacement.

If the scope changes, Realtime removes the old subscription and puts
`FORBIDDEN` in the stream's error store. Subscribe again to get the new
view. Treat output topics as opaque identifiers. Their format can change.

## Private fields and pages

Return only the fields every subscriber may see. A derived stream has no `transform` or `piiRedact`: the function decides what leaves it. If the result feeds several audiences, declare one derived stream for each.

<!-- doc-code: ambient names="live" -->
```js
export const recentOrders = live.derived(['orders'], async () => {
  const rows = await db.orders.recent(50);
  return rows.map(({ id, status, total }) => ({ id, status, total }));
}, { merge: 'crud' });
```

A function that returns `{ data, hasMore, cursor }` gives clients the rows in `data`, in the first answer and after each recomputation, with every merge strategy. Recomputations then arrive as `refreshed` events.

With `merge: 'latest'`, an array is the whole list. Each new array replaces the rows, even when it is empty. A single value still appends one entry.

## Activation

The `init` hook from [`realtime()`](manual-setup.md#step-3-create-the-websocket-hooks-file) activates derived listeners at startup. Only call `_activateDerived` yourself if you use custom hooks without `realtime()`.

```js
import { _activateDerived } from 'svelte-realtime/server';

export function init({ platform }) {
  _activateDerived(platform);
}
```

Without either form of activation, a derived stream can serve its initial SSR data but cannot receive live updates. Development builds warn when a client subscribes before activation.

Dynamic derived compute functions receive `ctx.user` from the subscribing client, so auth checks like `if (orgId !== ctx.user.organization_id) throw new LiveError("FORBIDDEN")` work the same as they do in regular stream handlers.

## Options

| Option | Default | Description |
|---|---|---|
| `merge` | `'set'` | Merge strategy for the derived topic |
| `debounce` | `0` | Wait for a quiet period before recomputing. Use a finite number from 0 to 2147483647 ms. |
| `timeoutMs` | - | Discard a background recomputation that takes longer. `100` to `2147483647`, or `Infinity` to wait without a limit. |
| `leaderOnly` | `false` | Recompute and publish only on the worker elected by `realtime({ bus, leader })`, instead of once per worker. Needs a fixed source list. See [multi-node deployments](effects.md#multi-node-deployments). |
| `scopeKey` | per user | `(ctx, ...args) => string \| number`. Callers with the same key and arguments share one output. Dynamic streams only. |
