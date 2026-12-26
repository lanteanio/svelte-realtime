// The session ends while the page is offline, and the server lets the page in
// as a guest: edits of a queue with a persistKey wait for the sign-in.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { live, LiveError, realtime, __register, _prepareHmr, _resetLifecycle } from '../src/server.js';

const poll = (read, timeout = 5000) => expect.poll(read, { timeout, interval: 5 });
let server, account, saved, asked, dropAfter, socket, pages;

function register(name, allow = (user) => !!user?.id, code = 'UNAUTHENTICATED') {
	__register('edits/' + name, live.public(live((ctx, value) => {
		asked.push(value);
		if (!allow(ctx.user)) throw new LiveError(code, 'Sign in');
		saved.push(ctx.user?.id + ':' + value);
		if (saved.length === dropAfter) socket.end(1012, 'restart');
		return 'saved ' + value;
	})));
}

beforeEach(async () => {
	_resetLifecycle();
	saved = [];
	asked = [];
	pages = [];
	dropAfter = 0;
	account = 'ann';
	const rt = realtime();
	server = await createTestServer({ handler: {
		...rt, upgrade: () => account ? { id: account } : {},
		open(ws, ctx) { socket = ws; return rt.open?.(ws, ctx); }
	} });
	register('save');
	register('title');
});

afterEach(async () => {
	for (const page of pages) page.connection.close();
	await server?.close();
	_prepareHmr();
});

/** A tab of its own: the client modules are loaded anew. */
async function page(offline) {
	vi.resetModules();
	const { connect } = await import('svelte-adapter-uws/client');
	const client = await import('../src/client.js');
	const connection = connect({ url: server.wsUrl, reconnectInterval: 20, maxReconnectInterval: 40 });
	const errors = [];
	client.configure({ offline: { queue: true, onReplayError: (call, err) => errors.push(call.args[0] + ' ' + err.code), ...offline } });
	let status, waiting;
	client.status.subscribe((v) => { status = v; });
	client.pendingMutations.subscribe((v) => { waiting = v; });
	await poll(() => status).toBe('open');
	const self = {
		client, connection, errors,
		get waiting() { return waiting; },
		get gap() { return client.offlineCheckpoint().gapDetected; },
		save: (value, name = 'save') => {
			const call = client.__rpc('edits/' + name)(value);
			call.catch(() => {});
			return call;
		},
		async leave() { client.simulateOffline(); await poll(() => status).toBe('disconnected'); },
		async back(user) { account = user; client.resumeOnline(); await poll(() => status).toBe('open'); }
	};
	pages.push(self);
	return self;
}

describe('an edit that a guest connection is refused for', () => {
	it('waits on the open page and arrives once after the sign-in', async () => {
		const tab = await page({ persistKey: 'ann' });
		await tab.leave();
		const call = tab.save('a');
		let settled = false;
		call.finally(() => { settled = true; }).catch(() => {});
		await tab.back(null);
		await poll(() => tab.errors).toEqual(['a UNAUTHENTICATED']);
		expect([tab.waiting, settled, saved]).toEqual([1, false, []]);
		await tab.leave();
		await tab.back('ann');
		expect(await call).toBe('saved a');
		expect(saved).toEqual(['ann:a']);
		await poll(() => tab.waiting).toBe(0);
	});

	it('stays stored for a later visit, also when a guest tab found it there', async () => {
		const { createMemoryStore } = await import('../src/client.js');
		const persist = createMemoryStore();
		const first = await page({ persist, persistKey: 'ann' });
		await first.leave();
		first.save('a');
		await poll(async () => [...await persist.getAll('q:ann:')].length).toBe(1);
		account = null;
		const guest = await page({ persist, persistKey: 'ann' });
		await poll(() => guest.errors).toEqual(['a UNAUTHENTICATED']);
		expect([...await persist.getAll('q:ann:')]).toHaveLength(1);
		guest.connection.close();
		account = 'ann';
		await page({ persist, persistKey: 'ann' });
		await poll(() => saved).toEqual(['ann:a']);
		await poll(async () => [...await persist.getAll('q:ann:')].length).toBe(0);
	});

	it.each([['sequential', 1], ['concurrent', 10]])('arrives in order with %s replay, and a further guest connection asks %i time(s)', async (replay, most) => {
		const tab = await page({ persistKey: 'ann', replay });
		await tab.leave();
		const values = Array.from({ length: 25 }, (_, i) => i);
		const calls = values.map((value) => tab.save(value));
		await tab.back(null);
		await poll(() => tab.errors.length).toBe(25);
		await tab.leave();
		asked.length = 0;
		await tab.back(null);
		await poll(() => asked.length).toBeGreaterThan(0);
		await new Promise((r) => setTimeout(r, 50));
		expect(asked.length).toBeLessThanOrEqual(most);
		expect(tab.waiting).toBe(25);
		await tab.leave();
		if (replay === 'sequential') dropAfter = 7;
		await tab.back('ann');
		await Promise.all(calls);
		const arrived = saved.map((entry) => Number(entry.slice(4)));
		// The call whose answer the drop cut off can go up twice.
		expect([...new Set(arrived)]).toEqual(values);
		expect(arrived.length).toBeLessThanOrEqual(26);
	});

	it('holds back no edit of another function and leaves the gap visible', async () => {
		register('never', () => false);
		const tab = await page({ persistKey: 'ann', persist: true });
		await tab.leave();
		tab.save('x', 'never');
		const other = tab.save('b', 'title');
		await tab.back('ann');
		expect(await other).toBe('saved b');
		await poll(() => tab.errors).toEqual(['x UNAUTHENTICATED']);
		expect(tab.waiting).toBe(1);
		await poll(() => tab.gap).toBe(true);
		await tab.leave();
		const later = tab.save('c', 'title');
		await tab.back('ann');
		expect(await later).toBe('saved c');
		await poll(() => tab.errors.length).toBe(2);
		expect(tab.gap).toBe(true);
	});

	it('ends with maxAge and with clearOffline()', async () => {
		const tab = await page({ persistKey: 'ann', maxAge: 200 });
		await tab.leave();
		const old = tab.save('old');
		await tab.back(null);
		await poll(() => tab.errors.length).toBe(1);
		await tab.leave();
		await new Promise((r) => setTimeout(r, 250));
		const fresh = tab.save('fresh');
		await tab.back(null);
		await expect(old).rejects.toMatchObject({ code: 'STALE' });
		await poll(() => tab.waiting).toBe(1);
		await tab.client.clearOffline();
		await expect(fresh).rejects.toMatchObject({ code: 'OFFLINE_CLEARED' });
		expect(saved).toEqual([]);
	});

	it('does not go out as somebody else who signs in on the page', async () => {
		const { createMemoryStore } = await import('../src/client.js');
		const persist = createMemoryStore();
		const tab = await page({ persist, persistKey: 'ann' });
		await tab.leave();
		const call = tab.save('a');
		await tab.back(null);
		await poll(() => tab.errors.length).toBe(1);
		await tab.leave();
		tab.client.configure({ offline: { queue: true, persist, persistKey: 'bob' } });
		await tab.back('bob');
		await expect(call).rejects.toMatchObject({ code: 'OFFLINE_SCOPE_CHANGED' });
		await new Promise((r) => setTimeout(r, 50));
		expect(saved).toEqual([]);
		expect([...await persist.getAll('q:ann:')]).toHaveLength(1);
	});
});

describe('an edit that fails as before', () => {
	it('without a persistKey', async () => {
		const tab = await page({});
		await tab.leave();
		const call = tab.save('a');
		await tab.back(null);
		await expect(call).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
		expect(tab.waiting).toBe(0);
	});

	it.each(['FORBIDDEN', 'VALIDATION'])('with %s', async (code) => {
		register('save', (user) => !!user?.id, code);
		const tab = await page({ persistKey: 'ann' });
		await tab.leave();
		const call = tab.save('a');
		await tab.back(null);
		await expect(call).rejects.toMatchObject({ code });
		expect(tab.waiting).toBe(0);
	});

	it('when the page is online', async () => {
		account = null;
		const tab = await page({ persistKey: 'ann' });
		await expect(tab.save('a')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
		expect(tab.waiting).toBe(0);
	});
});
