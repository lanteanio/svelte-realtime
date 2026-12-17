# Outbound webhooks

The mirror of inbound: `live.webhooks.outbound(sources, config)` fires an HTTP POST to an external endpoint whenever one of the `sources` topics publishes. Use it to forward your events to other systems - Slack, a partner's API, an internal pipeline.
<!-- doc-code: ambient names="live" -->
```js
// src/live/integrations.js
export const slackAlerts = live.webhooks.outbound(['alerts'], {
  url: 'https://hooks.slack.example/services/T000/B000/xxxx',
  secret: process.env.WEBHOOK_SECRET,         // optional HMAC-SHA256 signing
  transform: (event, data) => ({ text: `[${event}] ${data.message}` })
});
```

That's the whole wiring - no `+server.js`, no client code. It fires on every `platform.publish('alerts', ...)` (local or cluster-relayed). The body defaults to `{ event, data }`; return `null` from `transform` to skip an event.

### Cluster delivery: at-least-once, leader-gated

In a single process every publish fires the webhook once. In a cluster every replica receives the published event, so to fire it **once** wire a leader (the same one cron uses):
<!-- doc-code: ambient names="configureCron" -->
```js
import { createLeader } from 'svelte-adapter-uws-extensions/redis/leader';
configureCron({ leader: createLeader(redis).isLeader });
```

With a leader configured, only the leader replica POSTs; without one, every worker fires (correct for single-process, the same footgun cron has). Delivery is **at-least-once**, not exactly-once - strict exactly-once over HTTP is unachievable (a dropped *response* is indistinguishable from a dropped *request*, so the only safe action, retry, is also what can duplicate).

Every POST therefore carries an `idempotency-key` header (stable across retries **and** across a leadership-transition double-fire), so **make your receiver idempotent** and it is effectively-once. When you set a `secret` the default key is **keyed** with it (an outsider who can trigger the same publish still cannot precompute the key to replay or suppress a delivery); without a secret it is a plain content hash (predictable - set a secret or supply your own `idempotencyKey: (event, data) => yourId`).

### SSRF protection

Outbound delivery is a classic server-side request forgery (SSRF) surface, so the guard is **on by default and covers the whole request**, not just the configured URL:

- **Private/loopback/metadata ranges are blocked** (strict by default) at definition time for a static `url` and at fire time for a dynamic `url: (event, data) => ...`.
- **DNS rebinding is closed.** A DNS-name target is resolved, **every** resolved address is range-checked, and the connection is **pinned** to the validated address - a public-looking name that resolves to `169.254.169.254` or a private host is rejected, and it cannot rebind between the check and the connection. The `Host` header and TLS certificate validation still use the original hostname.
- **Redirects are re-checked on every hop** (up to `maxRedirects`, default 5): a `3xx` to a private host, a non-http(s) scheme, or an https->http downgrade is refused, and redirect loops are detected. (A plain `fetch` would silently follow such a redirect - this does not.)
- A blocked URL throws at definition or calls `onFailure` at fire time; it never reaches the network.

To reach an internal endpoint on purpose, set `urlMode: 'allowlist'` + `allow: [...]` for a **public** host, or - for a **private** host - `urlMode: 'off'` (the explicit range opt-out; the http(s) scheme gate still applies) paired with a `validateUrl` that allows exactly that host. `validateUrl` is an **additional** restriction (logical AND): it can only narrow the allowed set, never re-open a blocked host, and it may be `async`. Supply a custom `resolve(hostname)` to use a hardened resolver.

Validated DNS pins are cached per host for `pinCacheMs` milliseconds: the default is 30000 with the built-in resolver, or 0 with a custom `resolve`. Set `pinCacheMs: 0` to disable caching; an explicit positive value enables it for a custom resolver. Cached addresses remain validated and pinned, with DNS changes observed after the cache expires.

### Delivery

Delivery runs over `node:http`/`node:https` (no extra dependency). Each POST is retried with **jittered** exponential backoff (default 3 attempts, 100ms - 5s) on a 5xx / 429 / network error / timeout; a 4xx (other than 429) is a permanent client error and is not retried.

When `secret` is set the delivery is signed Stripe/GitHub style: the HMAC binds `<unix-seconds>.<body>`, sent as `x-webhook-signature: sha256=<hex>` with the timestamp alongside as `x-webhook-timestamp`, so a captured (body, signature) pair stops verifying once it is stale instead of replaying forever.

During a rotation (`previousSecret` set) the signature header carries two comma-separated entries, current key first, so a receiver should split on commas and accept when **any** entry matches - that convention makes it rotation-proof with either a single or a dual header.

The per-attempt `timeoutMs` covers DNS, connect, TTFB and body; user callbacks are bounded by `callbackTimeoutMs`. Exhausted retries (and blocked URLs / bad payloads / blocked redirects) call `onFailure(err, event, data, attempts)` - the error never contains the `secret`, the signature, or URL credentials (failure messages carry only the URL's origin).

Receiver verification contract (implement exactly this on your endpoint):

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

const TOLERANCE_S = 300; // 5 minutes of clock skew / replay window

function verifyWebhook(headers, rawBody, secrets) {
    const entries = String(headers['x-webhook-signature'] || '').split(',');
    const matches = (material) =>
        secrets.some((s) => {
            const expected = 'sha256=' + createHmac('sha256', s).update(material).digest('hex');
            return entries.some((e) => {
                const a = Buffer.from(e), b = Buffer.from(expected);
                return a.length === b.length && timingSafeEqual(a, b);
            });
        });
    const ts = headers['x-webhook-timestamp'];
    if (ts !== undefined) {
        // Current scheme: reject stale deliveries BEFORE checking the HMAC.
        if (!/^\d+$/.test(ts)) return false;
        if (Math.abs(Date.now() / 1000 - Number(ts)) > TOLERANCE_S) return false;
        return matches(`${ts}.${rawBody}`);
    }
    // Transition only: legacy body-only signatures (no timestamp header) from
    // a sender that has not upgraded yet. These carry no freshness guarantee -
    // drop this branch once every sender emits x-webhook-timestamp.
    return matches(rawBody);
}
```

The freshness check is what closes capture-replay: without it any observed (body, signature) pair re-verifies indefinitely. Keep `TOLERANCE_S` small (5 minutes is the sender's contract) and prefer `https` webhook URLs so the signed material is not observable on the wire in the first place.

Note also that the signature, timestamp, and `idempotency-key` headers are **not** forwarded across a redirect to a different origin - a cross-origin redirect target receives the body and `content-type` only, so a validly-signed payload can never be smuggled to a third host through an open redirect (set `maxRedirects: 0` to refuse redirects entirely).

### Options

| Option | Default | Description |
|---|---|---|
| `url` | (required) | Destination URL, or `(event, data) => string \| Promise<string>` for a per-event URL. SSRF-checked. |
| `transform` | `{ event, data }` | Build the POST body. Return `null` to skip the event. |
| `secret` | - | HMAC-SHA256 signing secret; signs `<timestamp>.<body>` (`x-webhook-signature` + `x-webhook-timestamp`) and keys the default idempotency key. |
| `previousSecret` | - | The retiring secret during a key rotation. While set, the signature header carries two comma-separated entries (current key first), so receivers holding either key keep accepting while the fleet converges; drop it once every receiver has the new key. Requires `secret`. |
| `idempotencyKey` | keyed/content hash | Override the `idempotency-key` header value. |
| `retry` | `{ attempts: 3, initialDelayMs: 100, maxDelayMs: 5000, backoffMultiplier: 2 }` | Retry policy (jittered). |
| `timeoutMs` | `10000` | Per-attempt timeout (DNS + connect + TTFB + body). |
| `callbackTimeoutMs` | `10000` | Timeout for each user callback (`transform` / `url` / `validateUrl` / `resolve` / `idempotencyKey`). |
| `maxRedirects` | `5` | Redirect hops to follow; every hop is re-gated. `0` refuses all redirects. |
| `urlMode` | `'strict'` | SSRF posture: `strict` (range-check + DNS pin), `allowlist` (+ host in `allow`), or `off` (no range check / no pin; scheme gate stays on). |
| `allow` | - | Allowlisted hostnames for `urlMode: 'allowlist'`. |
| `nat64Prefix` | - | Your network's NAT64 prefix, for example `'64:ff9b::/96'`. The URL check reads the IPv4 embedded in that prefix exactly instead of trying every length (at registration; on deliveries and redirect hops with `svelte-adapter-uws` later than 0.6.0-next.99). Only for NAT64 networks; declare the exact prefix your translator uses, because a wrong length can admit an address the check would refuse. |
| `validateUrl` | - | Additional restriction `(url) => boolean \| Promise<boolean>`, ANDed with the built-in guard on every hop. Narrows only. |
| `resolve` | `node:dns` | Custom DNS resolver `(hostname) => address \| address[] \| Promise<...>` for the pin. |
| `onFailure` | - | Called on delivery failure after retries (or on a blocked URL / payload / redirect, or an event past the limits below). |
| `maxConcurrent` | `64` | Deliveries in flight at once for this webhook. A delivery keeps its slot through its retries, backoff and timeouts, so the webhook carries at most `maxConcurrent` events per delivery time: 128 events/s to a 500 ms endpoint, about 2 events/s to one that times out on all 3 default attempts. With a leader only the leader delivers, so this is the cluster's ceiling. `Infinity` lifts the limit. |
| `maxQueued` | `10000` | Events waiting for a delivery slot. An event past both limits is not sent: `onFailure(err, event, data, 0)` receives a `LiveError` with code `OVERLOADED` (without `onFailure`, the first rejection of an episode reaches `onError('webhook', err)`). The dead-letter queue does not keep it, so an overflow burst never evicts failed deliveries; keep it from `onFailure` if it must be replayed. |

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

`configureWebhooks({ admission })` and `realtime({ webhooks: { admission } })` gate first attempts. Pass `true` for the adapter's in-process `createWebhookAdmission()`, a gate with `take(destination)` for shared admission, or `false` or `null` to disable it (the default). The adapter awaits `take(destination)` and charges one unit per pinned address on the initial hop. See `createWebhookAdmission` in `svelte-adapter-uws/plugins/webhooks` for its address and redirect rules.

Redirects cost no additional units. A definite refusal (`false`, including the integer `0` from a shared backend) sends no request. A throwing gate admits.

An initial delivery refusal calls `onFailure` with `WEBHOOK_ADMISSION_DENIED` and zero attempts. Both initial and replay refusals emit `webhook.admission.denied` and increment `svelte_realtime_webhook_admission_denied_total`. Enable a dead-letter store to keep refused events. The store retains application payloads and is opt-in. Inspect or replay these records through the authenticated admin routes below or with `getDeadLetter()` and `replayDeadLetter()`.

| Command | Does |
| --- | --- |
| `GET /__realtime/dlq` | Counts-only summary: `{ total, byTopic, oldest, newest }`. |
| `GET /__realtime/dlq/<topic>` | The retained records for a topic, including the event data. With a store that pages, which the built-in store does: one page, newest failure first, selected by `?limit=` (1 to 1000, default 100), `?maxBytes=` (1 to 67108864, default 1 MiB of event data; a larger record comes alone) and `?after=<next>`; the answer carries `next`, continue while it is a string, and a value out of range or a cursor the store refuses answers 400. A store without `page` answers its first `limit` records (default 100) and no `next`. A record that cannot be serialized (a BigInt, a cycle) is listed with `data: null` and `unserializable: true`. With the built-in store every worker has its own queue and its own cursors, so page through one worker or use a shared store. |
| `POST /__realtime/dlq/<topic>/replay` | Replay. Body `{ dryRun?: boolean, ids?: string[], limit?: number }` - a dry-run reports what would replay; a confirm re-fires each event and removes it on success. One call handles the first `limit` records in store list order (default 100, max 1000; the in-memory store lists newest first), or up to 1000 named `ids`, in which case `limit` is validated but not applied. Replayed records leave the queue. Records with `failed`, `admission-denied` or `webhook-unregistered` status stay in place, so stop when a call replays nothing. Reach records behind them by passing their `ids`, which `GET /__realtime/dlq/<topic>` lists page by page. Invalid input answers 400. |

Replay rechecks admission and re-runs the **complete** delivery path, so the SSRF gate is re-applied at fire time (re-resolving and re-pinning the host) - a dead-lettered event can never be replayed to a host that has since become internal or started rebinding. A record whose webhook was removed from your code since it failed reports `webhook-unregistered` rather than firing.

Every replay call emits a `webhook.dead-letter.replayed` operational event with its initiator (`'admin'` for the route, `replayDeadLetter({ initiator })` from code, default `'api'`) and its counts. When admission refuses a replay, the event includes the `admissionDenied` count.

## Choose a dead-letter store

`configureWebhooks({ deadLetter })` is the imperative equivalent of the `webhooks` config; `createDeadLetterStore({ max, ttlMs })` builds the synchronous default store. Its `page({ topic?, limit?, maxBytes?, after? })` returns `{ records, next }` in descending `(failedAt, id)` order, examining at most `limit` candidates (default 100, max 1000) and returning at most `maxBytes` of payload (default 1 MiB; a larger record is returned alone); continue while `next !== null`, including after an empty page. Custom stores may omit `page`.

A cluster substitutes a durable Redis/Postgres store that meets the [dead-letter store contract](dead-letter-store.md), which covers continuation, capture keys and receipts. When a capture cannot be persisted, the event is lost, the `webhook.dead-letter.persist-failed` operational event fires with the webhook id (never the payload), and `svelte_realtime_webhook_dead_letter_failures_total` counts it. Alert on that counter, because an empty queue alone does not prove nothing failed.
