# Stream gates and wrapper order

`live.gate(predicate, fn)` controls activation of a stream. The server checks
stream `access`, room `guard`, and any `live.scoped` predicates before it
checks the gates from outermost to innermost. A gate receives `(ctx, ...args)`
after the stream's own `args` schema has parsed the arguments, when declared.
The first false result returns `{ data: null, gated: true }` before the
socket joins, the loader runs, or the server reads replay data. A server-side
`.load()` returns `null` on a false result.

Wrap the declaration or its loader as shown here.

```js
import { live } from 'svelte-realtime/server';

export const betaFeed = live.gate(isEnabled, live.stream('beta-feed', loadFeed));
export const teamFeed = live.stream(
  'team-feed',
  live.scoped(canRead, live.gate(isEnabled, loadFeed))
);
```

`live.derived` also accepts a gated loader. Gates on `live.room` or
`live.multiplayer` `init` control the data stream. Put authorization for
room actions, presence, or other subsidiary streams in the room's `guard`.
An aggregate gate applies to each of its generated window streams.

| Wrapper | Stacking behavior |
| --- | --- |
| `live.gate` | Composes each gate in the chain, with outer-to-inner short-circuit evaluation before activation. |
| `live.scoped` | Composes stream authorization after the original `access`, from outermost scoped layer in. Scoped wrappers on a loader must lead the loader chain. |
| `pipe` | Preserves a wrapped stream's gates. Its transforms apply to the loader result. |
| `live.breaker` | Preserves a wrapped stream's gates and checks them before calling the breaker. Put `live.scoped` outside the breaker. |
| `live.validated`, `live.rateLimit`, `live.idempotent`, `live.lock` | Apply in the loader or RPC body. Use them inside the stream declaration and use the stream's `args` option to validate inputs to a gate. |
| `live.public`, `live.volatile`, `live.deprecate` | Mark the same handler. Repeated public and volatile markers are idempotent and the outermost deprecation supplies the warning. Existing gates retain their order. |
| Module `guard` | Runs before stream authorization. Compose guards with `guard(...parts)` to run the parts in order. |

A completed stream passed to an RPC body wrapper throws
[`REALTIME-ERR-STREAM-RPC-WRAPPER-ORDER`](errors.md#realtime-err-stream-rpc-wrapper-order).
Apply it to the loader inside the stream, as in
`live.stream(topic, live.rateLimit(config, loadFeed))`. For a channel, use
`live.scoped` for authorization, `live.gate` for activation, and the adapter's
subscribe policy for rate limits. Vite also refuses the unsupported order in
inline exports it can resolve. Pass an ordinary handler to `live.binary()`,
`live.upload()`, and room or multiplayer actions. These entry points use the
same diagnostic when they receive a completed stream. Binary and upload
endpoints also cannot serve as stream loaders. Share an ordinary function
between the two declarations when both transports need the same logic.

A gated callback registered as a plain RPC is refused with
[`REALTIME-ERR-GATE-REQUIRES-STREAM`](errors.md#realtime-err-gate-requires-stream).
Use `live.scoped` to authorize an RPC.
