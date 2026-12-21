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

`ctx.cursor` contains the cursor value sent by the client on subsequent `loadMore()` calls (`null` on the first request). The read-only `posts.cursor` getter exposes that retained opaque value without reconstructing it from rows; live events leave it unchanged. A page or full snapshot without a cursor clears it to `null`, as does session reset; replay-only reconnects retain it.

When `prepend: true` is set, older pages loaded by `loadMore()` attach at the tail on `crud` streams and at the front on `latest` streams. On `latest` streams and on `crud` streams with `prepend: true`, `loadMore()` grows the active `max` window to retain every fetched page until the next full snapshot, `refreshed` event or session reset.
