import { test, expect } from '@playwright/test';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { readContext } from './run-context.js';

// Multi-instance chaos: two svelte-realtime instances connected to a shared
// Redis pubsub bus. Each browser context picks one of the two host
// ports so `connection A` and `connection B` may land on different
// instances. The bus relays publishes across instances so a
// subscriber on instance A still receives events that originated on
// instance B's RPC handler.

const _ctx = readContext();

function urlA() { return 'http://127.0.0.1:' + _ctx.portA; }
function urlB() { return 'http://127.0.0.1:' + _ctx.portB; }

async function subscriberState() {
	const client = createRedisClient({ url: _ctx.redisUrl });
	try {
		const [, count] = await client.redis.pubsub('NUMSUB', 'uws:pubsub');
		const opened = await client.redis.smembers('chaos:bus-open');
		return { count: Number(count), opened: opened.sort() };
	} finally {
		await client.quit();
	}
}

async function openOn(browser, baseURL, identity, route, role = 'user') {
	const u = new URL(baseURL);
	const ctx = await browser.newContext({ baseURL });
	await ctx.addCookies([
		{ name: 'user', value: identity, domain: u.hostname, path: '/' },
		{ name: 'role', value: role, domain: u.hostname, path: '/' }
	]);
	const page = await ctx.newPage();
	const deliveries = [];
	if (role === 'bus-open') page.on('websocket', (socket) => {
		socket.on('framereceived', ({ payload }) => {
			// Count on the wire, before the keyed channel can merge duplicates.
			deliveries.push(...(payload.toString().match(/explicit-(?:one|two)/g) || []));
		});
	});
	for (let attempt = 0; attempt < 2; attempt++) {
		await page.goto(route);
		try {
			await page.waitForFunction(() => window.__test, null, { timeout: 10_000 });
			break;
		} catch (error) {
			if (attempt === 1) throw error;
		}
	}
	await page.evaluate(() => window.__test.ready ? window.__test.ready() : null);
	return { ctx, page, deliveries };
}

test('cross-instance channel publish: A on instance-A publishes; B on instance-B receives', async ({ browser }) => {
	// No connected clients and no bus open hook: init alone must subscribe.
	await expect.poll(async () => (await subscriberState()).count).toBe(2);
	const a = await openOn(browser, urlA(), 'alice', '/channels');
	const b = await openOn(browser, urlB(), 'bob', '/channels');
	try {
		// Reset only on instance A; the reset publishes refreshed:[] to
		// the lobby topic, which fans out via Redis to instance B.
		await a.page.evaluate(() => window.__test.reset());
		await b.page.evaluate(() => window.__test.waitLobby([]));

		// A's instance-A handler publishes 'created' on the lobby topic.
		// The bus relays to instance B; B's subscriber sees it.
		await a.page.evaluate(() => window.__test.sendLobby('hello-from-A-instance'));
		// Each instance assigns ids from its own _seq counter, so just
		// match on text + by; ids may collide across instances.
		await b.page.evaluate(() =>
			window.__test.waitLobby([
				{ id: 'msg-1', text: 'hello-from-A-instance', by: 'alice' }
			])
		);
	} finally {
		await a.ctx.close();
		await b.ctx.close();
	}
});

test('also activating the bus in open keeps one subscriber and one delivery per instance', async ({ browser }) => {
	const a = await openOn(browser, urlA(), 'alice', '/channels', 'bus-open');
	const b = await openOn(browser, urlB(), 'bob', '/channels', 'bus-open');
	try {
		// Prove the optional hook really ran on each server.
		await expect.poll(subscriberState).toEqual({ count: 2, opened: ['A', 'B'] });
		await a.page.evaluate(() => window.__test.reset());
		// The second ordered publication fences the first delivery.
		await a.page.evaluate(() => window.__test.sendLobby('explicit-one'));
		await a.page.evaluate(() => window.__test.sendLobby('explicit-two'));
		await b.page.evaluate(() => window.__test.waitLobby([
			{ id: 'msg-1', text: 'explicit-one', by: 'alice' },
			{ id: 'msg-2', text: 'explicit-two', by: 'alice' }
		]));
		expect(b.deliveries).toEqual(['explicit-one', 'explicit-two']);
	} finally {
		await a.ctx.close();
		await b.ctx.close();
	}
});

test('cross-instance reverse: B on instance-B publishes; A on instance-A receives', async ({ browser }) => {
	const a = await openOn(browser, urlA(), 'alice', '/channels');
	const b = await openOn(browser, urlB(), 'bob', '/channels');
	try {
		await a.page.evaluate(() => window.__test.reset());
		await b.page.evaluate(() => window.__test.waitLobby([]));

		await b.page.evaluate(() => window.__test.sendLobby('hello-from-B-instance'));
		await a.page.evaluate(() =>
			window.__test.waitLobby([
				{ id: 'msg-1', text: 'hello-from-B-instance', by: 'bob' }
			])
		);
	} finally {
		await a.ctx.close();
		await b.ctx.close();
	}
});

test('cross-instance todo crud: B publishes via instance-B; A on instance-A receives the created event', async ({ browser }) => {
	const a = await openOn(browser, urlA(), 'alice', '/qr');
	const b = await openOn(browser, urlB(), 'bob', '/qr');
	try {
		await a.page.evaluate(() => window.__test.reset());
		// Wait until both contexts observe an empty todos list (cross-
		// instance fan-out of refreshed:[]).
		await a.page.evaluate(() => window.__test.waitTodos([]));
		await b.page.evaluate(() => window.__test.waitTodos([]));

		// B publishes externally on instance-B.
		await b.page.evaluate(() => window.__test.publish({ event: 'created', id: 'cx1', name: 'remote-from-B' }));
		await a.page.evaluate(() =>
			window.__test.waitTodos([{ id: 'cx1', name: 'remote-from-B' }])
		);
	} finally {
		await a.ctx.close();
		await b.ctx.close();
	}
});

test('same-instance baseline: A and B both on instance-A still see each other (no regression)', async ({ browser }) => {
	const a = await openOn(browser, urlA(), 'alice', '/channels');
	const b = await openOn(browser, urlA(), 'bob', '/channels');
	try {
		await a.page.evaluate(() => window.__test.reset());
		await b.page.evaluate(() => window.__test.waitLobby([]));

		await a.page.evaluate(() => window.__test.sendLobby('same-instance'));
		await b.page.evaluate(() =>
			window.__test.waitLobby([
				{ id: 'msg-1', text: 'same-instance', by: 'alice' }
			])
		);
	} finally {
		await a.ctx.close();
		await b.ctx.close();
	}
});

// Sanity check that the bus-wrap does not break local-only flows that
// publish without ever crossing instances. Confirms the wrap installs
// idempotently across messages.
test('local-only flow still works under bus-wrap (lock + ordered RPCs)', async ({ browser }) => {
	const a = await openOn(browser, urlA(), 'alice', '/lock');
	try {
		const log = await a.page.evaluate(() => window.__test.fireThreeOrdered());
		expect(Array.isArray(log)).toBe(true);
		expect(log.length).toBeGreaterThanOrEqual(3);
	} finally {
		await a.ctx.close();
	}
});
