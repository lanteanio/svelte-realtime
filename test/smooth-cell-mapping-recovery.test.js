import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as smooth from 'svelte-adapter-uws/plugins/smooth';
import { _resetSmooth, _setSmoothRuntime, close, live } from '../src/server.js';
import { cellKeys } from '../src/client/smooth-cell-keys.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/shared/runtime.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';

const tickMs = 50;

// Keep native encoding and decoding on either side of a controllable
// publication result. Decode on delivery so a late assignment cannot help.
async function join(topic = '__smoothcell:arena#0,0', coordinator) {
	vi.useFakeTimers();
	setRuntimeEnv({ clock: { monotonic: () => Date.now() } });
	_setSmoothRuntime(smooth);
	const platform = mockPlatform();
	if (coordinator) platform.smooth = coordinator;
	const ws = mockWs({ id: 'alice' });
	const ctx = { ws, platform, user: ws.getUserData() };
	const resync = vi.fn();
	let receive, change;
	const keys = cellKeys({
		subscribe(fn) { receive = fn; return () => { receive = undefined; }; }
	}, resync);
	onTestFinished(() => keys.destroy());
	const accept = vi.fn(() => true);
	const frames = [];
	platform.publish = (name, event, data) => {
		if (name !== topic || event !== 'entity-keys' || !ws.isSubscribed(name)) return true;
		if (!accept(data.keys)) return false;
		receive({ topic: name, event, data });
		return true;
	};
	platform.publishWire = (name, event, data, codec) => {
		if (name === topic && ws.isSubscribed(name)) {
			frames.push(smooth.decodeCell(codec.encode(event, data), 1, {
				refEpochMs: Date.now(), resolveEntityKey: keys.resolveEntityKey
			}));
		}
		return true;
	};
	const room = live.smooth({
		topic: 'arena', tickMs, initial: { x: 5, y: 5 }, apply: state => state,
		interest: { cells: true, radius: 2, cell: 10, position: state => state },
		onTick(world) { change?.(world); return true; }
	});
	async function sync() {
		const basis = await room.__smoothSync(ctx);
		keys.sync(basis);
		return basis;
	}
	function tick(fn) {
		change = fn;
		frames.length = 0;
		vi.advanceTimersByTime(tickMs);
		return frames[0];
	}
	await sync();
	if (!coordinator) tick(); // Flush the joiner's announcement before measuring peer changes.
	accept.mockClear();
	return { accept, tick, sync, resync, ws, frames, topic, room, platform, center: point => room.__smoothCenter(ctx, point) };
}

describe.runIf(typeof smooth.createEntityIdRegistry === 'function')('Smooth cell mapping recovery', () => {
	afterEach(() => {
		_resetSmooth();
		_setSmoothRuntime(null);
		resetRuntimeEnv();
		vi.useRealTimers();
	});

	it('reannounces an entity retained by subscription hysteresis but omitted from a fresh catalog', async () => {
		const { tick, sync, center, ws, topic, resync } = await join();
		const first = tick(w => w.ensure('bob', { x: 5, y: 5 }));
		expect(first.data.entityId).toBeTypeOf('number');
		await center({ x: 15, y: 5 });
		const basis = await sync();
		expect(basis.states.map(s => s.key)).toEqual(['alice']);
		expect(ws.isSubscribed(topic)).toBe(true);
		const next = tick(w => w.set('bob', { x: 6, y: 5 }));
		expect(resync).not.toHaveBeenCalled();
		expect(next.data).toMatchObject({ key: 'bob', entityId: first.data.entityId, data: { x: 6, y: 5 } });
	});

	it('keeps a departure final when a socket closes during the mapping publication', async () => {
		const { tick, room, platform, frames, resync } = await join();
		const bob = mockWs({ id: 'bob' });
		await room.__smoothSync({ ws: bob, platform, user: bob.getUserData() });
		const publish = platform.publish;
		platform.publish = (topic, event, data) => {
			const sent = publish(topic, event, data);
			if (event === 'entity-keys') {
				platform.publish = publish;
				close(bob, { platform, subscriptions: bob.getTopics() });
			}
			return sent;
		};
		tick(w => w.ensure('carol', { x: 5, y: 5 }));
		const changes = frames.flatMap(f => f.event === 'cell-batch' ? f.data.entries : [{ event: f.event, key: f.data.key }]);
		expect(changes.some(e => e.key === 'carol' && e.event === 'update')).toBe(true);
		expect(changes.filter(e => e.key === 'bob').at(-1)?.event).toBe('remove');
		expect(resync).not.toHaveBeenCalled();
	});

	it('moves a local subscriber into a new cell before delivering the peers in the same relayed batch', async () => {
		let handlers;
		const { ws, topic, frames, resync } = await join('__smoothcell:arena#3,0', {
			ownershipVersion: 1, instanceId: 'edge',
			acquireOwner: async () => null, renewOwner: async () => null, releaseOwner() {},
			onMessage(callbacks) { handlers = callbacks; },
			requestSync(name, key, origin, corr) {
				const states = [{ key, state: { x: 5, y: 5 }, entityId: 0 }];
				Promise.resolve().then(() => handlers.onSyncReply(name, corr, { ack: 0, states }, '1'));
			}
		});
		expect(ws.isSubscribed(topic)).toBe(false);
		const entries = [
			{ key: 'alice', entityId: 0, data: { x: 35, y: 5 } },
			{ key: 'newcomer', entityId: 1, data: { x: 36, y: 5 } }
		];
		handlers.onBroadcast(topic, 'cell-batch', { t: Date.now(), entries }, undefined, 1, 'owner', '1');
		expect(ws.isSubscribed(topic)).toBe(true);
		expect(frames).toHaveLength(1);
		expect(frames[0].data.entries).toMatchObject(entries);
		expect(resync).not.toHaveBeenCalled();
	});

	it.each([{ names: ['bob'] }, { names: ['bob', 'carol'] }])('uses string keys on refusal and retries the assignment for $names', async ({ names }) => {
		const { accept, tick, resync } = await join();
		accept.mockReturnValueOnce(false);
		const entries = frame => {
			expect(frame?.event).toBe(names.length === 1 ? 'update' : 'cell-batch');
			return names.length === 1 ? [frame.data] : frame.data.entries;
		};
		const first = entries(tick(w => names.forEach(key => w.ensure(key, { x: 5, y: 5 }))));
		expect(accept).toHaveBeenCalledTimes(1);
		expect(first.map(e => e.key)).toEqual(names);
		for (const e of first) expect(e.entityId).toBeUndefined();
		const next = entries(tick(w => names.forEach(key => w.set(key, { x: 6, y: 5 }))));
		expect(accept).toHaveBeenCalledTimes(2);
		expect(next.map(e => [e.entityId, e.key])).toEqual(accept.mock.calls[0][0]);
		expect(resync).not.toHaveBeenCalled();
	});
});
