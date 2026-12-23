# SSR hydration

Call live functions from `+page.server.js` to load data server-side, then hydrate the client-side stream store to avoid loading spinners.

```js
// src/routes/chat/+page.server.js
export async function load({ platform, locals }) {
  const { messages } = await import('$live/chat');
  const data = await messages.load(platform, { user: locals.user });
  return { messages: data };
}
```

```svelte
<!-- src/routes/chat/+page.svelte -->
<script>
  import { messages } from '$live/chat';
  let { data } = $props();

  // Pre-populate the store with SSR data - no loading spinner
  const msgs = $derived(messages.hydrate(data.messages));
</script>

{#each msgs.current as msg (msg.id)}
  <p>{msg.text}</p>
{/each}
```

The hydrated store still subscribes for live updates on first render. It keeps the SSR data visible instead of showing `undefined` during the initial fetch.

`$derived` hydrates the store again when SvelteKit reruns `load`. You can read either `msgs.current` or `$msgs` in the template. The page rows appear immediately, with pending `mutate()` changes applied on top.

The page can be older than a live update. If its data differs from the attached stream's server data, the client asks for a full snapshot on the open socket. Several calls in the same turn share one request. If the server is too busy or the loader throws, the client asks up to three more times before the stream shows the error. Matching data and channels without a loader need no extra request.

Page data has no replay or pagination cursor. Hydrating a released stream during `resumeGraceMs` makes the next subscription load in full, even with `replay: true`. For a [paginated stream](pagination.md), pass the first page's `.data` to `hydrate()`. If the rows change, `loadMore()` waits for the new first-page cursor and loads page two. A request that was waiting on the previous list is made again for the new one.

While a [`live.breaker`](circuit-breaker.md#streams-during-an-outage) around the loader is open, `.load()` returns its `fallback`. The first visit shows it. If the stream had rows on the page, they are gone for one round trip and come back when the server says that it answered with the fallback. Use a `fallback` that is the same each time: the client recognizes it by its content, and one that contains a time or a random value replaces the rows until the outage is over. Local edits stay with them, and so do the events from that round trip. If more than 1,024 of them or 4 MiB arrive, the rows would be out of date, so the fallback stays until the outage is over.

Guards still run during `.load()` calls. Pass `{ user }` as the second argument if your guard or init function needs user data.

## Dynamic streams

If the topic function takes client arguments, call the stream first to get the store, then hydrate it:

```js
// src/routes/team/[id]/+page.server.js
export async function load({ platform, locals, params }) {
  const { invitations } = await import('$live/invitation');
  const data = await invitations.load(platform, { args: [params.id], user: locals.user });
  return { invitations: data };
}
```

```svelte
<!-- src/routes/team/[id]/+page.svelte -->
<script>
  import { invitations } from '$live/invitation';
  import { page } from '$app/state';
  let { data } = $props();

  const invites = $derived(invitations(page.params.id).hydrate(data.invitations));
</script>

{#each invites.current as invite (invite.id)}
  <p>{invite.email}</p>
{/each}
```
