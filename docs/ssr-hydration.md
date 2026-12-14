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

`$derived` hydrates the store again when SvelteKit reruns `load`.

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
