# Redact personal data on the wire

`piiRedact` strips, masks, or pseudonymizes sensitive fields before a stream's data leaves the process. Every subscriber sees the same result.

These paths apply the stream's policy.

- The initial load and server-pushed reloads
- `ctx.publish`, `ctx.publishThrottled`, `ctx.publishDebounced`, `ctx.batch` and `ctx.publishBatched`
- `platform.publish`, `platform.batch`, `platform.publishBatched` and `platform.topic(name)`, from form actions, endpoints and hooks too
- The top-level `publish()`, inbound `live.webhook()` and cron ticks that target the stream
- [Postgres notifications](postgres-notify.md#protect-the-row-and-its-audience) with both packages updated. Each listener projects and redacts once in `all` mode. In `advisory` mode the leader does it before Redis relay.
- Replay. Redaction happens before the buffer stores an event, so raw personal data never rests there.

These do not apply it:

- `send`, `sendTo`, `sendCoalesced`, `request`, `publishWire`, `publishWireBatch` and `relayCoalesced` on the platform send what you pass. Leave the fields out yourself.
- A replay store whose `publish` you call yourself keeps the original row. Declare `replay: true` on the stream and call `publish()` instead.
- `bus.wrap(platform).publish(...)` in your own code relays the original row to the other servers. So does a handler's `ctx.platform` if you pass a wrapped platform to `handleRpc` yourself. Pass the bus to [`realtime({ bus })`](redis.md) and publish on the plain platform, or wrap it in [`createMessage({ platform })`](custom-messages.md#wrap-the-platform).
- Topics and events that start with `__` are reserved for the framework. `platform.publish` sends them unchanged.
- Without `realtime()`, or before its `init` ran, `platform` is the adapter's own until the first message arrives. Export `init`.

Pass the original row to each publish method. A row you projected yourself is projected again, and a `transform` that renames fields would lose them.

A bus of your own must hand over received events with `platform.deliverReceived(...)`. Another server projected them already, and `platform.publish(...)` would do it again. If the adapter has no `deliverReceivedBatch`, entries of `publishBatched` that all set `relay: false` count as received and go out unchanged. Do not set it on all entries of a batch of your own.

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

Redaction leaves your object unchanged. If the redactor throws, the server drops the publish or clears the initial data. This also applies to topics nobody on this worker has subscribed to.

Every subscriber to a covered topic sees the same redaction. This preserves native fan-out and keeps raw fields out of replay. That holds for a second stream on the same topic too: if only one of the streams declares `piiRedact`, the first load, `.load()`, `delta` answers, reloads and live events of the other one go through the same policy. A live file with `piiRedact` loads before the first call for this. Two cases are not covered: a topic function that reads `ctx`, until the redacting stream has had a subscriber on that server, and a file with the policy that fails to load. Declare `piiRedact` on both streams to be safe. To show admins a field that members cannot see, use separate streams with [access control](access-control.md) and their own policies. Use field rules for objects and the function form for scalars.

## Protect dynamic topics across workers

The publishing worker redacts before sending to the wire or relay, also when it has no subscriber of that topic. It knows a stream by the literal texts in its topic function. After `(ctx, roomId) => 'chat:' + roomId`, every name that starts with `chat:` is redacted, including `chat:acme:general`, unless it [belongs to another stream](#avoid-overlapping-names). With `'chat:' + roomId + ':log'` the name also has to end with `:log`.

The function may check, convert or branch on its arguments, and it may read `ctx`:

<!-- doc-code: ambient names="live,uuid,loadChat,loadInbox" -->
```js
export const chat = live.stream((ctx, roomId) => 'chat:' + uuid(roomId), loadChat, { piiRedact: true });
export const inbox = live.stream((ctx) => 'inbox:' + ctx.user.id, loadInbox, { piiRedact: true });
```

**Write these texts in the topic function itself.** A helper that builds the whole name, such as `(ctx, id) => TOPICS.chat(id)`, hides them. Realtime then calls the function with placeholders, and covers every name in the same way if other arguments give names of the same form.

A helper that checks its arguments or chooses between names shows no form. Realtime passes it the parts of each published name, and redacts the names it makes from them. This misses IDs that contain `:` or `/`, IDs that the helper shortens or replaces, and names with more than 512 characters or 16 parts. A helper that takes an object or something from `ctx` is not covered at all. Development builds warn about these helpers at declaration.

One new name can take about 130 calls of each such helper. Realtime keeps the answers for up to 30,000 names. Keep topic functions free of side effects; publishing inside one fails while Realtime asks it. Set a captured variable, as in `region + ':' + id`, before the first publish.

### When modules with a policy load

A `piiRedact` stream exported through a factory, destructuring, an object member, a local re-export or an imported factory also loads before the first publish. A `live.stream(..., { piiRedact })` whose result is not exported stops the build with the file named, including when it sits in an unused object or array: the server bundler can discard that call and its policy. Export the stream under a name instead. Re-exported plain helpers with no policy stay lazy.

The server loads every module with a stream policy when it starts, once all of your `init` in `src/hooks.ws` has ended. If such a module uses at its top what your own setup prepares, for example a database client, prepare that in `init` of `src/hooks.server`:

```js
// src/hooks.server.js
export async function init() {
  await connectDatabase();
}
```

That is always early enough, because a built server listens only once this `init` has ended. A file that `src/hooks.server` imports at its top is as early, also with a top-level `await`.

When setup runs in `src/hooks.ws`, put `const { list } = await import('$live/members')` inside your page's `load` or endpoint handler. The server waits for setup before it evaluates that module. The Vite plugin recognizes a single literal argument in JavaScript and TypeScript files under `src`. Setup may come before, beside or after `hooks.init(ctx)`. An import that `init` itself makes runs at once.

A static import, a direct file path or a component can still run the module before setup. If the module fails then, it stays broken until the restart. The page answers with status 500 and the server ends with an error once `init` has ended. Without the module it does not know what to redact. SvelteKit also runs the modules of your pages during `vite build`, before any `init`. Skip what needs the client there with `building` from `$app/environment`.

What the server publishes meanwhile waits and then goes out in the same order, with every policy applied: up to 10,000 publishes or 64 MB, and past that `UNAVAILABLE`. Calls and `live.webhook()` handlers wait too, for at most 30 seconds from the start. After that every call is refused with `OVERLOADED` until `init` has ended, `.load()` throws `UNAVAILABLE`, and a webhook is answered while its publish still waits. Streams and the [offline queue](offline-queue.md#retrying-a-busy-server) ask again by themselves. If a database can take that long, connect to it in `init` of `src/hooks.server`: a built server listens only once that has ended. The modules, cron jobs and held publishes wait for the end of `init`, for 5 minutes. Then the server goes on without it. A module that fails then stays broken, and the server ends with an error if `init` still ends. HTTP requests are answered already, so send the server traffic only once its readiness check passes. A module that cannot load and may redact or transform fails the start, and the error names the file. After 10 seconds the server names the modules it still waits for, and goes on without those that neither redact nor transform.

Export `init` from `src/hooks.ws` by name, also as `export { init } from './boot.js'`. The server cannot tell when an `init` ends that arrives through `export * from` or from a hooks file at another path. The modules then load inside `hooks.init(ctx)`, or `setCronPlatform(platform)` without `realtime()`: prepare what they use before you call it, and await it before you publish. If you register streams by hand, import their modules before the first publish.

In `vite dev`, SvelteKit runs `init` of `src/hooks.server` with the first request. A call from a page that was still open waits for that, for at most 5 seconds. A module that fails to load does not stop the development server: publishing throws `UNAVAILABLE` until you save the repaired file.

**Warning at declaration.** A name that starts with a variable, such as `id + ':' + kind` or `ctx.user.org + ':' + room`, could be any topic. Development builds warn, because only names a local subscriber has resolved are redacted. Earlier publishes are raw, even on one worker. Put a literal namespace in front, or declare a [shared namespace policy](delta-sync.md#shared-policies-for-high-cardinality-topics). Use [tenant scoping](multi-tenancy.md) to keep a trusted tenant separate. A client-supplied tenant argument can be spoofed.

## Avoid overlapping names

A redacting stream owns every name that has its texts. Another stream, channel or room keeps such a name in two cases:

- It declares the name as a string. `live.channel('chat:typing')` stays unredacted beside `chat:{roomId}`. Exclude `typing` from the room IDs.
- Its topic function has more text in that name, and the redacting function does not make it. `'chat:' + roomId + ':typing'` stays unredacted beside `'chat:' + roomId`. The name goes to the other stream even if a room ID ends with `:typing`, so refuse separators in the IDs when you use this.

If the function takes a value out of `ctx` or an object, Realtime cannot see which names it makes. Every name with its texts and as many parts then counts as its own: `'chat:' + room.org + ':' + room.id` also takes `chat:5:typing`. Development builds warn when that happens.

Everything else is redacted, including names you publish or give to `live.cron()` without declaring a stream or channel for them, and names that both streams could make. If two redacting streams can make the same name, the one with more text in it applies, then the one declared later. Development builds say once per stream when it redacts a name that its topic function does not make.

A redactor that throws on another stream's rows rejects or drops the message. Give streams with different data distinct namespaces.
