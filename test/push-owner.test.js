import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { live, pushHooks, getAssertionCounters, _resetPushRegistry } from '../server.js';
import { connect } from './helpers/ws-client.js';

const CATEGORY = 'realtime/push-registry.entry-tracked';

// Both ways an app can wire the close hook: the adapter's call, and a hook of
// the app that passes the socket only.
const closeHooks = {
	'pushHooks.close with its context': (ws, ctx) => pushHooks.close(ws, ctx),
	'pushHooks.close with the socket only': (ws) => pushHooks.close(ws)
};

for (const [name, closeHook] of Object.entries(closeHooks)) {
	describe('several sockets of one user, ' + name, () => {
		let server;
		let clients;
		let onClosed;

		beforeEach(async () => {
			_resetPushRegistry();
			clients = [];
			server = await createTestServer({
				handler: {
					upgrade: ({ url }) => ({ user_id: url.split('=')[1] }),
					open: pushHooks.open,
					close(ws, ctx) {
						try { closeHook(ws, ctx); } finally { onClosed(); }
					}
				}
			});
		});
		afterEach(async () => {
			onClosed = () => {};
			for (const client of clients) await client.close();
			await server.close();
			_resetPushRegistry();
		});

		/** Open a tab that answers every push with its label. */
		async function tab(label, user = 'ann') {
			const client = await connect(server.url, '/ws?user=' + user);
			client.notified = [];
			client.ws.addEventListener('message', (message) => {
				const frame = JSON.parse(String(message.data));
				if (frame.type !== 'request') return;
				client.notified.push(frame.event);
				client.ws.send(JSON.stringify({ type: 'reply', ref: frame.ref, data: label }));
			});
			clients.push(client);
			return client;
		}

		/** Close a tab and wait until the close hook of the server has run. */
		async function shut(client) {
			const closed = new Promise((resolve) => { onClosed = resolve; });
			await client.close();
			await closed;
		}

		const push = () => live.push({ userId: 'ann' }, 'ping').catch((err) => err.code);

		// A closing order of three tabs, and who answers after each close.
		const orders = [
			[[2, 1, 0], ['b', 'a', 'NOT_FOUND']],
			[[2, 0, 1], ['b', 'b', 'NOT_FOUND']],
			[[0, 1, 2], ['c', 'c', 'NOT_FOUND']],
			[[1, 2, 0], ['c', 'a', 'NOT_FOUND']]
		];
		for (const [order, answers] of orders) {
			it('the newest open one answers when they close as ' + order.map((i) => 'abc'[i]).join(', '), async () => {
				const before = getAssertionCounters().get(CATEGORY);
				const tabs = [await tab('a'), await tab('b'), await tab('c')];
				const other = await tab('other', 'ben');
				expect(await push()).toBe('c');
				const seen = [];
				for (const i of order) {
					await shut(tabs[i]);
					seen.push(await push());
				}
				expect(seen).toEqual(answers);
				expect(await live.push({ userId: 'ben' }, 'ping')).toBe('other');
				await shut(other);
				expect(getAssertionCounters().get(CATEGORY)).toBe(before);
			});
		}

		it('live.notify reaches the older one after the newer one closed', async () => {
			const first = await tab('a');
			await shut(await tab('b'));
			await live.notify({ userId: 'ann' }, 'done');
			// The answered push comes after the notification on the same socket.
			expect(await push()).toBe('a');
			expect(first.notified).toEqual(['done', 'ping']);
		});
	});
}

describe('a socket that is registered twice', () => {
	afterEach(() => _resetPushRegistry());

	it('leads its user nowhere after it closed, also under its first id', async () => {
		const platform = { request: async (ws) => ws.name };
		const ws = { name: 'one', user_id: 'ann', getUserData() { return { user_id: this.user_id }; } };
		pushHooks.open(ws, { platform });
		ws.user_id = 'ben';
		pushHooks.open(ws, { platform });
		await expect(live.push({ userId: 'ann' }, 'ping')).rejects.toMatchObject({ code: 'NOT_FOUND' });
		expect(await live.push({ userId: 'ben' }, 'ping')).toBe('one');
		pushHooks.close(ws);
		await expect(live.push({ userId: 'ben' }, 'ping')).rejects.toMatchObject({ code: 'NOT_FOUND' });
	});
});
