# Stream pagination

For large datasets, return `{ data, hasMore, cursor }` from your stream init function to enable cursor-based pagination.

```js
// src/live/feed.js
import { live } from 'svelte-realtime/server';

export const posts = live.stream('posts', async (ctx) => {
  const limit = 20;
  const rows = await db.posts.list({ limit: limit + 1, after: ctx.cursor });
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  const cursor = data.length > 0 ? data[data.length - 1].id : null;
  return { data, hasMore, cursor };
}, { merge: 'crud', key: 'id' });
```

```svelte
<script>
  import { posts } from '$live/feed';

  async function loadNext() {
    await posts.loadMore();
  }
</script>

{#each posts.current as post (post.id)}
  <p>{post.title}</p>
{/each}

{#if posts.hasMore}
  <button onclick={loadNext}>Load more</button>
{/if}
```

The server detects the `{ data, hasMore }` shape automatically. In Svelte 5, templates, `$derived` and `$effect` can read `posts.hasMore` and `posts.cursor` directly. Plain reads outside a reaction do not start a subscription.

`ctx.cursor` contains the cursor sent by the client on subsequent `loadMore()` calls (`null` on the first request). The read-only `posts.cursor` getter exposes that opaque value. Live row updates and replay-only reconnects retain it. A page or full snapshot without a cursor clears it to `null`, as does a session reset.

When `prepend: true` is set, older pages loaded by `loadMore()` attach at the tail on `crud` streams and at the front on `latest` streams. On `latest` streams and on `crud` streams with `prepend: true`, `loadMore()` grows the active `max` window to retain every fetched page until the next full snapshot, `refreshed` event or session reset.

A reload triggered by [`invalidateOn` or `staleAfterMs`](stream-lifecycle.md) replaces all loaded pages with page 1, including its `hasMore` and `cursor`. As on first load, `transform` runs on each row and `piiRedact` receives the resulting list. The next `loadMore()` fetches page 2.

A `refreshed` event that your app publishes with plain rows carries no page position. It sets `hasMore` to `false` and `cursor` to `null`, so `loadMore()` has nothing left to load. Use `invalidateOn` to reload a paginated stream. The reload runs on the server that publishes the change, if a subscriber of the stream is connected to it.

To move clients to a page you built yourself, publish it as `refreshed`: `ctx.publish('posts', 'refreshed', { data, hasMore, cursor })`. Its rows go through `transform` and `piiRedact` like those of the first load, and on a stream with either only `data`, `hasMore` and `cursor` are sent. The next `loadMore()` continues from that cursor. A page that a [cron job](cron.md) returns is sent the same way. Pass such an object to no other event of a stream with a policy, because there it counts as a row.

If a reload, a full reconnect snapshot or [`hydrate()`](ssr-hydration.md) replaces the list while `loadMore()` is waiting, the client discards the old answer and asks again with the new cursor. It resolves with `false` if there is no next page or the stream detaches while waiting for the replacement snapshot. A failed reload still rejects the call. If the list changes again on each of three retries, the call rejects with `OVERLOADED`.
