# Postgres NOTIFY

Use `live.stream` with a PostgreSQL trigger. The trigger calls `pg_notify()`, the bridge calls `platform.publish()` and subscribers receive the update. Await `notify.activate(platform)` during startup so a connection or LISTEN failure stops the server before it accepts traffic.

Use a direct or session-pooled DSN. Budget one dedicated session per bridge per replica, including advisory followers. Notifications missed during a disconnect cannot be replayed.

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
  realtimeInit(ctx);
  await notify.activate(ctx.platform);
}
```
<!-- doc-code: ambient names="live, LiveError" -->
```js
// src/live/orders.js - no ctx.publish needed, the DB trigger handles it
export const createOrder = live(async (ctx, items) => {
  if (!ctx.user?.id) throw new LiveError('UNAUTHENTICATED');
  return db.orders.insert({ userId: ctx.user.id, items });
});

export const orders = live.stream(
  (ctx) => {
    if (!ctx.user?.id) throw new LiveError('UNAUTHENTICATED');
    return `orders:${ctx.user.id}`;
  },
  async (ctx) => db.orders.forUser(ctx.user.id),
  { merge: 'crud', key: 'id' }
);
```

A loader that filters by user does not filter live events. The topic does. Both the stream and the trigger must use the same per-user topic so one customer's rows never reach another subscriber:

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

For `DELETE` triggers on a per-user table, read `OLD.user_id` and publish `'deleted'` with `row_to_json(OLD)`.

## Connection lifetime

Use a direct database DSN or a proxy configured for session pooling. Transaction and statement pooling cannot preserve LISTEN subscriptions or session-scoped advisory locks. If ordinary queries use a transaction-pooled route, give the bridge a separate direct/session DSN alongside the external query pool.

Each active bridge reserves one standalone database session outside `pool.max`. With N replicas and B bridges per replica, budget N x B additional sessions in both `multiListener: 'all'` and `'advisory'` modes. Advisory election limits active listeners to the lock owner, while every follower retains its own session to attempt the lock. Include these sessions, query pools, migrations and administrative connections in the server and proxy connection budgets.

In advisory mode with a Redis bus, first await `bus.activate(platform)`, then await `notify.activate(bus.wrap(platform))`. Activation resolves for a healthy advisory follower as well as the listener; connection and setup failures reject. Concurrent activation calls share startup work. Notifications sent before LISTEN is established or during a disconnection are not durable and cannot be replayed by the bridge. Applications needing durable recovery must keep their own durable event source or refresh their current database snapshot.

## Shut down the bridge

An owned `createPgClient({ connectionString })` stops registered bridges, cancels retry and election timers, closes tracked standalone sessions, then closes its pool. `await pg.end()` waits for that cleanup. The existing `sveltekit:shutdown` registration performs the same cleanup unless `autoShutdown: false` was configured. `await notify.deactivate()` stops only the bridge and waits for its dedicated session to close.

An externally supplied pool stays caller-owned: the wrapper's `end()` is a no-op, including for standalone sessions. In the application's shutdown hook, await every `notify.deactivate()` and the `end()` of each manually created standalone client before calling and awaiting the external `pool.end()`. Release every checked-out pool lease as well. Closing the query pool alone does not stop standalone bridge sessions.
