# Redact personal data on the wire

`piiRedact` strips, masks, or pseudonymizes sensitive fields before a stream's data leaves the process. Every subscriber sees the same result.

These paths apply the stream's policy.

- The initial load and server-pushed reloads
- `ctx.publish`, `ctx.publishThrottled`, `ctx.publishDebounced`, `ctx.batch` and `ctx.publishBatched`
- The top-level `publish()`, inbound `live.webhook()` and cron ticks that target the stream
- [Postgres notifications](postgres-notify.md#protect-the-row-and-its-audience) with both packages updated. Each listener projects and redacts once in `all` mode. In `advisory` mode the leader does it before Redis relay.
- Replay. Redaction happens before the buffer stores an event, so raw personal data never rests there.

With Realtime through `0.6.0-next.93` or extensions through `0.6.0-next.66`, the bridge passes parsed rows through unchanged. Omit sensitive columns until every listener has both updates.

<!-- doc-code: ambient names="live" -->
```js
// Strip the built-in sensitive-key set (token / secret / password / auth /
// session / cookie / jwt / credential) - zero config.
export const audit = live.stream('audit', loadAudit, { merge: 'crud', piiRedact: true });

// Per-field modes. Rules match by key name at any nesting depth.
export const tickets = live.stream('tickets', loadTickets, {
  merge: 'crud',
  piiRedact: {
    fields: {
      email: 'mask',     // -> '***'
      ssn: 'omit',       // key removed
      userId: 'hash'     // -> a stable salted HMAC pseudonym
    },
    hashSalt: process.env.PII_SALT,   // required when any field uses 'hash'
    defaults: true                    // also strip the sensitive-key set (default true)
  }
});

// Full control for scalar payloads or bespoke shaping.
export const feed = live.stream('feed', loadFeed, { piiRedact: (data) => projectForWire(data) });
```

A `piiRedact` function gets each payload as a whole. For a list stream that is the whole list on the first load, on a reload and for each further page, and usually a single row in a live event. The function has to handle both.

Name every field under `fields`. A list such as `['email']`, or a rule beside `fields` such as `{ email: 'mask' }`, throws at declaration.

Declare `fields` as a plain object or one with a null prototype. Realtime rejects inherited policies at declaration and uses only the object's own rules.

You can edit that object after declaring the stream. If you might add a hash rule, supply `hashSalt` at declaration. An invalid rule fails closed when the projection runs.

| Input | Built-in projection |
| --- | --- |
| Date | Copies the date. |
| Boxed string, number or boolean | Unwraps the value. |
| HTTP or HTTPS URL object | Keeps the origin and path. Removes credentials, query and fragment. |
| Other URL object | Sends `{}`. |
| URL string | Treats it as ordinary text. |
| Class instance, map, set or error | Uses only its own enumerable fields. |

Mask or omit a URL field if the path or string contains private data.

The projection skips functions, including custom `toJSON` methods. An object with a `value` of `5` and a formatter returning `"5 EUR"` sends `{"value":5}`. Use a custom projection if you need a format such as a decimal string.

Choose a mode for each field.

| Mode | Result |
| --- | --- |
| `omit` | The key is removed. |
| `mask` | The value becomes `'***'`. |
| `hash` | The value becomes a short HMAC-SHA256 pseudonym. The same input always gives the same token, so analytics can join on it. Set a stable `hashSalt` to keep tokens the same across restarts and instances. |

## Choose what each audience sees

Redaction leaves your object unchanged. If the redactor throws, the server drops the publish or clears the initial data. This includes dynamic topics covered by a declaration-time pattern before any local subscription.

Every subscriber to a covered topic sees the same redaction. This preserves native fan-out and keeps raw fields out of replay. That holds for a second stream on the same topic too: if only one of the streams declares `piiRedact`, the first load, `.load()`, `delta` answers, reloads and live events of the other one go through the same policy. A live file with `piiRedact` loads before the first call for this. Two cases are not covered: a topic function that reads `ctx`, until the redacting stream has had a subscriber on that server, and a file with the policy that fails to load. Declare `piiRedact` on both streams to be safe. To show admins a field that members cannot see, use separate streams with [access control](access-control.md) and their own policies. Use field rules for objects and the function form for scalars.

## Protect dynamic topics across workers

The publishing worker redacts before sending to the wire or relay. It might have no local subscribers, so Realtime registers a pattern when you declare a factory. For example, `(ctx, roomId) => 'chat:' + roomId` gives `chat:{arg}`.

Start with a literal namespace and keep each variable within one `/` or `:`-delimited segment. Two cases need special care.

**Warning at declaration.** Reading `ctx` (for example `ctx.user.org + ':' + room`), starting with a variable (`id + ':' + kind`) or returning a constant yields no usable pattern. Development builds name the derived pattern. Use [tenant scoping](multi-tenancy.md) to keep a trusted tenant separate. A client-supplied tenant argument can be spoofed.

**No warning.** The pattern `chat:{roomId}` looks valid, but `acme:general` produces `chat:acme:general`, which spans two variable segments. The matcher misses it. A worker that never subscribed can relay raw data.

Without a [shared namespace policy](delta-sync.md#shared-policies-for-high-cardinality-topics), these cases get exact-topic coverage only once a local subscriber resolves the topic. Earlier publishes lack redaction even on one worker.

## Avoid overlapping names

A compiled pattern reserves its matching topic space. An explicit string topic such as `live.channel('chat:typing')` takes precedence over a `chat:{roomId}` factory, including under tenant scoping. Exclude `typing` from the factory's room IDs.

Declare singleton siblings as strings. Give other factories and ad-hoc publishes disjoint names unless they share the redactor. Projection errors cannot identify the intended stream, so redaction failures reject or drop the message.
