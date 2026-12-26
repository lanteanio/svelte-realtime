# Outbound webhooks

Use `live.webhooks.outbound(sources, config)` to forward topic events to Slack, a partner's API or an internal pipeline. Each publish on a topic in `sources` triggers an HTTP POST to the configured endpoint. It has to be exported by name in [a form that the build finds](vite.md#which-exports-count).
<!-- doc-code: ambient names="live" -->
```js
// src/live/integrations.js
export const slackAlerts = live.webhooks.outbound(['alerts'], {
  url: 'https://hooks.slack.example/services/T000/B000/xxxx',
  secret: process.env.WEBHOOK_SECRET,         // optional HMAC-SHA256 signing
  transform: (event, data) => ({ text: `[${event}] ${data.message}` })
});
```

This example forwards every application event published to `alerts`, whether local or relayed across the cluster. [Source gap notices](delta-sync.md#external-change-source-gaps) skip both `transform` and the request. You don't need a `+server.js` route or client code. Export `init` from `realtime()`, so that [events before the first browser call](effects.md#effects) are sent too. The default body is `{ event, data }`. Return `null` from `transform` to skip an event.

### Cluster delivery and retries

In a single process, each publish starts one delivery. In a cluster, every replica receives the event and every worker sends it unless you configure a leader. The leader that cron uses then sends alone. A webhook has no option of its own for this.

On a [sharded Redis bus](redis.md), a webhook alone does not make a worker follow its source. The leader can then miss events from another worker. Use a broadcast bus, or follow the webhook topics on every worker that can become leader. A flag, effect, derived stream or aggregate on the same source also makes the worker receive it, and so does a page with a stream on that topic while it is open.
<!-- doc-code: ambient names="realtime, bus, redis" -->
```js
import { createLeader } from 'svelte-adapter-uws-extensions/redis/leader';
export const { open, close, message, unsubscribe, init, shutdown } = realtime({ bus, leader: createLeader(redis).isLeader });
```

**A webhook can be lost.** With a leader, no webhook is sent while no server leads, and none is sent later:

- After the leading server crashes, for 20 to 40 seconds with the defaults of `createLeader`. That is what is left of its lease (`leaseMs`, 30 seconds) and the wait until another server asks for it (`renewMs`, 10 seconds).
- After it stops cleanly, for up to `renewMs`. The lease has to be [released when the server stops](redis.md#when-a-server-stops), which versions of the extensions up to `0.6.0-next.66` do not do by themselves.
- While Redis is away. After an outage longer than `leaseMs`, for up to another `leaseMs`.

There is no retry, no `onFailure` and no dead letter for these events. The server that takes over logs [`webhook.leader.taken-over`](errors.md#diagnostic-webhook.leader.taken-over) with its first event. A shorter lease such as `createLeader(redis, { leaseMs: 9000, renewMs: 3000 })` makes the gap 6 to 12 seconds. A crash also loses the deliveries that the server had not finished, with a leader or without. For an event that must arrive, enqueue a [durable task](https://github.com/lanteanio/svelte-adapter-uws-extensions/blob/dev/docs/extensions/tasks.md) in the handler that publishes it.

**A webhook can arrive twice.** If the sender loses the response, it cannot tell whether the receiver got the request, and it sends the event again. A leadership change can also cause two replicas to send the same event.

**Deduplicate at the receiver** using the `idempotency-key` header. The key stays the same across retries and leadership changes. The signature does not cover this header, so it says nothing about a [replayed request](#verify-signatures).

- With a `secret`, the sender uses a keyed hash. Someone who can trigger the same publish still cannot predict the key to suppress a delivery.
- Without a secret, the default is a predictable content hash. Set a secret or supply your own `idempotencyKey: (event, data) => yourId`.

### SSRF protection

By default, the server checks the destination for server-side request forgery (SSRF) before connecting and on each redirect. Strict mode blocks private, loopback and metadata addresses.

A blocked static `url` throws at declaration. A blocked dynamic `url: (event, data) => ...` calls `onFailure` at delivery time. No request goes to the blocked address.

**DNS rebinding.** The sender checks every resolved address. A single private address or a result such as `169.254.169.254` blocks the request. Pinning the connection to a validated address prevents a DNS change between the check and the connection. The `Host` header and TLS certificate check still use the original hostname.

**Redirects.** A plain `fetch` can follow a redirect automatically. The webhook sender checks each `3xx` hop, up to `maxRedirects` (default 5). It refuses private destinations, schemes outside HTTP and HTTPS, HTTPS to HTTP downgrades and redirect loops.

To restrict delivery to particular public hosts, set `urlMode: 'allowlist'` and `allow: [...]`. If you need a private endpoint, pair `urlMode: 'off'` with a `validateUrl` that accepts only that host. This disables range checks and pinning. The HTTP and HTTPS scheme restriction still applies.

`validateUrl` can be `async`. It only narrows the allowed set and cannot override a built-in refusal.

Use `resolve(hostname)` to supply a hardened DNS resolver. Validated addresses stay pinned per host until the cache expires. Only then can DNS changes take effect.

| Resolver | Default `pinCacheMs` |
| --- | --- |
| Built-in | `30000` |
| Custom `resolve` | `0` |

Set `pinCacheMs: 0` to disable caching. A positive duration in milliseconds enables caching even with a custom resolver.

On NAT64 networks, set `nat64Prefix` to the exact prefix your translator uses, for example `'64:ff9b::/96'`. This lets the guard extract the embedded IPv4 address without trying every prefix length. A wrong length can admit an otherwise blocked address.

The prefix applies at registration. Delivery and redirect checks also use it with `svelte-adapter-uws` versions later than 0.6.0-next.99.

### Delivery

Delivery uses `node:http` and `node:https` without extra dependencies. The sender retries 5xx responses, 429, network errors and timeouts with jittered exponential backoff. The default is three attempts with delays from 100 ms to 5 s. Other 4xx responses end delivery immediately.

`timeoutMs` covers DNS, connection, time to first byte and body for each attempt. `callbackTimeoutMs` limits each user callback. Both accept 1 to 2147483647.

After retries run out, or if a URL, payload or redirect is refused, the sender calls `onFailure(err, event, data, attempts)`. Failure messages include only the URL's origin. The error omits credentials, the signature and the `secret`.

### Verify signatures

With a `secret`, the sender signs `<unix-seconds>.<body>` with HMAC-SHA256. Read the signature from `x-webhook-signature: sha256=<hex>` and the timestamp from `x-webhook-timestamp`.

During rotation, set `previousSecret` alongside `secret`. The `x-webhook-signature` header then contains two comma-separated entries, current key first. Remove `previousSecret` once every receiver has the new key.

The adapter ships the receiving side as `verifyWebhookSignature`. Pass it the headers and the raw request body, before any JSON parsing.

```js
// src/routes/webhooks/orders/+server.js
import { verifyWebhookSignature } from 'svelte-adapter-uws/plugins/webhooks';

export async function POST({ request }) {
  const headers = Object.fromEntries(request.headers);
  const rawBody = await request.arrayBuffer();

  if (!verifyWebhookSignature(headers, rawBody, { secret: process.env.WEBHOOK_SECRET })) {
    return new Response('bad signature', { status: 401 });
  }
  const event = JSON.parse(new TextDecoder().decode(rawBody));
  await handleEvent(event);
  return new Response(null, { status: 204 });
}
```

`svelte-adapter-ws` and `svelte-adapter-bunserve` export the same function from their own `plugins/webhooks`. During a rotation, pass `secrets: [next, previous]` in place of `secret`. The timestamp may be up to 300 seconds off your clock. Change that with `toleranceSeconds`, but keep it small.

A receiver in another language has to check all of this:

1. `x-webhook-timestamp` is present and holds digits only. Refuse the request otherwise.
2. It is at most 300 seconds away from your clock, in either direction.
3. HMAC-SHA256 over the timestamp, a dot and the raw body bytes equals one of the comma-separated entries of `x-webhook-signature`. Compare in constant time.

Never accept a signature over the body alone. Someone who has seen one delivery could move its timestamp from the header into the body and send it again at any later time.

Within the 300 seconds a captured delivery still verifies. To handle each event once, remember an event ID from inside the signed body. If there is none, remember a hash of what was signed:

```js
import { createHash } from 'node:crypto';

/** The same for every copy of a delivery. Call it after the signature was verified. */
export function deliveryId(headers, rawBody) {
  return createHash('sha256').update(headers['x-webhook-timestamp'] + '.').update(Buffer.from(rawBody)).digest('hex');
}
```

This hash stays the same across retries but differs when another replica sends the event again after a leadership change. Do not remember the `x-webhook-signature` header: it still verifies with another entry added to it, so a copy would pass as new. The `idempotency-key` header is not signed and does not stop replays either. Prefer `https` webhook URLs to protect signed data in transit.

A redirect to another origin forwards only the body and `content-type`. The sender strips the signature, timestamp and `idempotency-key` headers so the next host cannot reuse a signed request. Set `maxRedirects: 0` to refuse all redirects.

### Options

| Option | Default | Description |
|---|---|---|
| `url` | (required) | Destination URL, or `(event, data) => string \| Promise<string>` for a per-event URL. SSRF-checked. |
| `transform` | `{ event, data }` | Build the POST body. Return `null` to skip the event. |
| `secret` | - | Signs `<timestamp>.<body>` with HMAC-SHA256 and keys the default idempotency hash. |
| `previousSecret` | - | Adds a second signature during rotation. Requires `secret`. Remove once all receivers use the new key. |
| `idempotencyKey` | keyed/content hash | Override the `idempotency-key` header value. |
| `retry` | `{ attempts: 3, initialDelayMs: 100, maxDelayMs: 5000, backoffMultiplier: 2 }` | Retry policy (jittered). |
| `timeoutMs` | `10000` | Per-attempt timeout (DNS + connect + TTFB + body). |
| `callbackTimeoutMs` | `10000` | Timeout for each user callback (`transform` / `url` / `validateUrl` / `resolve` / `idempotencyKey`). |
| `maxRedirects` | `5` | Checks each redirect before following it. Set to `0` to refuse all redirects. |
| `urlMode` | `'strict'` | `strict` checks ranges and pins DNS. `allowlist` also requires a host in `allow`. `off` skips range checks and pins but still restricts schemes. |
| `allow` | - | Allowlisted hostnames for `urlMode: 'allowlist'`. |
| `nat64Prefix` | - | Exact NAT64 translator prefix for embedded IPv4 checks, such as `'64:ff9b::/96'`. Only set this on NAT64 networks. A value that cannot be read throws when the webhook is declared (with `svelte-adapter-uws` later than 0.6.0-next.99). |
| `validateUrl` | - | Additional restriction `(url) => boolean \| Promise<boolean>`, ANDed with the built-in guard on every hop. Narrows only. |
| `resolve` | `node:dns` | Custom DNS resolver `(hostname) => address \| address[] \| Promise<...>` for the pin. |
| `onFailure` | - | Called on delivery failure after retries (or on a blocked URL / payload / redirect, or an event past the limits below). |
| `maxConcurrent` | `64` | Simultaneous deliveries for this webhook. Use `Infinity` to remove the cap. |
| `maxQueued` | `10000` | Events that can wait for a delivery slot. |

### When the receiver slows down

A delivery holds its slot through retries, backoff and timeouts. With a leader, only one replica sends, so `maxConcurrent` limits the whole cluster for that webhook.

For example, 64 slots allow at most 128 events per second if each delivery takes 500 ms. If all three default attempts time out, that falls to about two events per second.

Once both limits are full, the sender drops new events without attempting delivery. Each drop calls `onFailure(err, event, data, 0)` with a `LiveError` whose code is `OVERLOADED`. Without that callback, the first rejection in each overload episode reaches `onError('webhook', err)`.

The dead-letter queue excludes overflow events so a burst cannot evict failed deliveries. Save overflow events in `onFailure` if you need to replay them.

## Dead-letter queue

Enable the **dead-letter queue** to retain events for inspection and replay when delivery is blocked or exhausts its retries. By default the server reports an undeliverable event via `onFailure` and drops it.
<!-- doc-code: ambient names="realtime" -->
```js
// hooks.ws.js
export const { open, close, message, unsubscribe, init, shutdown, admin } = realtime({
  webhooks: { deadLetter: true }, // default bounded in-memory store; pass a store instance for a cluster
  admin: { requires: (request) => request.headers.get('authorization') === `Bearer ${process.env.ADMIN_TOKEN}` }
});
```

## Delivery admission

Configure admission for first attempts with `configureWebhooks({ admission })` or `realtime({ webhooks: { admission } })`.

| `admission` | Behavior |
| --- | --- |
| `false` or `null` | Disabled by default. |
| `true` | Uses the adapter's in-process `createWebhookAdmission()`. |
| Object with `take(destination)` | Uses your shared admission policy. |

The adapter awaits `take(destination)` and charges one unit per pinned address on the initial hop. Redirects cost no additional units. See `createWebhookAdmission` in `svelte-adapter-uws/plugins/webhooks` for the address and redirect rules.

A refusal (`false` or integer `0` from a shared backend) prevents the request. If the gate throws, delivery proceeds.

An initial refusal calls `onFailure` with `WEBHOOK_ADMISSION_DENIED` and zero attempts. Refusals during initial delivery or replay emit `webhook.admission.denied` and increment `svelte_realtime_webhook_admission_denied_total`.

### Inspect retained events

Enable a dead-letter store to keep refused events. The store is opt-in because it retains application payloads. Use `getDeadLetter()` and `replayDeadLetter()` from code or the authenticated admin routes.

| Command | Result |
| --- | --- |
| `GET /__realtime/dlq` | Summary without event data, including `{ total, byTopic, oldest, newest }`. |
| `GET /__realtime/dlq/<topic>` | Records for one topic, including event data. |
| `POST /__realtime/dlq/<topic>/replay` | Preview or retry deliveries for that topic. |

The built-in store returns one page at a time, newest failure first. Each worker has its own queue and cursors. Send every page request to the same worker or use a shared store.

| Query parameter | Default | How to use it |
| --- | --- | --- |
| `?limit=` | 100 | Examine 1 to 1000 candidates per page. |
| `?maxBytes=` | 1 MiB | Allow 1 to 67108864 bytes of event data. A record larger than the limit comes alone. |
| `?after=<next>` | First page | Pass the previous response's `next` while it is a string, even after an empty page. |

A value outside the allowed range or a cursor the store refuses returns HTTP 400. A custom store without `page` returns the first `limit` records (default 100) and omits `next`.

If a record contains a BigInt or a cycle that prevents serialization, the response lists it with `data: null` and `unserializable: true`.

### Replay a topic

Send a JSON body shaped like `{ dryRun?: boolean, ids?: string[], limit?: number }`. Without a body the call sends the first 100 events. HTTP 400, with nothing sent, is the answer to a wrong value such as `"dryRun": "true"`, to any other name, to a body that is no JSON object, and to one of the three names in the address, also when it is spelled `dry-run` or `id`. `null` counts as not set.

- Set `dryRun: true` to preview which records would replay without sending them.
- By default a call takes the first `limit` records in store list order, newest first in memory. The default is 100 and the maximum is 1000.
- To target specific records, supply up to 1000 non-empty strings in `ids`. An empty list sends nothing. With named IDs, the server validates `limit` but doesn't use it to truncate the list.

A live replay repeats admission and the full delivery path, including the configured SSRF checks. With strict mode, the sender checks and pins the destination again under the DNS cache policy. If the webhook has been removed, the result is `webhook-unregistered` and nothing is sent.

Successful deliveries leave the queue. Records with status `failed`, `admission-denied` or `webhook-unregistered` stay in place. Stop iterating when a call replays nothing. To reach later records, page through `GET /__realtime/dlq/<topic>` and pass their `ids`.

`replayDeadLetter({ topic, ids, dryRun, limit, initiator })` does the same from code and refuses the same mistakes with `INVALID_REQUEST`. Without `topic` it takes events of all topics.

Every replay call emits a `webhook.dead-letter.replayed` operational event with its initiator (`'admin'` for the route, `replayDeadLetter({ initiator })` from code, default `'api'`) and its counts. When admission refuses a replay, the event includes the `admissionDenied` count.

## Choose a dead-letter store

Use `configureWebhooks({ deadLetter })` to set the same option as the `webhooks` configuration. `createDeadLetterStore({ max, ttlMs })` builds the default synchronous store.

Its `page({ topic?, limit?, maxBytes?, after? })` method returns `{ records, next }` in descending `(failedAt, id)` order. Continue while `next !== null`, even if the page is empty.

Each page examines up to `limit` candidates (default 100, maximum 1000) and returns up to `maxBytes` of payload (default 1 MiB). A larger record comes alone. Custom stores may omit `page`.

For a cluster, supply a durable Redis or Postgres store that meets the [dead-letter store contract](dead-letter-store.md) for continuation, capture keys and receipts.

**Alert on `svelte_realtime_webhook_dead_letter_failures_total`.** If the store cannot save an event, the event is lost even if the queue looks empty. Realtime increments that counter and emits `webhook.dead-letter.persist-failed` with the webhook ID and no payload.
