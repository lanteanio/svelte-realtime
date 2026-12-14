# Redact personal data on the wire

`piiRedact` strips, masks, or pseudonymizes sensitive fields before a stream's data leaves the process. Every subscriber sees the same result.

It covers everything the stream sends.

- The initial load and server-pushed reloads
- `ctx.publish`, `ctx.publishThrottled`, `ctx.publishDebounced`, `ctx.batch` and `ctx.publishBatched`
- The top-level `publish()`, inbound `live.webhook()` and cron ticks that target the stream
- Replay. Redaction happens before the buffer stores an event, so raw personal data never rests there.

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

Use a plain object or a null-prototype object for `fields`. Only its own rules apply. You can update the same object after declaring the stream. Supply `hashSalt` at declaration if you may add a hash rule later. An inherited policy is rejected at declaration. An invalid rule encountered during projection fails closed.

The built-in projection copies dates and unwraps boxed strings, numbers and booleans. HTTP and HTTPS URL objects keep the origin and path. Credentials, query and fragment are removed. Other URL objects become `{}`. URL strings are ordinary strings. Mask or omit the field if its path or string value contains private data.

The projection skips functions and custom `toJSON` methods. For example, an object with a `value` of `5` and a formatter returning `"5 EUR"` sends `{"value":5}`. Classes, maps, sets and errors contribute only their own enumerable fields. Use a custom projection for formats such as decimal strings.

| Mode | Result |
| --- | --- |
| `omit` | The key is removed. |
| `mask` | The value becomes `'***'`. |
| `hash` | The value becomes a short HMAC-SHA256 pseudonym. The same input always gives the same token, so analytics can join on it. Set a stable `hashSalt` to keep tokens the same across restarts and instances. |

## Choose what each audience sees

Redaction leaves your object unchanged. If the redactor throws, the server drops the publish or clears the initial data. This includes dynamic topics covered by a declaration-time pattern before any local subscription.

Every subscriber to a covered topic sees the same redaction. This preserves native fan-out and keeps raw fields out of replay. To show admins a field that members cannot see, use separate streams with [access control](access-control.md) and their own policies. Use field rules for objects and the function form for scalars.

## Protect dynamic topics across workers

The publishing worker redacts before sending to the wire or relay. It might have no local subscribers, so Realtime registers a pattern when you declare a factory. For example, `(ctx, roomId) => 'chat:' + roomId` gives `chat:{arg}`.

Start with a literal namespace and keep each variable within one `/` or `:`-delimited segment. Two cases need special care.

- **Warning at declaration.** Reading `ctx` (for example `ctx.user.org + ':' + room`), starting with a variable (`id + ':' + kind`) or returning a constant yields no usable pattern. Development builds name the derived pattern. Use [tenant scoping](multi-tenancy.md) to keep a trusted tenant separate. A client-supplied tenant argument can be spoofed.
- **No warning.** `chat:{roomId}` looks valid even when a value like `acme:general` resolves to `chat:acme:general`. That value misses the single-segment matcher. A worker that never subscribed can relay raw data.

Without a [shared namespace policy](delta-sync.md#shared-policies-for-high-cardinality-topics), these cases get exact-topic coverage only once a local subscriber resolves the topic. Earlier publishes lack redaction even on one worker.

## Avoid overlapping names

A compiled pattern reserves its matching topic space. An explicit string topic such as `live.channel('chat:typing')` takes precedence over a `chat:{roomId}` factory, including under tenant scoping. Exclude `typing` from the factory's room IDs.

Declare singleton siblings as strings. Give other factories and ad-hoc publishes disjoint names unless they share the redactor. Projection errors cannot identify the intended stream, so redaction failures reject or drop the message.
