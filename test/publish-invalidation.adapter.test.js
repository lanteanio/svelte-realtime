import { afterEach, expect, it } from 'vitest';
import { get } from 'svelte/store';
import { connect } from 'svelte-adapter-uws/client';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { __rpc, __stream } from '../src/client.js';
import { __register, _prepareHmr, _resetInvalidationWatch, _resetLifecycle, live, publish, realtime } from '../src/server.js';

let server;
let connection;
const stops = [];

afterEach(async () => {
	for (const stop of stops.splice(0)) stop();
	connection?.close();
	await server?.close();
	server = null;
	connection = null;
	_prepareHmr();
	_resetInvalidationWatch();
});

async function start() {
	_resetLifecycle();
	server = await createTestServer({ handler: realtime() });
	connection = connect({ url: server.wsUrl });
}

function subscribe(path) {
	const stream = __stream(path, { merge: 'set' });
	stops.push(stream.subscribe(() => {}));
	return stream;
}

it.each([false, true])('refreshes a live subscription after an exported publish (control topic subscribed: %s)', async controlSubscribed => {
	await start();
	let version = 0;
	let loads = 0;
	__register('publication/read', live.public(live.stream('publication:feed', () => ({ version, loads: ++loads }),
		{ merge: 'set', invalidateOn: ['publication:control', 'publication:feed'] })));
	__register('publication/control', live.public(live.stream('publication:control', () => -1, { merge: 'set' })));
	__register('publication/inside', live.public(live((ctx, event = 'set') => { ctx.publish('publication:control', event, version); })));
	const feed = subscribe('publication/read');
	const control = controlSubscribed ? subscribe('publication/control') : null;
	await expect.poll(() => get(feed)).toEqual({ version: 0, loads: 1 });
	if (control) await expect.poll(() => get(control)).toBe(-1);

	version = 1;
	await __rpc('publication/inside')();
	await expect.poll(() => get(feed)).toEqual({ version: 1, loads: 2 });
	if (control) await expect.poll(() => get(control)).toBe(1);
	version = 2;
	publish('publication:control', 'set', version);
	if (control) await expect.poll(() => get(control)).toBe(2);
	await expect.poll(() => get(feed)).toEqual({ version: 2, loads: 3 });
	expect(loads).toBe(3);
	version = 3;
	publish('publication:control', 'refreshed', version);
	await __rpc('publication/inside')('refreshed');
	if (control) await expect.poll(() => get(control)).toBe(3);
	expect(get(feed)).toEqual({ version: 2, loads: 3 });
	expect(loads).toBe(3);
});

it('notifies once for accepted replay publications and skips projection and redaction failures', async () => {
	await start();
	server.platform.replay = createReplay({ size: 8 });
	let loads = 0;
	const drops = [];
	__register('projected/feed', live.public(live.stream('projected:feed', () => ++loads, { merge: 'set', invalidateOn: ['projected:control', 'projected:*'] })));
	__register('projected/control', live.public(live.stream('projected:control', () => ({ number: -1 }), {
		merge: 'set', replay: true,
		transform(value) {
			if (value.number === -2) throw Error('projection failed');
			return value.number;
		},
		piiRedact(number) {
			if (number === -3) throw Error('redaction failed');
			return number;
		},
		onError(error) { drops.push(error.message); }
	})));
	__register('projected/inside', live.public(live((ctx, number) => ctx.publish('projected:control', 'set', { number }))));
	const feed = subscribe('projected/feed');
	const control = subscribe('projected/control');
	await expect.poll(() => get(feed)).toBe(1);
	await expect.poll(() => get(control)).toBe(-1);
	for (const number of [-2, -3]) {
		expect(publish('projected:control', 'set', { number })).toBe(false);
		expect(await __rpc('projected/inside')(number)).toBe(false);
	}
	expect(drops).toEqual(['projection failed', 'projection failed', 'redaction failed', 'redaction failed']);
	expect(loads).toBe(1);
	publish('projected:control', 'set', { number: 7 });
	await expect.poll(() => get(control)).toBe(7);
	await expect.poll(() => get(feed)).toBe(2);
	await __rpc('projected/inside')(9);
	await expect.poll(() => get(control)).toBe(9);
	await expect.poll(() => get(feed)).toBe(3);
	expect(loads).toBe(3);
	expect(server.platform.replay.since('projected:control', 0).map(entry => entry.data)).toEqual([7, 9]);
});
