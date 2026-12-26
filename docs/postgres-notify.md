# Postgres NOTIFY

Use `live.stream` with a PostgreSQL trigger. The trigger calls `pg_notify()` and the bridge delivers the update to subscribers. Initialize Realtime first, then await `notify.activate(platform)`. A wrong password or a missing database stops the start. A database that does not answer yet does so only with extensions through `0.6.0-next.66`; later versions wait for it, and the readiness check says `503` meanwhile.

Use a direct or session-pooled DSN. Budget one dedicated session per bridge per replica, including advisory followers. PostgreSQL does not keep notifications for a session that is away, so the pages [load their streams again](#after-a-lost-connection) once the bridge is back.

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
import { createPgClient } from 'svelte-adapter-uws-extensions/postgres';
import { createNotifyBridge } from 'svelte-adapter-uws-extensions/postgres/notify';
export const { open, close, message, unsubscribe, init: realtimeInit, shutdown } = realtime();
const pg = createPgClient({ connectionString: process.env.DATABASE_URL });
const notify = createNotifyBridge(pg, {
  channel: 'table_changes',
  parse: (payload) => JSON.parse(payload)
});
export async function init(ctx) {
  await realtimeInit(ctx);
  await notify.activate(ctx.platform);
}
```
<!-- doc-code: ambient names="live" -->
```js
// src/live/orders.js - no ctx.publish needed, the DB trigger handles it
export const createOrder = live.scoped(live.access.owner(), async (ctx, items) => {
  return db.orders.insert({ userId: ctx.user.id, items });
});

export const orders = live.stream(
  (ctx) => `orders:${ctx.user.id}`,
  async (ctx) => db.orders.forUser(ctx.user.id),
  { merge: 'crud', key: 'id', access: live.access.owner() }
);
```

## Protect the row and its audience

Upgrade both packages before relying on stream policies. With `svelte-realtime` through `0.6.0-next.93`, extensions through `0.6.0-next.66`, or a standalone bridge, the parsed row goes straight to subscribers. Keep sensitive columns out of notifications until every listener has both updates.

With both updates, the bridge applies the stream's `transform` and then [redaction](redaction.md) to the data returned by `parse`. In `all` mode each listener does this before local delivery. In `advisory` mode the leader does it before Redis relay. The receiving worker uses that same value. A failing policy drops the row and increments `notify_projection_dropped_total` when metrics are enabled.

To send a [page](pagination.md) as `refreshed`, notify only `data` with an array of rows, `hasMore` and `cursor`. The policy then runs on each row. The bridge does not tell Realtime the event, so an object with any other member counts as one row. The policy then receives it whole, and private fields of the rows in `data` can reach clients.

Load the stream declaration on every potential listener, even workers without local subscribers. A Vite build can hold back a live module until its first call, so add `import './live/orders.js'` to `src/hooks.ws.js`. Use synchronous policies. Give the stream the original fields it needs. Remove duplicate renames and hashes from the trigger or `parse` when you switch.

The `orders` example above reads the user from `ctx`. Only a worker where that user has subscribed knows the topic, so in `advisory` mode the leader would relay the raw row to a user on another worker. Give the whole namespace the policy as well.

```js
// src/lib/server/order-policy.js
const hide = ({ card_number, ...order }) => order;
// The first load passes the whole list, a notification passes one row.
export const redactOrders = (data) => Array.isArray(data) ? data.map(hide) : hide(data);
```

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
import { redactOrders } from './lib/server/order-policy.js';
export const hooks = realtime({
  topicMetadata: { families: [{ prefix: 'orders:', piiRedact: redactOrders }] }
});
```

Pass the same function as `piiRedact` on the stream. [Shared policies](delta-sync.md#shared-policies-for-high-cardinality-topics) explain the rules for a namespace. For a `transform`, supply [`transformTopic`](0.6-upgrade.md#stream-projections).

Restrict subscriptions to the intended user or tenant. A loader that filters by user cannot filter live events. The trigger must send the same per-user topic as the stream, including any tenant prefix on the wire.

```sql
CREATE OR REPLACE FUNCTION notify_order_change() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify(
    'table_changes',
    json_build_object(
      'topic', TG_TABLE_NAME || ':' || NEW.user_id,
      'event', CASE TG_OP WHEN 'INSERT' THEN 'created' ELSE 'updated' END,
      'data', row_to_json(NEW)
    )::text
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
```

**Check the payload size before installing the trigger.** At PostgreSQL's default block size, a payload of 8000 bytes or more, including the JSON envelope, makes `pg_notify` raise an error. This aborts the transaction that fired the trigger, so the application's own `INSERT` or `UPDATE` fails. See the [bridge's limitations](https://github.com/lanteanio/svelte-adapter-uws-extensions/blob/dev/docs/extensions/notify.md#limitations).

For `DELETE` triggers on a per-user table, read `OLD.user_id` and publish `'deleted'` with `row_to_json(OLD)`.

## Large rows

For a table with long text or JSON columns, send only the ID and let the page load the rows again.

```sql
CREATE OR REPLACE FUNCTION notify_order_change() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify(
    'table_changes',
    json_build_object(
      'topic', 'order-changes:' || NEW.user_id,
      'event', 'set',
      'data', json_build_object('id', NEW.id)
    )::text
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
```

```js
// src/live/orders.js
import { live } from 'svelte-realtime/server';

// Says that an order changed. The value is new after a reconnect too.
export const orderChanges = live.stream(
  (ctx) => `order-changes:${ctx.user.id}`,
  async (ctx) => ({ loadedAt: ctx.now() }),
  { merge: 'set', access: live.access.owner() }
);

export const listOrders = live.scoped(live.access.owner(), async (ctx) => {
  return db.orders.forUser(ctx.user.id);
});
```

```svelte
<script>
  import { orderChanges, listOrders } from '$live/orders';

  let orders = $state([]);

  $effect(() => {
    if (!orderChanges.current) return;
    let outdated = false;
    listOrders().then((rows) => {
      if (!outdated) orders = rows;
    });
    return () => { outdated = true; };
  });
</script>

{#each orders as order (order.id)}
  <p>{order.title}</p>
{/each}
```

Do not send an ID-only payload as `created` or `updated` to a `crud` stream. The store would merge a row without its other columns.

## Connection lifetime

Use a direct database DSN or a proxy configured for session pooling. Transaction and statement pooling cannot preserve LISTEN subscriptions or session-scoped advisory locks. If ordinary queries use a transaction-pooled route, give the bridge a separate direct/session DSN alongside the external query pool.

Each active bridge reserves one standalone database session outside `pool.max`. With N replicas and B bridges per replica, budget N x B additional sessions in both `multiListener: 'all'` and `'advisory'` modes. Advisory election limits active listeners to the lock owner, while every follower retains its own session to attempt the lock. Include these sessions, query pools, migrations and administrative connections in the server and proxy connection budgets.

In advisory mode, route each row through Redis once. With `realtime({ bus })`, await `realtimeInit(ctx)`, then `notify.activate(ctx.platform)`. With a separate bus that Realtime does not manage, first await `bus.activate(platform)`, then `notify.activate(bus.wrap(platform))`. Wrapping a platform that already routes through the same bus can send each row twice.

Activation resolves for a healthy advisory follower as well as the listener. Setup failures reject. Concurrent activation calls share startup work.

## After a lost connection

When the bridge listens again, it sends a [gap notice](delta-sync.md#external-change-source-gaps), and each open stream that gets one runs its loader. A row that changed meanwhile then appears, without code of yours. The notice carries no rows, so a plain `on(topic)` reader has to load its data itself, and effects and webhooks do not run for the missed changes.

| `multiListener` | Streams that load again |
| --- | --- |
| `'all'`, the default | Every stream open on the worker that lost its connection, whatever the bridge feeds. Through `0.6.0-next.66` of the extensions only topics that had a notification since the start of the process, so a user whose first order fell into the gap did not see it. |
| `'advisory'` | Only the topics that you list in `gapTopics`, on all workers, after each change of the listening worker too. The bridge sees only its own connections and cannot find them itself. |

If your app has many streams that the bridge never feeds, limit the notice to the ones it does. This needs extensions later than `0.6.0-next.66`:

<!-- doc-code: ambient names="pg" -->
```js
import { createNotifyBridge } from 'svelte-adapter-uws-extensions/postgres/notify';

const notify = createNotifyBridge(pg, {
  channel: 'table_changes',
  gapTopics: (topics) => topics.filter((topic) => topic.startsWith('orders:'))
});
```

Rounds of one bridge are at least ten seconds apart, and the pages spread their loads over one to two seconds. The [bridge's guide](https://github.com/lanteanio/svelte-adapter-uws-extensions/blob/dev/docs/extensions/notify.md#recovery-after-a-lost-connection) has the details.

## Shut down the bridge

An owned `createPgClient({ connectionString })` stops registered bridges, cancels retry and election timers, closes tracked standalone sessions, then closes its pool. `await pg.end()` waits for that cleanup. The existing `sveltekit:shutdown` registration performs the same cleanup unless `autoShutdown: false` was configured. `await notify.deactivate()` stops only the bridge and waits for its dedicated session to close.

An externally supplied pool stays caller-owned: the wrapper's `end()` is a no-op, including for standalone sessions. In the application's shutdown hook, await every `notify.deactivate()` and the `end()` of each manually created standalone client before calling and awaiting the external `pool.end()`. Release every checked-out pool lease as well. Closing the query pool alone does not stop standalone bridge sessions.
