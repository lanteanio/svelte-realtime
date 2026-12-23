import { once } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { live, publish, realtime, __register, _resetStaleWatch } from '../src/server.js';

const RECEIVED_COALESCED = Symbol.for('svelte-realtime.received-coalesced.v1');
const WINDOW = 1000;
let seq = 0, server, socket, topic, ctx, loads, load, frames, idleTimers;

beforeEach(async () => {
	const id = ++seq;
	topic = 'audit-' + id;
	loads = 0;
	load = null;
	frames = [];
	__register('audit/ctx-' + id, live(context => { ctx = context; }));
	__register('audit/feed-' + id, live.public(live.stream(topic, async () => {
		loads++;
		if (load) await load.promise;
		return [];
	}, { staleAfterMs: WINDOW })));
	const hooks = realtime();
	server = await createTestServer({ handler: { ...hooks, init(context) {
		const { platform } = context;
		const deliver = platform.deliverReceived.bind(platform);
		platform.deliverReceivedBatch ??= (batch, options) => batch.map(m => deliver(m.topic, m.event, m.data, options));
		return hooks.init(context);
	} } });
	socket = new WebSocket(server.wsUrl);
	socket.onmessage = ({ data }) => frames.push(JSON.parse(data));
	await once(socket, 'open');
	const answered = event => expect.poll(() => frames.some(f => f.event === event && f.data.ok)).toBe(true);
	socket.send(JSON.stringify({ rpc: 'audit/ctx-' + id, id: 'ctx' }));
	await answered('ctx');
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
	idleTimers = vi.getTimerCount();
	socket.send(JSON.stringify({ rpc: 'audit/feed-' + id, id: 'feed', stream: true }));
	await answered('feed');
	// The first event ends the wait of the development warning for silent topics.
	server.platform.publish(topic, 'created', { id: 0 });
	expect(loads).toBe(1);
	expect(watchdogs()).toBe(1);
});

afterEach(async () => {
	vi.useRealTimers();
	socket.close();
	await server.close();
	_resetStaleWatch();
});

const watchdogs = () => vi.getTimerCount() - idleTimers;
const pass = ms => vi.advanceTimersByTimeAsync(ms);

it.each([
	['an event from another server', () => server.platform.deliverReceived(topic, 'created', { id: 1 }, { seq: false })],
	['a batch from another server', () => server.platform.deliverReceivedBatch([{ topic, event: 'created', data: { id: 1 } }], { seq: false })],
	['a coalesced value from another server', () => server.platform[RECEIVED_COALESCED](topic, 'set', { id: 1 })],
	['platform.publish', () => server.platform.publish(topic, 'created', { id: 1 }, { relay: false })],
	['platform.publishBatched', () => server.platform.publishBatched([{ topic, event: 'created', data: { id: 1 } }])],
	['platform.batch', () => server.platform.batch([{ topic, event: 'created', data: { id: 1 } }])],
	['publish()', () => publish(topic, 'created', { id: 1 })],
	['ctx.publish', () => ctx.publish(topic, 'created', { id: 1 })],
	['ctx.batch', () => ctx.batch([{ topic, event: 'created', data: { id: 1 } }])],
	['ctx.publishThrottled', () => ctx.publishThrottled(topic, 'created', { id: 1 }, 1)],
	['ctx.publishDebounced', () => ctx.publishDebounced(topic, 'created', { id: 1 }, 1)]
])('does not reload a topic while %s keeps it busy', async (_name, send) => {
	for (let i = 0; i < 10; i++) {
		send();
		await pass(WINDOW * 0.6);
	}
	expect(loads).toBe(1);
	expect(watchdogs()).toBe(1);

	await pass(WINDOW * 0.3);
	expect(loads).toBe(1);
	await pass(WINDOW * 0.11);
	expect(loads).toBe(2);
	expect(watchdogs()).toBe(1);
	await pass(WINDOW * 3);
	expect(loads).toBe(5);
	expect(watchdogs()).toBe(1);
	await expect.poll(() => frames.filter(f => f.event === 'refreshed').length).toBe(4);
});

it('keeps one timer after an event that arrives while the loader of a reload runs', async () => {
	load = Promise.withResolvers();
	await pass(WINDOW);
	expect(loads).toBe(2);
	ctx.publish(topic, 'created', { id: 1 });
	expect(watchdogs()).toBe(0);
	load.resolve();
	load = null;
	await pass(0);
	// The loader has read before the event went out, so it reads once more.
	expect(loads).toBe(3);
	for (let i = 0; i < 50; i++) {
		ctx.publish(topic, 'created', { id: i });
		await pass(WINDOW / 10);
	}
	expect(loads).toBe(3);
	expect(watchdogs()).toBe(1);
	await pass(WINDOW * 3);
	expect(loads).toBe(6);
});

it.each([['back', -1], ['forward', 1]])('reloads a silent topic within the window when the clock is set %s', async (_name, sign) => {
	await pass(WINDOW / 2);
	vi.setSystemTime(Date.now() + sign * 3600_000);
	await pass(WINDOW / 2);
	expect(loads).toBe(2);
	await pass(WINDOW);
	expect(loads).toBe(3);
});

it('removes the timer with the last viewer', async () => {
	ctx.publish(topic, 'created', { id: 1 });
	socket.close();
	await expect.poll(watchdogs).toBe(0);
	await pass(WINDOW * 2);
	expect(loads).toBe(1);
});
