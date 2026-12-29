# SSR hydration

Read a stream with `.load()` in `+page.server.js`, then hydrate the client-side stream store to avoid loading spinners.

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

Middleware and guards still run during `.load()` calls. Pass `{ user }` as the second argument if your guard or init function needs user data.

## Calling live functions on the server

When one live file imports a live function by name from another through `$live/...`, the build warns once for that import. Use a relative path between live files.

A `live()` function, an upload or a binary function runs with `ctx`, middleware and `_guard` only when a browser calls it over the WebSocket. In server code the import from `$live/...` therefore never runs it:

| Where it is called | What happens |
| --- | --- |
| `load` in `+page.js` or `+page.server.js`, a form action, `+server.js`, `hooks.server.js` | The call rejects with an error that names the function. An awaited call in `load` answers with status 500. `.send()` and `.fireAndForget()` have no answer: the log names the function. |
| A component while its page is rendered: the top of the script, an async function called there, or `{#await list()}` | The call gets no answer on the server. The page is sent in its waiting state, and the browser makes the call. The same holds for a helper module that makes the call while it is loaded. The log names the page and the function once. |
| `await list()` at the top of a component or in its markup, with Svelte's `experimental.async` | Outside a boundary the render waits for the call and never sends the page. The unfinished render keeps the request in memory until the server restarts, even if the visitor leaves. Put the call in a `<svelte:boundary>` with a `pending` snippet, which the server renders instead. |
| An event handler, `onMount`, or behind `browser` from `$app/environment` | Runs in the browser as before. |

SvelteKit runs the `load` of a `+page.js` on the server for a direct visit and in the browser after a click on a link, so the same call works in one case and is refused in the other.

For data in the first HTML, read a stream with `.load(platform, { user: locals.user })`, or move what both sides need into a function in `src/lib/server` that checks the user itself. In `load`, endpoints and hooks, catch the rejection of a call that you do not await: as with any promise, one that nobody handles ends the Node process.

Look for the line `was called while the server rendered` in the log after an upgrade. If the page only needs the data in the browser, move the call to `onMount`, and the line goes away. A function that a `.svelte` file exports counts as part of a page, so a `load` that awaits it does not finish. A build that prerenders a page which waits for a live function does not finish either; the line names the page.

Before SvelteKit 2.56, a call from a helper module cannot be told from one of a component. It gets no answer, so a `load` that awaits it through such a helper does not finish. Import from `$live/...` in the route file itself, or update SvelteKit.

Constants, helpers and `live.webhook` handlers of a live file can be imported on the server as before. A live file that uses a live function of another one, for example inside `live.rateLimit()`, imports it by its path, such as `./orders.js`; the `_guard` of that file does not run then. Server code and tests that call a handler with a `ctx` of their own import the file by its path, such as `../src/live/chat.js`. To replace a live file in a test, [mock it](testing.md#replace-a-live-file).

If an export can hold a live function that the build cannot see directly, the build stops and names the file and export. This includes the result of your own factory that calls `live`, a live function hidden in an object or destructuring, and a live function passed through a re-export. Such a value would otherwise reach server code without the refusal above. Declare the live call in a named `const` in its live file. Everything else in a live file stays available to server code: constants, helpers, and what a package returns, such as a schema, a database client or a logger. An import the build cannot find or read also stops it, because nothing can be said about its values.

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
