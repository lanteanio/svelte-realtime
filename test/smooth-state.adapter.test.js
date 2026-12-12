import { afterEach, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import * as smooth from 'svelte-adapter-uws/plugins/smooth';
import { __register, live, realtime, onError, _setSmoothRuntime, _resetSmooth } from '../src/server.js';
import { _smoothRecord } from '../src/server/smooth.js';
import { mockPlatform } from './helpers/mock-platform.js';

const schema = typeof smooth.ACK_SUB_BINARY === 'number';
const codecUrl = new URL('./codec.js', import.meta.resolve('svelte-adapter-uws/plugins/smooth'));
const { SmoothEncodeDict, SmoothDecodeDict, decodeSmooth } = await import(codecUrl.href);
let server, conn;
const channels = [];

afterEach(async () => {
	for (const c of channels.splice(0)) c.destroy();
	conn?.close();
	await server?.close();
	_resetSmooth();
	_setSmoothRuntime(null);
	onError(null);
});

it('validates the state encoder at declaration', () => {
	expect(() => live.smooth({ topic: 'zone', initial: {}, apply: () => ({}), encodeBinary: 1 })).toThrow(/encodeBinary/);
});

it('keeps two samples of delay with aligned defaults and explicitly staggered 20 Hz motion', async () => {
	const { connect } = await import('svelte-adapter-uws/client');
	const { createSmoothChannel } = await import('svelte-adapter-uws/plugins/smooth/client');
	let peer;
	server = await createTestServer({ handler: { open(ws) { peer = ws; } } });
	conn = connect({ url: server.wsUrl });
	const start = Date.now();
	for (const topic of ['aligned', 'automatic', 'fixed']) {
		const spread = topic !== 'aligned';
		const ch = createSmoothChannel({
			apply: state => state, initial: {},
			...(topic === 'fixed' && { interpolationMs: 100 }),
			transport: {
				sendCommand() {},
				async sync() { return { topic, t: start, you: 'viewer', ack: 0, states: [] }; }
			}
		});
		channels.push(ch);
		let received = false;
		ch.onEvent(() => { received = true; });
		await expect.poll(() => ch.self).toBe('viewer');
		const send = (event, data, t) => peer.send(JSON.stringify({ topic: smooth.SMOOTH_TOPIC_PREFIX + topic, event, data, t }));
		for (let i = 0; i < 90; i++) {
			const stamp = start + (spread ? Math.round(i * 1000 / 60) : Math.floor(i / 3) * 50);
			send('update', { key: 'p' + i % 3, data: { x: i, y: 1 } }, stamp);
		}
		send('event', { key: 'done', type: 'done', id: 1 }, start + 1500);
		await expect.poll(() => received).toBe(true);
		expect(ch.stats().remoteCount).toBe(3);
		if (topic === 'automatic') expect(ch.delay).toBeLessThan(50);
		else expect(ch.delay).toBeGreaterThanOrEqual(100);
	}
});

function record(encodeBinary) {
	return _smoothRecord('test', {
		apply: (s) => s, initial: {}, tickMs: 50, encodeBinary,
		interest: { cells: true, radius: 5, position: () => null }
	}, mockPlatform(), smooth);
}

it.runIf(schema)('keeps ack stamps and command ids independent across all state representations', () => {
	const rec = record((s) => s.pair ? Uint8Array.from(s.pair) : null);
	const enc = new SmoothEncodeDict(() => 65538);
	const dec = new SmoothDecodeDict({ decodeBinary: (bytes) => ({ pair: [...bytes] }) });
	let deep = 1;
	for (let i = 0; i < 70; i++) deep = [deep];
	const cases = [
		[{ x: 1, y: 2, hp: 3 }, smooth.ACK_SUB_DELTA],
		[{ x: 1.5, y: 2, hp: 3 }, smooth.ACK_SUB_DELTA],
		[{ pair: [90, 149] }, smooth.ACK_SUB_BINARY],
		[{ x: 7, y: 9 }, smooth.ACK_SUB_XY],
		[[1, 2, 'blue'], smooth.ACK_SUB_VALUE],
		[deep, smooth.ACK_SUB_JSON],
		[{ x: Math.fround(0.13), y: 2, hp: 4 }, smooth.ACK_SUB_DELTA],
		[{ x: Math.fround(0.14), y: 2, hp: 4 }, smooth.ACK_SUB_DELTA]
	];
	for (const [i, [state, form]] of cases.entries()) {
		const data = { state, id: i + 1, t: i ? 65537 + i : 65534 };
		const bytes = rec.codec.encode('ack', data, enc);
		expect(bytes[1] >>> 2).toBe(form);
		if (i) expect(bytes[1] & 3).toBe(smooth.ACK_FLAG_T_DELTA | smooth.ACK_FLAG_ID_DELTA);
		expect(decodeSmooth(bytes, dec, 1)).toEqual({ event: 'ack', data });
	}
});

it.runIf(schema)('keeps individual application bytes when staging updates from a reused buffer', () => {
	const buf = new Uint8Array(1);
	const rec = record((value) => { buf[0] = value; return buf; });
	const updates = [10, 20, 30].map((data, i) => ({ key: String(i), data }));
	const bytes = rec.codec.encode('update-batch', { updates }, new SmoothEncodeDict(() => 200));
	const decodeBinary = ([value]) => value;
	const frame = decodeSmooth(bytes, new SmoothDecodeDict({ decodeBinary }), 1);
	expect(frame.data.updates).toEqual(updates);
	const cell = rec.cells.codec.encode('cell-batch', { t: 200, entries: updates });
	const batch = smooth.decodeCell(cell, 1, { decodeBinary, refEpochMs: 200 });
	expect(batch.data.entries).toEqual(updates.map((u) => ({ event: 'update', ...u })));
});

it.runIf(schema)('isolates two channels, reports a failed encoder and recovers after a decoder throws', async () => {
	const errors = [];
	onError((topic, error) => errors.push([topic, error.message]));
	server = await createTestServer({ handler: realtime() });
	_setSmoothRuntime(smooth);
	const { connect } = await import('svelte-adapter-uws/client');
	const { __rpc } = await import('../src/client.js');
	const { createSmoothChannel } = await import('svelte-adapter-uws/plugins/smooth/client');
	conn = connect({ url: server.wsUrl });
	const decoded = [];
	const ready = [];
	for (const tag of [1, 2]) {
		const topic = 'zone' + tag;
		const shape = live.smooth({
			topic, initial: { score: 0 }, apply: (_, score) => ({ score }), tickMs: 16,
			encodeBinary(packed) {
				if (packed === 8) throw new Error('encode failed');
				return Uint8Array.of(tag, packed);
			},
			wire: { state: { pack: s => s.score, unpack: score => ({ score }) } }
		});
		const sync = topic + '/__smooth/sync';
		const command = topic + '/__smooth/command';
		__register(sync, shape.__smoothSync, topic);
		__register(command, shape.__smoothCommand, topic);
		const calls = __rpc(command);
		channels.push(createSmoothChannel({
			initial: { score: 0 }, apply: s => s, mode: 'pull',
			wire: { state: { pack: s => s.score, unpack: score => ({ score }) } },
			decodeBinary([from, value]) {
				decoded.push([tag, from, value]);
				if (value === 7) throw new Error('decode failed');
				return value;
			},
			transport: {
				sync: async () => { const basis = await __rpc(sync)(); ready.push(topic); return basis; },
				sendCommand: (batch) => calls.fireAndForget(batch)
			}
		}));
	}
	await vi.waitFor(() => expect(ready).toHaveLength(2), { timeout: 5000 });
	async function send(c, value, check) {
		c.command(value);
		await vi.waitFor(() => check(c.sample().local.state.score), { timeout: 3000 });
	}
	await send(channels[0], 7, () => expect(decoded).toContainEqual([1, 1, 7]));
	await send(channels[1], 6, score => expect(score).toBe(6));
	await send(channels[0], 8, score => expect(score).toBe(8));
	await send(channels[0], 9, score => expect(score).toBe(9));
	expect(decoded).toContainEqual([2, 2, 6]);
	expect(decoded).toContainEqual([1, 1, 9]);
	expect(errors).toContainEqual(['zone1', 'encode failed']);
}, 20000);
