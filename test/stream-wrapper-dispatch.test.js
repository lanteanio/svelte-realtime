import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __register, __registerDerived, _activateDerived, close, handleRpc, live, pipe } from '../src/server.js';
import { _ownerClaimAwait, _presenceClaimAwait } from '../src/server/room-owner.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';

const wrappers = [
	['unwrapped', stream => stream],
	['scoped', stream => live.scoped(() => true, stream)],
	['gate', stream => live.gate(() => true, stream)],
	['pipe', stream => pipe(stream, { transformInit: value => value })],
	['breaker', stream => live.breaker({ breaker: { isOpen: () => false } }, stream)]
];

describe.each(wrappers)('%s stream metadata', (name, wrap) => {
	let platform, ws;
	let requestId = 0;
	const topic = 'wrapped-' + name;
	const path = 'wrapped/' + name;

	beforeEach(() => {
		platform = mockPlatform();
		ws = mockWs({ id: 'reader' });
	});

	afterEach(() => {
		close(ws, { platform });
		live.admission(null);
	});

	async function rpc(route, stream = false) {
		const id = String(++requestId);
		expect(handleRpc(ws, toArrayBuffer({ rpc: route, id, args: [], stream }), platform)).toBe(true);
		const reply = () => platform.sent.find(frame => frame.event === id && frame.data.attach !== true);
		await vi.waitFor(() => expect(reply()).toBeDefined());
		return reply().data;
	}

	it('reloads a subscribed stream when its source is published', async () => {
		let version = 0;
		const source = topic + '-source';
		__register(path, wrap(live.stream(topic, () => ++version, { merge: 'set', invalidateOn: source })));
		__register(path + '/change', live(ctx => ctx.publish(source, 'changed', null)));
		expect(await rpc(path, true)).toMatchObject({ ok: true, data: 1 });
		expect(await rpc(path + '/change')).toMatchObject({ ok: true });
		await vi.waitFor(() => expect(platform.published).toContainEqual(expect.objectContaining({ topic, event: 'refreshed', data: 2 })));
	});

	it('keeps the debounce interval of a derived stream with fixed sources', async () => {
		const source = topic + '-changes';
		const compute = vi.fn(() => 'updated');
		__registerDerived(path, wrap(live.derived([source], compute, { debounce: 40 })));
		_activateDerived(platform);
		vi.useFakeTimers();
		try {
			platform.publish(source, 'changed', 1);
			await vi.advanceTimersByTimeAsync(20);
			platform.publish(source, 'changed', 2);
			await vi.advanceTimersByTimeAsync(39);
			expect(compute).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(compute).toHaveBeenCalledTimes(1);
			expect(platform.published).toContainEqual(expect.objectContaining({ topic: path, event: 'set', data: 'updated' }));
		} finally {
			vi.useRealTimers();
		}
	});

	it('honors the declared class before calling the loader or joining the topic', async () => {
		platform.pressure = { reason: 'busy' };
		live.admission({ classes: { background: () => true } });
		const load = vi.fn(() => 'report');
		__register(path, wrap(live.stream(topic, load, { classOfService: 'background' })));
		expect(await rpc(path, true)).toMatchObject({ ok: false, code: 'OVERLOADED' });
		expect(load).not.toHaveBeenCalled();
		expect(ws.isSubscribed(topic)).toBe(false);
	});

	it('coalesces a publish to its local subscriber by the declared key', async () => {
		__register(path, wrap(live.stream(topic, () => null, { merge: 'set', coalesceBy: row => row.id })));
		__register(path + '/quote', live(ctx => ctx.publish(topic, 'set', { id: 'asset', price: 7 })));
		expect(await rpc(path, true)).toMatchObject({ ok: true });
		expect(await rpc(path + '/quote')).toMatchObject({ ok: true });
		expect(platform.coalesced).toContainEqual(expect.objectContaining({ ws, key: topic + '\0asset', data: { id: 'asset', price: 7 } }));
	});

	it('opens the owner and presence barriers for a room data subscriber', async () => {
		const room = live.room({
			topic: () => topic, topicArgs: 0, init: () => [],
			owner: true, presence: () => ({ name: 'reader' })
		});
		__register(path, wrap(room.__dataStream));
		expect(await rpc(path, true)).toMatchObject({ ok: true });
		expect(await _ownerClaimAwait(ws, topic)).toMatchObject({ key: 'reader' });
		expect(await _presenceClaimAwait(ws, topic)).toMatchObject({ key: 'reader', data: { name: 'reader' } });
	});

	it('keeps replay optional for a room owner stream on a single worker', async () => {
		const room = live.room({ topic: () => topic, topicArgs: 0, init: () => [], owner: true });
		const ownerTopic = topic + ':owner';
		__register(path, wrap(room.__ownerStream));
		__register(path + '/owner', live(ctx => ctx.publish(ownerTopic, 'set', { key: 'reader' })));
		const warn = vi.spyOn(console, 'warn');
		try {
			expect(await rpc(path, true)).toMatchObject({ ok: true, topic: ownerTopic });
			expect(await rpc(path + '/owner')).toMatchObject({ ok: true });
			expect(platform.published).toContainEqual(expect.objectContaining({ topic: ownerTopic, event: 'set' }));
			expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('the adapter exposes no `platform.replay`'));
		} finally {
			warn.mockRestore();
		}
	});

	it('seeds a fresh flag subscriber from the latest replayed value', async () => {
		const entries = [{ event: 'set', data: true, seq: 4 }];
		platform.replay = { since: async () => entries, seq: async () => 4 };
		__register(path, wrap(live.flag(topic, false)));
		expect(await rpc(path, true)).toMatchObject({ ok: true, replay: true, data: entries, seq: 4 });
	});
});
