# Dynamic topics

Use a function instead of a string as the first argument to `live.stream()` for per-user or per-entity streams.

```js
// src/live/rooms.js
import { live } from 'svelte-realtime/server';

export const roomMessages = live.stream(
  (ctx, roomId) => 'chat:' + roomId,
  async (ctx, roomId) => db.messages.forRoom(roomId),
  { merge: 'crud', key: 'id' }
);

export const sendToRoom = live(async (ctx, roomId, text) => {
  const msg = await db.messages.insert({ roomId, userId: ctx.user.id, text });
  ctx.publish('chat:' + roomId, 'created', msg);
  return msg;
});
```

```svelte
<!-- src/routes/rooms/[id]/+page.svelte -->
<script>
  import { roomMessages, sendToRoom } from '$live/rooms';
  let { data } = $props();

  const messages = $derived(roomMessages(data.roomId));
</script>

{#each messages.current as msg (msg.id)}
  <p>{msg.text}</p>
{/each}
```

SvelteKit can reuse this page when the room ID changes. `$derived` switches
to the new room's store on navigation. The same arguments return the same
cached store until all subscribers unsubscribe.

## Topic function arguments

Realtime calls the function as `(ctx, ...args)`. Its first parameter is `ctx` however it is named or destructured, and client arguments start at the second. A function written for client arguments alone, such as `(id) => 'feed:' + id`, `({ roomId }) => 'room:' + roomId`, or `(id) => 'b:' + Number(id)`, resolves an invalid topic and refuses every subscribe in development and production.

The topic function and loader receive the same arguments. Generated `$live` types take each argument from the topic function and the ones behind it from the loader, for client calls and for a literal `.load(platform, { args: [...] })`. For example, a topic can use just the room ID while the loader accepts a second `limit: number = 20` argument. An argument only the loader names is optional.

Annotate defaulted parameters explicitly because TypeScript can infer `any` from the callback context even when a default value is present. When you supply an `args` schema, callers pass its input and both callbacks receive its output.

For computed segments, return a tagged template directly from the factory, for example <code>(ctx, slug, id) =&gt; live.topic&#96;room:${slug}:${Number(id)}&#96;</code>.

The tag accepts strings, finite numbers and booleans. It preserves literal text like `NaN-killer` while rejecting failed numeric conversions before they become shared topic names. See [topic factory validation](0.6-upgrade.md#topic-factories) for the limits of ordinary strings.

## Store or factory

The first argument's shape decides the client export. A string topic or a zero- or one-parameter topic function (`() => ...`, `(ctx) => ...`, `(c) => ...`, `({ user }) => ...`) exports a plain Svelte store that you read as `messages.current` (calling it as `inbox()` gives a TypeScript type error or a JavaScript runtime `TypeError`).

A function taking client arguments after `ctx` (`(ctx, roomId) => ...` or `(...args) => ...`) exports a factory that you must call first, as in `const messages = $derived(roomMessages(data.roomId))`. Forgetting the call gives `Svelte error: store_invalid_shape` during SSR.
