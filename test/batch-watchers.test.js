import { afterEach, expect, it, vi } from 'vitest';
import { live, __register, __registerEffect, _activateDerived, handleRpc, setBus } from '../src/server.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';

afterEach(() => setBus(null));

let n = 0;

/** A platform whose batch publishes through its own built-in publish instead of platform.publish. */
function builtinBatchPlatform() {
	const platform = mockPlatform();
	const builtin = platform.publish.bind(platform);
	platform.batch = (messages) => messages.map((m) => builtin(m.topic, m.event, m.data, m.options));
	return platform;
}

/** Run ctx.batch(entries) from an RPC on the given platform. */
async function batchFromRpc(platform, entries) {
	const path = 'batchwatch' + ++n + '/send';
	__register(path, live(async (ctx) => { ctx.batch(entries); return true; }));
	await handleRpc(mockWs({ id: 'u1' }), toArrayBuffer({ rpc: path, id: 'r' + n, args: [] }), platform);
	await new Promise((resolve) => setTimeout(resolve, 0));
}

it.each([
	['a built-in batch', builtinBatchPlatform],
	['a batch that calls platform.publish', mockPlatform]
])('fires reactive watchers once for each ctx.batch entry with %s', async (_, make) => {
	const topic = 'batchwatch:src' + ++n;
	const seen = [];
	__registerEffect('batchwatch/effect' + n, live.effect([topic], (event, data) => { seen.push(data.i); }));
	const platform = make();
	_activateDerived(platform);
	await batchFromRpc(platform, [{ topic, event: 'set', data: { i: 1 } }, { topic, event: 'set', data: { i: 2 } }]);
	await vi.waitFor(() => expect(seen).toEqual([1, 2]));
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(seen).toEqual([1, 2]);
	expect(platform.published.filter((p) => p.topic === topic)).toHaveLength(2);
});

it('relays ctx.batch entries through a bus that wraps only publish, delivering each locally once', async () => {
	const relayed = [];
	setBus({
		wrap(p) {
			const wrapped = Object.create(p);
			wrapped.publish = (topic, event, data, options) => { relayed.push(topic); return p.publish(topic, event, data, options); };
			return wrapped;
		}
	});
	const platform = builtinBatchPlatform();
	_activateDerived(platform);
	const a = 'batchwatch:relay-a' + ++n;
	const b = 'batchwatch:relay-b' + n;
	await batchFromRpc(platform, [{ topic: a, event: 'set', data: 1 }, { topic: b, event: 'set', data: 2 }]);
	expect(relayed).toEqual([a, b]);
	expect(platform.published.filter((p) => p.topic === a || p.topic === b).map((p) => p.topic)).toEqual([a, b]);
});
