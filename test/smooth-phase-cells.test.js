import { afterEach, expect, it, vi } from 'vitest';
import * as smooth from 'svelte-adapter-uws/plugins/smooth';
import { _resetSmooth, _setSmoothRuntime, live } from '../src/server.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/shared/runtime.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';

afterEach(() => {
	_resetSmooth();
	_setSmoothRuntime(null);
	resetRuntimeEnv();
	vi.useRealTimers();
});

function arena(onTick) {
	vi.useFakeTimers();
	setRuntimeEnv({ clock: { monotonic: () => Date.now() } });
	_setSmoothRuntime(smooth);
	const platform = mockPlatform();
	const players = [];
	// Observe membership at publication time. A subscription added in a later
	// phase does not retroactively receive the last update of a stationary peer.
	platform.publishWire = (topic, event, data) => {
		const entries = event === 'cell-batch' ? data.entries : [data];
		for (const { ws, frames } of players) {
			if (!ws.isSubscribed(topic)) continue;
			for (const entry of entries) {
				const kind = event === 'cell-batch' ? (entry.remove ? 'remove' : 'update') : event;
				frames.push({ key: entry.key, event: kind, x: entry.data?.x });
			}
		}
		return true;
	};
	const room = live.smooth({
		topic: 'arena', tickMs: 20, broadcastHz: 1000 / 60, stagger: true,
		interest: { cells: true, radius: 2, cell: 10, position: state => state },
		initial: key => ({ x: key.startsWith('far') ? 105 : 5, y: 5 }),
		apply: (_, cmd) => cmd, onTick
	});
	async function join(id) {
		const ws = mockWs({ id });
		const ctx = { ws, platform, user: ws.getUserData() };
		const { states } = await room.__smoothSync(ctx);
		const player = { ctx, ws, states, frames: [] };
		players.push(player);
		return player;
	}
	const tick = () => vi.advanceTimersByTimeAsync(20);
	async function move(id, group, x) {
		for (const player of group) {
			await room.__smoothCommand(player.ctx, [{ id, cmd: { x, y: 5 } }]);
		}
	}
	return { join, tick, move };
}

it('restores a reversed move in later join snapshots after another phase publishes', async () => {
	const { join, tick, move } = arena();
	const a = await join('a'), b = await join('b'), c = await join('c');
	for (let id = 1; id <= 6; id++) {
		await move(id, [a], id === 4 ? 105 : 5);
		await move(id, [b, c], 5);
		await tick();
		if (id === 4) {
			const preview = await join('far-preview');
			expect(preview.states).toContainEqual(expect.objectContaining({ key: 'a', state: { x: 105, y: 5 } }));
		}
	}
	await tick();
	const near = await join('near');
	const far = await join('far');
	expect(near.states.map(s => s.key)).toContain('a');
	expect(far.states.map(s => s.key)).not.toContain('a');
});

it('delivers the final peer position when two players cross cells together then stop', async () => {
	const { join, tick, move } = arena();
	const a = await join('a'), b = await join('b');
	for (let id = 1; id <= 4; id++) {
		await move(id, [a, b], id === 4 ? 105 : 5);
		await tick();
	}
	await tick();
	expect(a.frames.filter(frame => frame.key === 'b').at(-1)).toMatchObject({ event: 'update', x: 105 });
	expect(b.frames.filter(frame => frame.key === 'a').at(-1)).toMatchObject({ event: 'update', x: 105 });
	// Grouped adapters flush after both subscriptions move. Legacy adapters
	// publish A's frame before B follows, even with aligned broadcasts.
	if (smooth.CELL_BATCH_MAX) {
		expect(b.frames.filter(frame => frame.key === 'a').at(-1)).toMatchObject({ event: 'update', x: 105 });
	}
});

it('removes a server entity for a viewer who joined between its cell change and departure', async () => {
	let step = 0;
	const { join, tick } = arena(world => {
		step++;
		if (step === 1) world.ensure('npc', { x: 5, y: 5 });
		if (step === 4) world.set('npc', { x: 105, y: 5 });
		if (step === 5) world.remove('npc');
		return step < 6;
	});
	await join('near');
	for (let i = 0; i < 4; i++) await tick();
	const viewer = await join('far-viewer');
	expect(viewer.states.map(s => s.key)).toContain('npc');
	await tick();
	await tick();
	expect(viewer.frames.filter(frame => frame.key === 'npc').map(frame => frame.event)).toEqual(['remove']);
});
