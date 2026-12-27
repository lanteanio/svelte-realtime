# Webhooks

Bridge external HTTP webhooks into your pub/sub topics.

```js
// src/live/integrations.js
import { live } from 'svelte-realtime/server';

export const stripeEvents = live.webhook('payments', {
  verify({ body, headers }) {
    return stripe.webhooks.constructEvent(body, headers['stripe-signature'], webhookSecret);
  },
  transform(event) {
    if (event.type === 'payment_intent.succeeded') {
      return { event: 'created', data: event.data.object };
    }
    return null; // ignore other event types
  }
});
```

Use the handler in a SvelteKit endpoint:

```js
// src/routes/api/stripe/+server.js
import { stripeEvents } from '$live/integrations';

export async function POST({ request, platform }) {
  const body = await request.text();
  const headers = Object.fromEntries(request.headers);
  const result = await stripeEvents.handle({ body, headers, platform });
  return new Response(result.body, { status: result.status });
}
```

## What `verify` returns

Return the verified event. `transform` receives it. Return `true` when `transform` does not need it.

Throw or return an `Error` to reject the request. Any falsy answer rejects it too, such as `false`, `null`, `undefined`, `0` or an empty string: the sender gets 400, `transform` does not run and nothing is published. Any other value counts as verified. If signed requests without a body are fine for you, return `true` for them instead of the empty body.

`verifyWebhookSignature` checks deliveries that [`live.webhooks.outbound`](outbound-webhooks.md) signed. It returns a boolean:

```js
import { live } from 'svelte-realtime/server';
import { verifyWebhookSignature } from 'svelte-adapter-uws/plugins/webhooks';

export const partnerOrders = live.webhook('orders', {
  verify({ body, headers }) {
    if (!verifyWebhookSignature(headers, body, { secret: process.env.WEBHOOK_SECRET })) {
      throw new Error('bad signature');
    }
    return JSON.parse(body);
  },
  transform: (order) => ({ event: 'created', data: order })
});
```

Write the check as an `if` that throws. A chain such as `headers['x-signature'] && check(...) && JSON.parse(body)` is refused as well when the header is missing or empty, but it cannot say why.

Some verifiers return nothing on success, such as `svix` since version 2.2.0. Return the event yourself after the call. This works with every version of `svix`:

```js
import { live } from 'svelte-realtime/server';
import { Webhook } from 'svix';

const wh = new Webhook(process.env.SVIX_SECRET);

export const accounts = live.webhook('accounts', {
  verify({ body, headers }) {
    wh.verify(body, headers);
    return JSON.parse(body);
  },
  transform: (event) => ({ event: 'updated', data: event.data })
});
```

The first time a `verify` returns nothing, the server reports [`webhook.verify.no-event`](errors.md#diagnostic-webhook.verify.no-event).

The flat `live.webhook(...)` above is an alias for `live.webhooks.inbound(...)`; both keep working.
