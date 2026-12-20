# Topic registry

Use one topic definition for your SQL trigger and your stream. `defineTopics(map)` checks names at startup and gives tools a list of patterns in `__patterns`.

```js
// src/lib/topics.js
import { defineTopics } from 'svelte-realtime/server';

export const TOPICS = defineTopics({
  audit: (orgId) => `audit:${orgId}`,
  security: (orgId) => `security:${orgId}`,
  systemNotices: 'system:notices'
});

// Tooling reads __patterns to derive shapes
TOPICS.__patterns;
// => { audit: 'audit:{arg0}', security: 'security:{arg0}', systemNotices: 'system:notices' }
```

Import the registry in your live module. In this example, all connected clients can read the system notices.

```js
// src/live/notices.js
import { live } from 'svelte-realtime/server';
import { TOPICS } from '#lib/topics.js';

export const notices = live.public(live.stream(TOPICS.systemNotices, () => []));
```

Use a non-empty string for a fixed topic or a `(...args) => string` function for a dynamic one. The names `__patterns` and `__definedTopics` are reserved.

To infer the pattern, the helper calls each function with placeholders like `{arg0}` and `{arg1}`. If it throws or returns anything other than a string, the pattern becomes `'<dynamic>'`.

## Build-time registry check

The Vite plugin looks for `defineTopics({...})` under `src/`. It compares literal topic names in `live.stream(...)` and `live.channel(...)` with the patterns it can read. A mismatch produces one warning per `(file, topic)` pair.

```
[svelte-realtime] src/live/feed.js: live.stream topic 'mistyped-topic' is not in
your TOPICS registry. Either add it to defineTopics({...}) or call TOPICS.<name>(...)
instead of passing a string literal.
```

Vite recognizes static entries like `feed: 'feed:notices'` and arrow functions that return template literals, such as the `audit` function above. Template interpolations match `.+`, so both `'audit:org-123'` and `'audit:any-id'` match `audit`.

The parser skips references to functions and other expressions it cannot interpret. Only literal topics checked against a readable registry can trigger a warning. Without a `defineTopics` call the check stays off.
