// The session ends while the page is offline, and the server lets the page in
// as a guest: edits of a queue with a persistKey wait for the sign-in.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { live, LiveError, realtime, __register, _prepareHmr, _resetLifecycle } from '../src/server.js';

const poll = (read, timeout = 5000) => expect.poll(read, { timeout, interval: 5 });
let server, account, saved, asked, dropAfter, socket, sockets, pages;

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
	sockets = new Set();
	dropAfter = 0;
	account = 'ann';
	const rt = realtime();
	server = await createTestServer({ handler: {
		...rt, upgrade: () => account ? { id: account } : {},
		open(ws, ctx) { socket = ws; sockets.add(ws); return rt.open?.(ws, ctx); },
		close(ws, ctx) { sockets.delete(ws); return rt.close?.(ws, ctx); }
	} });
	register('save');
	register('title');
});

afterEach(async () => {
	for (const page of pages) page.connection.close();
	await server?.close();
	_prepareHmr();
});

/** Every page loses its connection and comes back by itself. */
async function dropAll(code) {
	const before = [...sockets];
	for (const ws of before) ws.end(code, 'gone');
	await poll(() => sockets.size === before.length && before.every((ws) => !sockets.has(ws))).toBe(true);
	await new Promise((r) => setTimeout(r, 100));
}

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

describe('replay after a temporary refusal', () => {
	it('drains a burst in order through a rate limit', async () => {
		__register('edits/limited', live.public(live.rateLimit({ points: 10, window: 500 }, async (_ctx, value) => {
			saved.push(value);
			return value;
		})));
		const tab = await page({});
		await tab.leave();
		const values = Array.from({ length: 25 }, (_, i) => i);
		const calls = values.map(value => tab.save(value, 'limited'));
		await tab.back('ann');
		expect(await Promise.all(calls)).toEqual(values);
		expect(saved).toEqual(values);
		expect(tab.errors).toEqual([]);
	}, 10_000);

	it.each([0, 1200])('waits for the server hint (%i ms) or the one-second minimum', async retryAfter => {
		__register('edits/busy', live.public(live(() => {
			asked.push(Date.now());
			if (asked.length === 1) throw new LiveError('UNAVAILABLE', 'Try again', { retryAfter });
			return 'saved';
		})));
		const tab = await page({});
		await tab.leave();
		const call = tab.save('a', 'busy');
		await tab.back('ann');
		expect(await call).toBe('saved');
		expect(asked).toHaveLength(2);
		expect(asked[1] - asked[0]).toBeGreaterThanOrEqual(Math.max(1000, retryAfter));
		expect(tab.errors).toEqual([]);
	});

	it.each(['RATE_LIMITED', 'UNAVAILABLE'])('keeps the named retry wait across reconnects after %s', async code => {
		const times = [];
		__register('edits/busy', live.public(live((_ctx, value) => {
			asked.push(value);
			times.push(Date.now());
			if (times.length === 1) throw new LiveError(code, 'Try again', { retryAfter: 3000 });
			return value;
		})));
		const tab = await page({ maxAge: 10000 });
		await tab.leave();
		const calls = [tab.save('a', 'busy'), tab.save('b', 'busy')];
		await tab.back('ann');
		await poll(() => [asked.length, tab.waiting, tab.client.uploading.current]).toEqual([1, 2, false]);
		await dropAll(1012);
		await dropAll(1012);
		expect(await Promise.all(calls)).toEqual(['a', 'b']);
		expect(asked).toEqual(['a', 'a', 'b']);
		expect(times[1] - times[0]).toBeGreaterThanOrEqual(3000);
		expect(tab.errors).toEqual([]);
	}, 12000);

	it('gives up permanent refusals even with a hint, and temporary ones without one', async () => {
		const codes = ['FORBIDDEN', 'VALIDATION', 'RATE_LIMITED', 'UNAVAILABLE'];
		__register('edits/refused', live.public(live((_ctx, i) => {
			asked.push(i);
			throw new LiveError(codes[i], 'Refused', i < 2 ? { retryAfter: 2000 } : {});
		})));
		const tab = await page({});
		await tab.leave();
		const calls = codes.map((_, i) => tab.save(i, 'refused'));
		const next = tab.save('next');
		await tab.back('ann');
		for (const [i, call] of calls.entries()) await expect(call).rejects.toMatchObject({ code: codes[i] });
		expect(await next).toBe('saved next');
		expect(asked).toEqual([0, 1, 2, 3, 'next']);
	});

	it('expires a call that cannot wait and lets clearOffline() cancel the next wait', async () => {
		__register('edits/wait', live.public(live((_ctx, value) => {
			asked.push(value);
			throw new LiveError('UNAVAILABLE', 'Try again', { retryAfter: value === 'late' ? 10000 : 1500 });
		})));
		const tab = await page({ maxAge: 5000 });
		await tab.leave();
		const late = tab.save('late', 'wait');
		const waiting = tab.save('waiting', 'wait');
		await tab.back('ann');
		await expect(late).rejects.toMatchObject({ code: 'STALE', cause: { code: 'UNAVAILABLE' } });
		await poll(() => asked).toEqual(['late', 'waiting']);
		await poll(() => [tab.waiting, tab.client.uploading.current]).toEqual([1, false]);
		await dropAll(1012);
		await tab.client.clearOffline();
		await expect(waiting).rejects.toMatchObject({ code: 'OFFLINE_CLEARED' });
		expect(tab.waiting).toBe(0);
	});
});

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

describe('a page that reconnects by itself', () => {
	/** The page of ann, a guest now, with one edit that waits. */
	async function leftBehind(offline) {
		const tab = await page({ persistKey: 'ann', ...offline });
		await tab.leave();
		const call = tab.save('a');
		await tab.back(null);
		await poll(() => tab.errors).toEqual(['a UNAUTHENTICATED']);
		return { tab, call };
	}

	it.each([1001, 1012])('never sends the edit as somebody else who signed in on the device (%i)', async (code) => {
		const { tab } = await leftBehind();
		account = 'bob';
		const other = await page({ persistKey: 'bob' });
		await other.save('mine');
		for (let i = 0; i < 3; i++) await dropAll(code);
		expect(saved).toEqual(['bob:mine']);
		expect(asked).toEqual(['a', 'mine']);
		expect(tab.waiting).toBe(1);
	});

	it('keeps waiting for ann as well, and sends the edit once the app resumes the page', async () => {
		const { tab, call } = await leftBehind();
		account = 'ann';
		await dropAll(1012);
		expect(saved).toEqual([]);
		await tab.leave();
		await tab.back('ann');
		expect(await call).toBe('saved a');
		expect(saved).toEqual(['ann:a']);
	});

	it('sends the edit when the app pauses and resumes the page while it waits to reconnect', async () => {
		const { tab, call } = await leftBehind();
		let status;
		tab.client.status.subscribe((v) => { status = v; });
		account = 'ann';
		socket.end(1012, 'restart');
		await poll(() => status).toBe('disconnected');
		tab.client.simulateOffline();
		tab.client.resumeOnline();
		expect(await call).toBe('saved a');
		expect(saved).toEqual(['ann:a']);
	});

	it('does not count a resume without a pause, before or after the connection is back', async () => {
		const { tab } = await leftBehind();
		let status;
		tab.client.status.subscribe((v) => { status = v; });
		account = 'bob';
		tab.client.resumeOnline();
		socket.end(1012, 'restart');
		await poll(() => status).toBe('disconnected');
		tab.client.resumeOnline();
		await poll(() => status).toBe('open');
		await dropAll(1012);
		expect(saved).toEqual([]);
		expect(tab.waiting).toBe(1);
	});

	it('answers the waiting page when ann loads another one', async () => {
		const { createMemoryStore } = await import('../src/client.js');
		const persist = createMemoryStore();
		const { tab } = await leftBehind({ persist });
		account = 'bob';
		await page({ persist, persistKey: 'bob' });
		await dropAll(1012);
		expect(saved).toEqual([]);
		account = 'ann';
		await page({ persist, persistKey: 'ann' });
		await poll(() => saved).toEqual(['ann:a']);
		await dropAll(1012);
		await tab.leave();
		await tab.back('ann');
		await new Promise((r) => setTimeout(r, 50));
		expect(saved.filter((entry) => entry !== 'ann:a')).toEqual([]);
	});

	it('sends the edit after the resume also when that connection drops before the answer', async () => {
		const { tab, call } = await leftBehind();
		dropAfter = 1;
		await tab.leave();
		await tab.back('ann');
		expect(await call).toBe('saved a');
		expect(new Set(saved)).toEqual(new Set(['ann:a']));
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
