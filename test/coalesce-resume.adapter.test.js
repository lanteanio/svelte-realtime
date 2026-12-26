// Coalesced values are stored nowhere, so a page that comes back gets them from
// the loader. The other ways past the replay buffer say so in development.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { __register, _prepareHmr, live, realtime } from '../src/server.js';

const poll = (fn) => expect.poll(fn, { interval: 5, timeout: 3000 });
let server, client, connection, warn, stops, watcher;

beforeEach(async () => {
	vi.resetModules();
	stops = [];
	warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	server = await createTestServer({ handler: realtime() });
	server.platform.replay = createReplay({ size: 50 });
	const adapter = await import('svelte-adapter-uws/client');
	client = await import('../src/client.js');
	connection = adapter.connect({ url: server.wsUrl, reconnectInterval: 20, maxReconnectInterval: 40 });
	await adapter.ready();
});
afterEach(async () => {
	for (const stop of stops) stop();
	watcher?.close();
	watcher = undefined;
	connection.close();
	await server.close();
	_prepareHmr();
	warn.mockRestore();
});

const said = (text) => warn.mock.calls.filter(([line]) => typeof line === 'string' && line.includes(text)).length;

function prices(name, options) {
	const db = { gold: 1, silver: 1 };
	let loads = 0;
	__register(name + '/list', live.public(live.stream(name, () => { loads++; return Object.entries(db).map(([id, price]) => ({ id, price })); }, { merge: 'crud', key: 'id', ...options })));
	__register(name + '/set', live.public(live((ctx, id, price) => { db[id] = price; ctx.publish(name, 'updated', { id, price }); })));
	const store = client.__stream(name + '/list', { merge: 'crud', key: 'id' });
	stops.push(store.subscribe(() => {}));
	return { store, set: (...args) => new Promise((resolve) => watch({ rpc: name + '/set', id: 'w' + Math.random(), args }, resolve)), shown: () => Object.fromEntries((store.current ?? []).map((r) => [r.id, r.price])), loads: () => loads };
}

/** Another visitor, who stays connected and makes the changes. */
async function other(path) {
	const frames = [];
	watcher = new WebSocket(server.wsUrl);
	watcher.onmessage = ({ data }) => frames.push(JSON.parse(data));
	await poll(() => watcher.readyState).toBe(WebSocket.OPEN);
	watcher.send(JSON.stringify({ rpc: path, id: 'sub', args: [], stream: true }));
	await poll(() => frames.some((f) => f.event === 'sub')).toBe(true);
	return frames;
}
function watch(call, done) {
	watcher.addEventListener('message', function answer({ data }) {
		if (JSON.parse(data).event !== call.id) return;
		watcher.removeEventListener('message', answer);
		done();
	});
	watcher.send(JSON.stringify(call));
}

async function offline(during) {
	client.simulateOffline();
	await poll(() => server.wsConnections.size).toBe(1);
	await during();
	client.resumeOnline();
}

it('shows the current values after an outage while another visitor was connected', async () => {
	const page = prices('coalesced', { replay: true, coalesceBy: (d) => d.id });
	expect(said('replay has no effect together with coalesceBy')).toBe(1);
	const frames = await other('coalesced/list');
	await poll(page.shown).toEqual({ gold: 1, silver: 1 });
	await page.set('silver', 2);
	await poll(page.shown).toEqual({ gold: 1, silver: 2 });
	await offline(async () => { await page.set('gold', 5); await page.set('gold', 6); await page.set('silver', 7); });
	await poll(page.shown).toEqual({ gold: 6, silver: 7 });
	expect(frames.filter((f) => f.topic === 'coalesced').at(-1).data).toEqual({ id: 'silver', price: 7 });
	expect(await server.platform.replay.seq('coalesced')).toBe(0);
	expect(said('coalesced')).toBe(1);
});

it('shows them on a stream with replay alone when another one coalesces the topic', async () => {
	const page = prices('both', { replay: true });
	__register('both/coalesced', live.public(live.stream('both', () => [], { merge: 'crud', key: 'id', coalesceBy: (d) => d.id })));
	await other('both/coalesced');
	await poll(page.shown).toEqual({ gold: 1, silver: 1 });
	await offline(() => page.set('gold', 5));
	await poll(page.shown).toEqual({ gold: 5, silver: 1 });
});

it('leaves a stream with one of the two options as it was', async () => {
	const stored = prices('stored', { replay: true });
	const plain = prices('plain', { coalesceBy: (d) => d.id });
	await other('stored/list');
	await poll(stored.shown).toEqual({ gold: 1, silver: 1 });
	await poll(plain.shown).toEqual({ gold: 1, silver: 1 });
	await offline(async () => { await stored.set('gold', 5); await plain.set('gold', 5); });
	await poll(stored.shown).toEqual({ gold: 5, silver: 1 });
	await poll(plain.shown).toEqual({ gold: 5, silver: 1 });
	expect([stored.loads(), await server.platform.replay.seq('stored')]).toEqual([2, 1]);
	expect(said('replay')).toBe(0);
});

describe('an event past the replay buffer', () => {
	it.each([
		['jitterMs', (ctx, topic) => ctx.publish(topic, 'updated', { id: 1 }, { jitterMs: 5 })],
		['jitterMs', (ctx, topic) => ctx.publishBatched([{ topic, event: 'updated', data: { id: 1 }, options: { jitterMs: 5 } }])],
		['ctx.publishThrottled', (ctx, topic) => ctx.publishThrottled(topic, 'updated', { id: 1 }, 5)],
		['ctx.publishDebounced', (ctx, topic) => ctx.publishDebounced(topic, 'updated', { id: 1 }, 5)]
	])('is reported once per topic for %s, and only on a stream with replay', async (way, publish) => {
		const name = 'past-' + Math.random().toString(36).slice(2);
		const options = { [name]: { replay: true }, [name + '-plain']: {}, [name + '-coalesced']: { replay: true, coalesceBy: (d) => d.id } };
		for (const topic in options) {
			__register(topic + '/list', live.public(live.stream(topic, () => [], { merge: 'crud', key: 'id', ...options[topic] })));
			__register(topic + '/go', live.public(live((ctx) => { publish(ctx, topic); })));
			for (let i = 0; i < 2; i++) await client.__rpc(topic + '/go').fresh();
		}
		expect(said("'" + name + "' belongs to a replay: true stream, but an event was published with " + way)).toBe(1);
		expect(said('belongs to a replay')).toBe(1);
	});
});
