# Request correlation

Every live function receives `ctx.requestId` - a correlation label for the originating operation. WebSocket labels are client-chosen, can collide across connections, and can be reused on one connection; they are not authentication, authorization, or idempotency keys.

Pair them with `ctx.connectionId` in logs and joins, and mint a separate server-generated identifier when uniqueness is required.

WebSocket handlers also receive `ctx.connectionId`, which stays fixed for the life of the socket while concurrent RPCs each get their own request id. The id flows in three directions automatically:

- **From clients**: WebSocket clients tag every RPC envelope with a generated id. The realtime layer validates it as 1-128 printable ASCII characters, uses a fresh safe id if it is unusable, and exposes it on both `ctx.requestId` and the operation-scoped `ctx.platform.requestId`. HTTP request handlers honor `X-Request-ID` headers (and generate one if absent).
- **Through your handlers**: pass both connection and request ids downstream; an unambiguous tuple such as `JSON.stringify([ctx.connectionId, ctx.requestId])` keeps different connections separate.
- **Into background work**: the `svelte-adapter-uws-extensions` postgres tasks/jobs APIs persist `request_id` on every row. Pass it explicitly or pipe `ctx.platform` and the helpers extract it for you.
- **Back to clients on failure**: RPC error payloads echo the operation id as `requestId`, including errors inside batch responses.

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

With the connection-qualified tuple persisted in both tables, this query correlates rows for debugging. It can still match multiple operations if a client reused an id; use a server-generated operation key for audit-grade uniqueness. Bind the same tuple as `$1`:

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

Valid envelope ids pass opaquely after the printable-ASCII and 128-character bound. The bound prevents oversized or control-character labels; it does not establish who chose the label or make it unique. HTTP `X-Request-ID` headers are also caller input and need the same trust treatment.

If you also instrument with [Prometheus metrics](metrics.md), include `requestId` in your log fields rather than as a metric label - it's high-cardinality and would blow up your label space.

## Distributed tracing

When the adapter has an optional
[tracing provider](https://github.com/lanteanio/svelte-adapter-uws#distributed-tracing-with-platformtrace),
every live handler also receives `ctx.traceContext` and `ctx.trace`.
Realtime creates one `realtime.rpc` child span per RPC, including concurrent
calls on the same WebSocket, and the operation-scoped `ctx.platform` exposes
that same context:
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
later replay can continue the chain. With no configured adapter provider,
`ctx.traceContext` is `null`, `ctx.trace.enabled` is `false`, and realtime
takes the existing no-span path. Older custom Platforms without the trace
surface project both trace fields as `null`.
