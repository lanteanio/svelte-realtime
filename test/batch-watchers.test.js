import { afterEach, describe, expect, it, vi } from 'vitest';
import { live, __register, __registerEffect, _activateDerived, handleRpc, setBus } from '../src/server.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';
import { _registerEnumGate, _enumGates } from '../src/server/rooms-gate.js';

afterEach(() => setBus(null));

let n = 0;

/**
 * The adapter shape from 0.6.0-next.98: publish reports onCommit, and batch runs
 * entries through that built-in publish, reporting each to the entry and call hooks.
 */
function builtinBatchPlatform() {
	const platform = mockPlatform();
	const raw = platform.publish.bind(platform);
	const builtin = (topic, event, data, options) => {
		const hook = options == null ? undefined : options.onCommit;
		if (hook !== undefined && typeof hook !== 'function') throw new TypeError('publish options.onCommit must be a function');
		const result = raw(topic, event, data, options);
		if (hook) hook({ relayed: false, seq: null });
		return result;
	};
	platform.publish = builtin;
	platform.deliverReceived = () => true;
	platform.batch = (messages, options) => {
		const call = options == null ? undefined : options.onCommit;
		if (call !== undefined && typeof call !== 'function') throw new TypeError('batch options.onCommit must be a function');
		return messages.map((m, index) => builtin(m.topic, m.event, m.data, { ...m.options, onCommit: (commit) => {
			m.options?.onCommit?.(commit);
			call?.({ index, topic: m.topic, event: m.event, data: m.data, ...commit });
		} }));
	};
	return platform;
}

const publishOnlyBus = (relayed) => ({
	wrap(p) {
		const wrapped = Object.create(p);
		wrapped.publish = (topic, event, data, options) => { relayed.push(topic); return p.publish(topic, event, data, options); };
		return wrapped;
	}
});

it('keeps the original wrapping bus for observers across a nested publish and bus change', async () => {
	const topic = 'receipt:' + ++n;
	const seen = [];
	const logical = { count: 1 };
	const ticket = { toJSON: vi.fn(() => 'wire') };
	const transformed = { toJSON: vi.fn(() => 'other') };
	const platform = builtinBatchPlatform();
	const other = {
		wrap: p => ({ publish: (name, event, data, opts) => p.publish(name, event, transformed, opts) })
	};
	__registerEffect('receipt/nested' + n, live.effect([topic], (event, data) => { seen.push(data); }));
	setBus({
		ticket,
		resolvePublishData(data) { return data === this.ticket ? logical : data; },
		wrap: p => ({
			publish: (name, event, data, opts) => p.publish(name, event, ticket, opts),
			batch: (messages, options) => p.batch(messages.map(m => ({ ...m, data: ticket })), options)
		})
	});
	_activateDerived(platform);
	platform.batch([{ topic, event: 'set', data: logical }], { onCommit() {
		setBus(other);
		platform.publish(topic, 'set', 'nested');
	} });
	await vi.waitFor(() => expect(seen).toHaveLength(2));
	expect(seen[0]).toBe(transformed);
	expect(seen[1]).toBe(logical);
	expect(platform.published).toHaveLength(2);
	expect(platform.published[0].data).toBe(ticket);
	expect(platform.published[1].data).toBe(transformed);
	expect(ticket.toJSON).not.toHaveBeenCalled();
	expect(transformed.toJSON).not.toHaveBeenCalled();
});

it('uses logical rows for gated room deltas and leaves ordinary entries on the adapter path', async () => {
	const topic = 'receipt:rooms:' + ++n;
	const ws = { isSubscribed: t => t === topic };
	const received = [], seen = [], ordinary = [];
	const platform = builtinBatchPlatform();
	platform.forEachSubscriber = (key, visit) => visit(ws, { id: 'alice' });
	platform.send = (socket, key, event, row) => { received.push(row); return 1; };
	platform.publishBatched = messages => ordinary.push(...messages);
	const inputs = new WeakMap();
	const wrap = data => {
		const ticket = {};
		inputs.set(ticket, data);
		return ticket;
	};
	const entries = messages => messages.map(m => ({ ...m, data: wrap(m.data) }));
	setBus({
		resolvePublishData: value => inputs.get(value) ?? value,
		wrap: p => ({
			publish: (key, event, data, opts) => p.publish(key, event, wrap(data), opts),
			publishBatched: messages => p.publishBatched(entries(messages)),
			batch: messages => p.batch(entries(messages))
		})
	});
	__registerEffect('receipt/gate' + n, live.effect([topic], (event, row) => { seen.push(row); }));
	_registerEnumGate(topic, () => true);
	try {
		_activateDerived(platform);
		const rows = ['one', 'two', 'three'].map(id => ({ topic: 'room:' + id, args: [id], count: 1 }));
		platform.publish(topic, 'created', rows[0]);
		platform.publishBatched([{ topic, event: 'created', data: rows[1] }, { topic: 'public', event: 'set', data: 4 }]);
		platform.batch([{ topic, event: 'created', data: rows[2] }]);
		await vi.waitFor(() => expect(seen).toHaveLength(3));
		rows.forEach((row, i) => expect(seen[i]).toBe(row));
		expect(received).toEqual(rows);
		expect(ordinary).toHaveLength(1);
		expect(inputs.get(ordinary[0].data)).toBe(4);
		expect(platform.published).toHaveLength(0);
	} finally { _enumGates.delete(topic); }
});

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
	setBus(publishOnlyBus(relayed));
	const platform = builtinBatchPlatform();
	_activateDerived(platform);
	const a = 'batchwatch:relay-a' + ++n;
	const b = 'batchwatch:relay-b' + n;
	await batchFromRpc(platform, [{ topic: a, event: 'set', data: 1 }, { topic: b, event: 'set', data: 2 }]);
	expect(relayed).toEqual([a, b]);
	expect(platform.published.filter((p) => p.topic === a || p.topic === b).map((p) => p.topic)).toEqual([a, b]);
});

describe('call-level batch commit reports on the per-entry paths', () => {
	const entries = (prefix) => [0, 1, 2].map((i) => ({ topic: prefix + i, event: 'set', data: i }));
	const cases = [
		['enumeration gates active', () => { _registerEnumGate('batchwatch:gate', () => true); }],
		['a bus that wraps only publish', () => { setBus(publishOnlyBus([])); }]
	];
	afterEach(() => { _enumGates.delete('batchwatch:gate'); });
	it.each(cases)('reports every committed entry once, in order, with %s', (_, arrange) => {
		arrange();
		const platform = builtinBatchPlatform();
		_activateDerived(platform);
		const prefix = 'batchwatch:commit' + ++n + ':';
		const reports = [];
		const own = [];
		const list = entries(prefix).map((m, i) => ({ ...m, options: { onCommit: () => own.push(i) } }));
		platform.batch(list, { onCommit: (report) => reports.push([report.index, report.topic, report.data]) });
		expect(own).toEqual([0, 1, 2]);
		expect(reports).toEqual([[0, prefix + 0, 0], [1, prefix + 1, 1], [2, prefix + 2, 2]]);
	});
	it.each(cases)('refuses a call-level onCommit that is not a function with %s', (_, arrange) => {
		arrange();
		const platform = builtinBatchPlatform();
		_activateDerived(platform);
		expect(() => platform.batch(entries('batchwatch:bad' + ++n + ':'), { onCommit: 'nope' })).toThrow(new TypeError('batch options.onCommit must be a function'));
	});
	it('rethrows several callback errors as one AggregateError after every entry reported', () => {
		_registerEnumGate('batchwatch:gate', () => true);
		const platform = builtinBatchPlatform();
		_activateDerived(platform);
		const reported = [];
		const run = () => platform.batch(entries('batchwatch:err' + ++n + ':'), { onCommit: (r) => { reported.push(r.index); throw new Error('report ' + r.index); } });
		expect(run).toThrow(AggregateError);
		expect(reported).toEqual([0, 1, 2]);
	});
});

it('relays and watches a publish made inside an entry onCommit while a batch runs', async () => {
	const relayed = [];
	setBus({
		wrap(p) {
			const wrapped = Object.create(p);
			wrapped.publish = (topic, event, data, options) => { relayed.push(topic); return p.publish(topic, event, data, options); };
			wrapped.batch = (messages, options) => { for (const m of messages) relayed.push(m.topic); return p.batch(messages, options); };
			return wrapped;
		}
	});
	const inner = 'batchwatch:inner' + ++n;
	const seen = [];
	__registerEffect('batchwatch/inner' + n, live.effect([inner], (event, data) => { seen.push(data); }));
	const platform = builtinBatchPlatform();
	_activateDerived(platform);
	const outer = 'batchwatch:outer' + n;
	platform.batch([{ topic: outer, event: 'set', data: 1, options: { onCommit: () => platform.publish(inner, 'set', 'from-commit') } }]);
	expect(relayed).toEqual([outer, inner]);
	await vi.waitFor(() => expect(seen).toEqual(['from-commit']));
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(seen).toEqual(['from-commit']);
});
