# Request correlation

Every live function gets a `ctx.requestId` for tracing the operation. A WebSocket handler also gets `ctx.connectionId`, which stays the same for the life of the socket. Concurrent RPCs each have a request ID, but clients can reuse IDs on the same connection or across connections.

Use these labels for logs and joins. They cannot establish identity or permissions and make poor idempotency keys. Generate a separate ID on the server when you need uniqueness.

**Incoming requests**

The WebSocket client generates an ID for each RPC envelope. Realtime refuses an empty ID or one [longer than 128 characters](production-limits.md#rpc-id-length-max-128-characters) with `INVALID_REQUEST`. An accepted ID with characters outside printable ASCII still names the reply, but handlers see a fresh one. A fire-and-forget call arrives without an ID, so the server gives it one: a UUID that stays the same for the process or worker thread, followed by a hyphen and a counter. Both `ctx.requestId` and the operation's `ctx.platform.requestId` expose the result.

HTTP handlers use the `X-Request-ID` header or generate an ID if the header is absent.

Each WebSocket call gets its own `requestId` and `connectionId` on `ctx.platform`. Everything else on it is inherited from the adapter's platform, and assigning either ID changes only that call's view, even if the adapter's platform is frozen.

**Following a request**

- Pass both IDs downstream. A tuple such as `JSON.stringify([ctx.connectionId, ctx.requestId])` keeps connections separate.
- The Postgres tasks and jobs APIs in `svelte-adapter-uws-extensions` save `request_id` on each row. Pass it explicitly or supply `ctx.platform` so the helpers can read it.
- When an RPC fails, the error payload includes the operation ID as `requestId`. This also applies to errors in batch responses.

```js
import { live } from 'svelte-realtime/server';
import { createTaskRunner } from 'svelte-adapter-uws-extensions/postgres/tasks';
import { createJobQueue } from 'svelte-adapter-uws-extensions/postgres/jobs';

const tasks = createTaskRunner(pgClient);
const jobs = createJobQueue(pgClient);
tasks.register('processOrder', ({ input }) => processOrder(input));

export const submitOrder = live(async (ctx, input) => {
  const correlationKey = JSON.stringify([ctx.connectionId, ctx.requestId]);
  const order = await tasks.run('processOrder', {
    input,
    requestId: correlationKey
  });

  // Explicit requestId overrides the platform fallback for downstream joins
  await jobs.enqueue('shipment-notice', { orderId: order.id }, {
    platform: ctx.platform, requestId: correlationKey
  });

  return order;
});
```

To find the related tasks and jobs, save the tuple in both tables and bind it as `$1`. Reusing an ID on one connection can still match multiple operations. For an audit trail, use a unique operation key generated on the server.

```sql
-- Trace one user request across the websocket -> task -> job pipeline
SELECT
  t.svti_tasks_id, t.name AS task_name, t.status, t.created_at AS task_created,
  j.svti_jobs_id,  j.queue,             j.attempts,
  t.request_id
FROM svti_tasks t
LEFT JOIN svti_jobs j ON j.request_id = t.request_id
WHERE t.request_id = $1
ORDER BY task_created;
```

Realtime passes valid envelope IDs through unchanged. The length and ASCII checks exclude oversized labels and control characters. Even a valid ID can come from any caller and need not be unique. Treat HTTP `X-Request-ID` headers as caller input too.

If you also instrument with [Prometheus metrics](metrics.md), include `requestId` in your log fields rather than as a metric label - it's high-cardinality and would blow up your label space.

## Distributed tracing

When the adapter has an optional
[tracing provider](https://github.com/lanteanio/svelte-adapter-uws#distributed-tracing-with-platformtrace),
every live handler also receives `ctx.traceContext` and `ctx.trace`.
Realtime creates one child span per operation, including concurrent calls on
the same WebSocket:

| Operation | Span |
|---|---|
| RPC and stream subscribe | `realtime.rpc` |
| [Binary RPC](binary-rpc.md) | `realtime.rpc.binary` |
| Direct server call, such as `.load()` during SSR | `realtime.direct` |
| Alarm set with `ctx.setAlarm()` | `realtime.alarm` |

The operation-scoped `ctx.platform` exposes that same context:
<!-- doc-code: ambient names="live" -->
```js
export const submitOrder = live(async (ctx, input) => {
  return ctx.trace.run(
    "orders.persist",
    {
      kind: "internal",
      parent: ctx.traceContext,
      attributes: { "order.operation": "create" },
    },
    () => db.orders.create(input),
  );
});
```

The trace carrier is W3C `traceparent` plus optional `tracestate`. The
adapter validates ingress before realtime sees it. Redis/Postgres bus wrappers
carry it in internal transport fields, Postgres jobs/tasks persist it beside
the request id for retries and workers, and explicit enqueue/run context takes
precedence over the current Platform context. Application event payloads do not
receive trace fields.

Inbound webhook handlers extract the carrier before verification, transform,
and publish. Outbound deliveries inject the active child context as HTTP
headers; a failed delivery retains that context in its dead-letter record so a
later replay can continue the chain. An alarm keeps the trace that was active
at `ctx.setAlarm()`, also in its durable row, and its span is a child of that
trace. An alarm set outside a trace starts a new one.
`realtime.alarm.recovered` is true on the span when recovery ran the alarm
after a restart. A worker without tracing still hands a stored trace to
`onAlarm` in `ctx.traceContext`. Otherwise, with no configured adapter provider,
`ctx.traceContext` is `null`, `ctx.trace.enabled` is `false`, and realtime
takes the existing no-span path. Older custom Platforms without the trace
surface project both trace fields as `null`.
