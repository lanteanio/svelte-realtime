import { afterEach, expect, it } from 'vitest';
import { AsyncResource } from 'node:async_hooks';
import { get } from 'svelte/store';
import { connect } from 'svelte-adapter-uws/client';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { __rpc, __stream } from '../src/client.js';
import { __register, __registerCron, _prepareHmr, _resetInvalidationWatch, _resetLifecycle, _tickCron, live, publish, realtime } from '../src/server.js';
import { _topicInvalidationWatch } from '../src/server/state.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';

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
	resetRuntimeEnv();
});

async function start() {
	_resetLifecycle();
	const hooks = realtime();
	server = await createTestServer({ handler: hooks });
	connection = connect({ url: server.wsUrl });
	return hooks;
}

function subscribe(path) {
	const stream = __stream(path, { merge: 'set' });
	stops.push(stream.subscribe(() => {}));
	return stream;
}

async function gateReload(fail = false) {
	const hooks = await start();
	const read = Promise.withResolvers();
	const gate = Promise.withResolvers();
	const loads = [];
	const errors = [];
	const refreshed = [];
	const send = server.platform.publish;
	server.platform.publish = (topic, event, data, options) => {
		if (topic === 'todos:list' && event === 'refreshed') refreshed.push(data);
		return send(topic, event, data, options);
	};
	let version = 0;
	__register('todos/list', live.public(live.stream('todos:list', async () => {
		const snapshot = version;
		loads.push(snapshot);
		if (snapshot === 1) {
			read.resolve();
			await gate.promise;
			if (fail) throw new Error('reload failed');
		}
		return snapshot;
	}, { merge: 'set', invalidateOn: 'todos:*', onError: err => errors.push(err.message) })));
	const feed = subscribe('todos/list');
	await expect.poll(() => get(feed)).toBe(0);
	const notify = () => publish('todos:a', 'changed', ++version);
	notify();
	await read.promise;
	return { hooks, feed, loads, errors, refreshed, notify, release: gate.resolve };
}

it.each([[1, false], [10, false], [1, true]])('coalesces a burst of %i during a reload into one trailing refresh (failure: %s)', async (count, fail) => {
	const { feed, loads, errors, refreshed, notify, release } = await gateReload(fail);
	for (let i = 0; i < count; i++) notify();
	expect(loads).toEqual([0, 1]);
	release();
	const latest = count + 1;
	await expect.poll(() => get(feed)).toBe(latest);
	expect(loads).toEqual([0, 1, latest]);
	expect(refreshed).toEqual(fail ? [latest] : [1, latest]);
	expect(errors).toEqual(fail ? ['reload failed'] : []);
});

it('ignores self-publishes across awaits but accepts independent and later callbacks', async () => {
	await start();
	const read = Promise.withResolvers();
	const gate = Promise.withResolvers();
	const notify = () => publish('feedback:source', 'changed', null);
	let later;
	let loads = 0;
	__register('feedback/read', live.public(live.stream('feedback:feed', async ctx => {
		const count = ++loads;
		// Cap the feedback so a regression fails instead of starving the test runner.
		if (ctx.rerun && count < 6) {
			ctx.publish('feedback:source', 'changed', null);
			await Promise.resolve();
			notify();
			if (count === 2) {
				later = AsyncResource.bind(notify);
				read.resolve();
				await gate.promise;
			}
		}
		return count;
	}, { merge: 'set', invalidateOn: 'feedback:source' })));
	const feed = subscribe('feedback/read');
	await expect.poll(() => get(feed)).toBe(1);
	notify();
	await read.promise;
	notify();
	gate.resolve();
	await expect.poll(() => get(feed)).toBe(3);
	expect(loads).toBe(3);
	later();
	await expect.poll(() => get(feed)).toBe(4);
	expect(loads).toBe(4);
});

it.each([false, true])('breaks feedback through a busy watcher on the same topic (independent match: %s)', async independent => {
	await start();
	const read = Promise.withResolvers();
	const gate = Promise.withResolvers();
	const order = [];
	for (const name of ['a', 'b']) {
		__register('cycle/' + name, live.public(live.stream('cycle:shared', async ctx => {
			if (ctx.rerun) {
				order.push(name);
				if (order.length === 1) {
					read.resolve();
					await gate.promise;
				} else if (order.length < 6) {
					await Promise.resolve();
					ctx.publish(name === 'a' ? 'cycle:b' : 'cycle:a', 'changed', null);
				}
			}
			return order.length;
		}, { merge: 'set', invalidateOn: 'cycle:' + name })));
	}
	const a = subscribe('cycle/a');
	const b = subscribe('cycle/b');
	await expect.poll(() => [get(a), get(b)]).toEqual([0, 0]);
	publish('cycle:b', 'changed', null);
	await read.promise;
	publish('cycle:a', 'changed', null);
	await expect.poll(() => get(a)).toBe(2);
	// B has one pending reload from A. Only an independent request lets
	// that reload invalidate A in turn.
	if (independent) publish('cycle:b', 'changed', null);
	gate.resolve();
	await expect.poll(() => get(b)).toBe(independent ? 4 : 3);
	expect(order).toEqual(independent ? ['b', 'a', 'b', 'a'] : ['b', 'a', 'b']);
});

it('does not run the loader once more for a change during a reload when the server shuts down', async () => {
	const hooks = await start();
	const read = Promise.withResolvers();
	const gate = Promise.withResolvers();
	let loads = 0;
	__register('late/list', live.public(live.stream('late:list', async () => {
		if (loads++ > 0) {
			read.resolve();
			await gate.promise;
		}
		return loads;
	}, { merge: 'set', invalidateOn: 'late:import' })));
	const feed = subscribe('late/list');
	await expect.poll(() => get(feed)).toBe(1);
	publish('late:import', 'done', {});
	await read.promise;
	publish('late:list', 'set', 5);
	await hooks.shutdown({ platform: server.platform });
	gate.resolve();
	await new Promise(resolve => setTimeout(resolve, 20));
	expect(loads).toBe(2);
});

it.each(['shutdown', 'unsubscribe'])('skips the pending reload after %s', async action => {
	const { hooks, loads, notify, release } = await gateReload();
	notify();
	if (action === 'shutdown') {
		await hooks.shutdown({ platform: server.platform });
	} else {
		stops.pop()();
		await expect.poll(() => _topicInvalidationWatch.size).toBe(0);
	}
	release();
	await new Promise(resolve => setImmediate(resolve));
	expect(loads).toEqual([0, 1]);
});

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

it('refreshes after an accepted webhook publication to a subscribed control topic', async () => {
	await start();
	server.platform.replay = createReplay({ size: 8 });
	let loads = 0;
	const drops = [];
	__register('webhook/feed', live.public(live.stream('webhook:feed', () => ++loads,
		{ merge: 'set', invalidateOn: ['webhook:control', 'webhook:*'] })));
	__register('webhook/control', live.public(live.stream('webhook:control', () => 0, {
		merge: 'set',
		replay: true,
		transform(value) {
			if (value < 0) throw new Error('Rejected webhook projection');
			return value * 2;
		},
		onError(error) { drops.push(error.message); }
	})));
	const webhook = live.webhook('webhook:control', {
		verify: ({ body }) => JSON.parse(body),
		transform: (data) => ({ event: 'set', data })
	});
	const feed = subscribe('webhook/feed');
	const control = subscribe('webhook/control');
	await expect.poll(() => get(feed)).toBe(1);
	await expect.poll(() => get(control)).toBe(0);

	const handle = value => webhook.handle({ body: JSON.stringify(value), headers: {}, platform: server.platform });
	await expect(handle(-1)).resolves.toMatchObject({ status: 200 });
	expect(drops).toEqual(['Rejected webhook projection']);
	expect(loads).toBe(1);
	expect(server.platform.replay.since('webhook:control', 0)).toEqual([]);
	await expect(handle(4)).resolves.toMatchObject({ status: 200 });
	await expect.poll(() => get(control)).toBe(8);
	await expect.poll(() => get(feed)).toBe(2);
	expect(server.platform.replay.since('webhook:control', 0).map(entry => entry.data)).toEqual([8]);
	expect(loads).toBe(2);
});

it('refreshes after a cron return publication without a control-topic subscriber', async () => {
	let wall = 1_700_000_010_000;
	setRuntimeEnv({ clock: { wallEpoch: () => wall } });
	await start();
	server.platform.replay = createReplay({ size: 8 });
	let loads = 0;
	let version = 0;
	__register('cron/feed', live.public(live.stream('cron:feed', () => ({ version, loads: ++loads }),
		{ merge: 'set', invalidateOn: ['cron:control', 'cron:*'] })));
	__register('cron/control', live.public(live.stream('cron:control', () => null, {
		replay: true,
		piiRedact: { fields: { internal: 'omit' } }
	})));
	__registerCron('cron/publish', live.cron('* * * * *', 'cron:control', () => ({ version, internal: 'worker-only' })));
	const feed = subscribe('cron/feed');
	await expect.poll(() => get(feed)).toEqual({ version: 0, loads: 1 });

	version = 1;
	wall += 60_000;
	await _tickCron();
	await expect.poll(() => server.platform.replay.since('cron:control', 0).map(entry => entry.data)).toEqual([{ version: 1 }]);
	await expect.poll(() => get(feed)).toEqual({ version: 1, loads: 2 });
	expect(loads).toBe(2);
});

it.each(['batch', 'publishBatched'])('refreshes only after accepted %s members', async method => {
	await start();
	let loads = 0;
	const dropped = [];
	__register('batch/feed', live.public(live.stream('batch:feed', () => ++loads,
		{ merge: 'set', invalidateOn: ['batch:control', 'batch:*'] })));
	__register('batch/control', live.public(live.stream('batch:control', () => 0, {
		merge: 'set',
		transform(value) {
			if (value < 0) throw new Error('Rejected batch member');
			return value * 2;
		},
		onError(error) { dropped.push(error.message); }
	})));
	__register('batch/send', live.public(live((ctx, data) => {
		ctx[method]([{ topic: 'batch:control', event: 'set', data }]);
	})));
	const feed = subscribe('batch/feed');
	const control = subscribe('batch/control');
	await expect.poll(() => get(feed)).toBe(1);
	await expect.poll(() => get(control)).toBe(0);

	await __rpc('batch/send')(-1);
	expect(dropped).toEqual(['Rejected batch member']);
	expect(loads).toBe(1);
	await __rpc('batch/send')(6);
	await expect.poll(() => get(control)).toBe(12);
	await expect.poll(() => get(feed)).toBe(2);
	expect(loads).toBe(2);
});
