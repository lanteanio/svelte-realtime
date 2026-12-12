import { expect, it, vi } from 'vitest';
import { cellKeys } from '../src/client/smooth-cell-keys.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/client-runtime.js';
import * as smooth from 'svelte-adapter-uws/plugins/smooth';

function fixture() {
	const listeners = new Set();
	const frame = (topic, keys) => ({ topic, event: 'entity-keys', data: { keys } });
	const resync = vi.fn();
	const keys = cellKeys({
		subscribe(fn) {
			fn(frame('__smoothcell:room#0,0', [[0, 'stale'], [8, 'stale']]));
			listeners.add(fn);
			return () => listeners.delete(fn);
		}
	}, resync);
	return {
		...keys, listeners, resync,
		publish(topic, pairs) { listeners.forEach(fn => fn(frame(topic, pairs))); }
	};
}

it('replaces the catalog on resync and consumes only live mappings for the exact topic', () => {
	const m = fixture();
	expect(m.listeners.size).toBe(0);
	m.sync({ topic: 'room', cells: 1, states: [{ entityId: 0, key: 'first' }] });
	expect(m.resolveEntityKey(0)).toBe('first');
	expect(() => m.resolveEntityKey(8)).toThrow();
	for (const topic of ['__smoothcell:room#', '__smoothcell:room2#1,1', '__smoothcell:room#part#0,0']) {
		m.publish(topic, [[0, 'wrong']]);
	}
	m.publish('__smoothcell:room#1,1', [null, ['0', 'wrong'], [0, false], [1, 'entered']]);
	expect(m.resolveEntityKey(0)).toBe('first');
	expect(m.resolveEntityKey(1)).toBe('entered');
	m.sync({ topic: 'room', cells: 1, states: [{ entityId: 0, key: 'new' }] });
	expect(m.listeners.size).toBe(1);
	expect(m.resolveEntityKey(0)).toBe('new');
	expect(() => m.resolveEntityKey(1)).toThrow();
	m.sync({ topic: 'room#part', cells: 1 });
	m.publish('__smoothcell:room#0,0', [[0, 'wrong']]);
	m.publish('__smoothcell:room#part#all', [[1, 'right']]);
	expect(() => m.resolveEntityKey(0)).toThrow();
	expect(m.resolveEntityKey(1)).toBe('right');
	m.sync({ topic: 'room' });
	expect(m.listeners.size).toBe(0);
	m.sync({ topic: 'room', cells: 1 });
	m.destroy();
	m.sync({ topic: 'room', cells: 1, states: [{ entityId: 0, key: 'late' }] });
	expect(m.listeners.size).toBe(0);
	expect(() => m.resolveEntityKey(0)).toThrow();
});

it('bounds churn and resync requests even across repeated catalog resets', () => {
	let now = 0;
	setRuntimeEnv({ clock: { monotonic: () => now } });
	const m = fixture();
	try {
		m.sync({ topic: 'room', cells: 1 });
		m.publish('__smoothcell:room#1,1', Array.from({ length: 65536 }, (_, i) => [i, String(i)]));
		m.publish('__smoothcell:room#1,1', [[65535, 'updated'], [65536, 'last']]);
		expect(m.resolveEntityKey(1)).toBe('1');
		expect(m.resolveEntityKey(65535)).toBe('updated');
		expect(m.resolveEntityKey(65536)).toBe('last');
		expect(() => m.resolveEntityKey(0)).toThrow();
		m.sync({ topic: 'room', cells: 1 });
		now = 999;
		expect(() => m.resolveEntityKey(1)).toThrow();
		expect(m.resync).toHaveBeenCalledOnce();
		now = 1000;
		expect(() => m.resolveEntityKey(2)).toThrow();
		expect(m.resync).toHaveBeenCalledTimes(2);
		m.destroy();
		now = 2000;
		expect(() => m.resolveEntityKey(3)).toThrow();
		expect(m.resync).toHaveBeenCalledTimes(2);
	} finally {
		m.destroy();
		resetRuntimeEnv();
	}
});

it.runIf(typeof smooth.OP_CELL_BATCH === 'number')('resolves shared cell batches on a live channel, including moves and resync', async () => {
	const { createTestServer } = await import('svelte-adapter-uws/testing');
	const { createSmoothChannel } = await import('svelte-adapter-uws/plugins/smooth/client');
	const { connect } = await import('svelte-adapter-uws/client');
	const { __events } = await import('../src/client.js');
	let ws, keys, channel, connection;
	const server = await createTestServer({ handler: { message(socket) { ws = socket; } } });
	const wait = check => vi.waitFor(check, { timeout: 5000, interval: 10 });
	try {
		connection = connect({ url: server.wsUrl });
		const catalog = [{ entityId: 0, key: 'first', state: { x: 1, y: 1 } }];
		let syncs = 0;
		keys = cellKeys(__events, () => channel.resync());
		channel = createSmoothChannel({
			mode: 'pull', initial: { x: 0, y: 0 }, apply: state => state,
			resolveEntityKey: keys.resolveEntityKey,
			transport: {
				sendCommand() {},
				async sync() {
					syncs++;
					const basis = { cells: 1, topic: 'room', t: Date.now(), states: catalog.slice(), you: 'self' };
					keys.sync(basis);
					return basis;
				}
			}
		});
		const sample = () => {
			const remote = new Map();
			channel.sample((key, x, y, state) => remote.set(key, state));
			return remote;
		};
		await wait(() => expect(sample().get('first')?.x).toBe(1));
		// The sync above is local. Wait for the client's hello to reach the
		// server before placing the socket in binary cell cohorts.
		connection.send({ ready: true });
		await wait(() => expect(ws).toBeDefined());
		const a = '__smoothcell:room#0,0', b = '__smoothcell:room#1,0';
		const { platform } = server;
		const wire = smooth.createCellWireCodec();
		platform.registerWireCodec(wire);
		for (const topic of [a, b]) expect(await platform.subscribe(ws, topic)).toBeNull();
		const batch = (topic, ...entries) => platform.publishWire(topic, 'cell-batch', { t: Date.now(), entries }, wire, { seq: false });
		const update = (entityId, x) => ({ entityId, data: { x, y: 0 } });
		const remove = entityId => ({ entityId, remove: true });
		platform.publish(a, 'entity-keys', { keys: [[2, 'new']] }, { seq: false });
		batch(a, update(0, 3), update(2, 4));
		await wait(() => expect(sample()).toEqual(new Map([['first', { x: 3, y: 0 }], ['new', { x: 4, y: 0 }]])));
		batch(b, update(2, 5));
		batch(a, remove(2), remove(0));
		await wait(() => expect(sample()).toEqual(new Map([['new', { x: 5, y: 0 }]])));
		batch(b, remove(2));
		await wait(() => expect(sample().size).toBe(0));
		catalog.splice(0, 1, { entityId: 7, key: 'recovered', state: { x: 6, y: 0 } });
		batch(a, update(7, 7));
		await wait(() => expect(sample()).toEqual(new Map([['recovered', { x: 6, y: 0 }]])));
		batch(a, update(7, 8));
		await wait(() => expect(sample()).toEqual(new Map([['recovered', { x: 8, y: 0 }]])));
		expect(syncs).toBe(2);
	} finally {
		channel?.destroy();
		keys?.destroy();
		connection?.close();
		await server.close();
	}
}, 20000);
