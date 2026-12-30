import { expect, it } from 'vitest';
import { connect, ready } from 'svelte-adapter-uws/client';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { live, realtime, __register, _resetLifecycle } from '../src/server.js';
import { __stream, simulateOffline, resumeOnline } from '../src/client.js';

it('counts only dispatched stream requests towards reconnect backoff', async () => {
	const server = await createTestServer({ handler: realtime() });
	const conn = connect({ url: server.wsUrl });
	const hold = Promise.withResolvers();
	const loads = [];
	const path = 'slow/list';
	__register(path, live.public(live.stream('plain', async () => {
		const n = loads.push(performance.now());
		// Interrupt two real requests after the server starts reading.
		if (n === 2 || n === 3) await hold.promise;
		return [{ id: 1, n }];
	}, { merge: 'crud', key: 'id' })));

	let drop = '';
	const attempts = [];
	const list = __stream(path, { merge: 'crud', key: 'id' });
	const stop = list.subscribe(() => {});
	const unwatch = conn.status.subscribe(s => {
		if (s !== 'open') return;
		const attempt = { at: performance.now() };
		attempts.push(attempt);
		if (drop === 'now') simulateOffline();
		else queueMicrotask(() => {
			// A first attempt has started attaching by now. A delayed retry has not.
			attempt.phase = list.phase.current;
			if (drop === 'before send') simulateOffline();
		});
	});
	const wait = { timeout: 5000, interval: 5 };
	async function reconnect(cancel = '') {
		drop = cancel;
		const n = attempts.length;
		resumeOnline();
		await expect.poll(() => attempts.length, wait).toBe(n + 1);
	}
	try {
		await ready();
		await expect.poll(() => list.status.current, wait).toBe('connected');
		attempts.length = 0;
		simulateOffline();
		// Lose a socket before the first reconnect microtask, then another
		// between that microtask and dispatch of its subscribe batch.
		await reconnect('now');
		await reconnect('before send');
		expect(loads).toHaveLength(1);
		await reconnect();
		await expect.poll(() => loads.length, wait).toBe(2);
		expect(attempts.slice(1).map(a => a.phase)).toEqual(['attaching', 'attaching']);

		simulateOffline();
		for (let i = 0; i < 6; i++) await reconnect('now');
		expect(loads).toHaveLength(2);
		await reconnect();
		await expect.poll(() => loads.length, wait).toBe(3);
		expect(attempts.at(-1).phase).not.toBe('attaching');

		simulateOffline();
		await reconnect();
		await expect.poll(() => list.status.current, wait).toBe('connected');
		expect(loads).toHaveLength(4);
		// The third actual request waits at least 750 ms, including jitter.
		expect(loads[3] - attempts.at(-1).at).toBeGreaterThanOrEqual(700);
		expect(list.current).toEqual([{ id: 1, n: 4 }]);
		simulateOffline();
		await reconnect();
		await expect.poll(() => list.current?.[0]?.n, wait).toBe(5);
		expect(attempts.at(-1).phase).toBe('attaching');
	} finally {
		hold.resolve();
		unwatch();
		stop();
		conn.close();
		await server.close();
	}
}, 25000);

it.each([false, true])('a terminal close cancels a stream retry (first retry sent: %s)', async sentRetry => {
	_resetLifecycle();
	const server = await createTestServer({ handler: realtime() });
	const conn = connect({ url: server.wsUrl });
	const hold = Promise.withResolvers();
	const path = 'close/list-' + sentRetry;
	let loads = 0;
	__register(path, live.public(live.stream('closing-' + sentRetry, async () => {
		const n = ++loads;
		if (n > 1) await hold.promise;
		return [{ id: 1, n }];
	}, { merge: 'crud', key: 'id' })));

	const list = __stream(path, { merge: 'crud', key: 'id' });
	const errors = [];
	const unwatch = list.error.subscribe(error => { if (error) errors.push(error.code); });
	const stop = list.subscribe(() => {});
	// Listen after the stream so its reconnect microtask or timer is already
	// scheduled. Close in the same turn, before either can run.
	let closeOnOpen = false;
	const off = conn.status.subscribe(s => {
		if (s === 'open' && closeOnOpen) conn.close();
	});
	const wait = { timeout: 5000, interval: 5 };
	try {
		await ready();
		await expect.poll(() => list.status.current, wait).toBe('connected');
		if (sentRetry) {
			simulateOffline();
			resumeOnline();
			await expect.poll(() => loads, wait).toBe(2);
		}
		simulateOffline();
		closeOnOpen = true;
		resumeOnline();
		await expect.poll(() => list.error.current?.code, wait).toBe('CONNECTION_CLOSED');
		hold.resolve();
		// Let the first backoff (20-99 ms) expire and the held answer finish.
		await new Promise(resolve => setTimeout(resolve, 120));
		expect(errors).toEqual(sentRetry ? ['DISCONNECTED', 'CONNECTION_CLOSED'] : ['CONNECTION_CLOSED']);
		expect(list.phase.current).toBe('failed');
		expect(loads).toBe(sentRetry ? 2 : 1);
	} finally {
		hold.resolve();
		off();
		unwatch();
		stop();
		conn.close();
		await server.close();
	}
}, 15000);
