import { afterAll, beforeAll, expect, it } from 'vitest';
import { get } from 'svelte/store';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { connect } from 'svelte-adapter-uws/client';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { live, pipe, publish, realtime, __register, _prepareHmr, _resetLifecycle } from '../src/server.js';
import { __stream, simulateOffline, resumeOnline } from '../src/client.js';

let server, conn, stop;
const replies = new Map();
const poll = read => expect.poll(read, { timeout: 3000, interval: 10 });
let serial = 0;

beforeAll(async () => {
	_resetLifecycle();
	server = await createTestServer({ handler: realtime() });
	server.platform.replay = createReplay({ size: 10 });
	conn = connect({ url: server.wsUrl });
	stop = conn.on('__rpc').subscribe(frame => {
		if (frame && !frame.data.attach) replies.set(frame.event, frame.data);
	});
});

afterAll(async () => {
	stop?.();
	conn?.close();
	await server?.close();
	_prepareHmr();
});

async function subscribe(rpc, cursor) {
	await poll(() => get(conn.status)).toBe('open');
	const id = 'resume-' + ++serial;
	conn.send({ rpc, id, stream: true, args: [], ...cursor });
	await poll(() => replies.has(id)).toBe(true);
	const reply = replies.get(id);
	expect(reply.ok).toBe(true);
	return reply;
}

const row = id => ({ record_id: id, name: 'User ' + id, salary: 500, address: 'private' });
const visible = id => ({ id, name: 'User ' + id });
const transform = ({ record_id, name, address }) => ({ id: record_id, name, email: address });
const omit = ({ email, _deleted, ...fields }) => Object.freeze(fields);
const piiRedact = data => Array.isArray(data) ? Object.freeze(data.map(omit)) : omit(data);

it.each([
	['diff', false], ['fromSeq', false], ['diff', true], ['fromSeq', true]
])('delta.%s projects inserts and deletions like the loader and live events (redaction: %s)', async (mode, redact) => {
	const topic = 'projected-' + mode + '-' + redact;
	const rpc = 'projection/' + mode + redact;
	let version = 1;
	const delta = mode === 'diff' ? {
		version: () => version,
		diff: () => [row(3), { ...row(1), _deleted: true }]
	} : {
		fromSeq: () => [
			{ event: 'created', data: row(3), seq: 2 },
			{ event: 'deleted', data: row(1), seq: 3 }
		]
	};
	const projection = redact ? { transform, piiRedact } : { transform: ({ record_id, name }) => ({ id: record_id, name }) };
	__register(rpc, live.public(live.stream(topic, () => [row(1)], { ...projection, delta })));
	const store = __stream(rpc, { merge: 'crud', key: 'id' });
	try {
		await store.attach();
		expect(store.current).toEqual([visible(1)]);
		publish(topic, 'created', row(2), { seq: 1 });
		await poll(() => store.current).toEqual([visible(1), visible(2)]);

		simulateOffline();
		version++;
		resumeOnline();
		await poll(() => store.current).toEqual([visible(2), visible(3)]);

		// A deleted row is still on the wire even though the store discards it.
		const reply = await subscribe(rpc, mode === 'diff' ? { version: 1 } : { seq: 0 });
		if (mode === 'diff') {
			expect(reply.delta).toBe(true);
			expect(reply.data).toEqual([visible(3), { ...visible(1), _deleted: true }]);
		} else {
			expect(reply).toMatchObject({ fromSeq: true, seq: 3 });
			expect(reply.data).toEqual([
				{ event: 'created', data: visible(3), seq: 2 },
				{ event: 'deleted', data: visible(1), seq: 3 }
			]);
		}
	} finally { store.detach(); }
});

it('redacts each log payload even without a transform and leaves the cursor intact', async () => {
	const data = { id: 1, email: 'private' };
	__register('projection/log', live.public(live.stream('projected-log', () => [], {
		piiRedact, delta: { fromSeq: () => [{ event: 'updated', data, seq: 7 }] }
	})));
	const reply = await subscribe('projection/log', { seq: 0 });
	expect(reply.data).toEqual([{ event: 'updated', data: { id: 1 }, seq: 7 }]);
	expect(reply.seq).toBe(7);
});

it('projects list and empty log payloads exactly like the live events they repeat', async () => {
	const topic = 'projected-shapes';
	const options = { transform, piiRedact, replay: true };
	const payloads = [[row(1), row(2)], null];
	__register('projection/shapes-live', live.public(live.stream(topic, () => [], options)));
	__register('projection/shapes-log', live.public(live.stream(topic + '-log', () => [], {
		transform, piiRedact, delta: { fromSeq: () => payloads.map((data, i) => ({ event: 'set', data, seq: i + 1 })) }
	})));
	const { seq, epoch } = await subscribe('projection/shapes-live');
	for (const data of payloads) publish(topic, 'set', data);
	const published = (await subscribe('projection/shapes-live', { seq, epoch })).data.map(item => item.data);
	expect(published).toEqual([[visible(1), visible(2)], null]);

	const reply = await subscribe('projection/shapes-log', { seq: 0 });
	expect(reply.fromSeq).toBe(true);
	expect(reply.data.map(item => item.data)).toEqual(published);
});

it.each(['transform', 'piiRedact'])('reloads the entire snapshot if %s throws on a delta row', async policy => {
	const rpc = 'projection/fail' + policy;
	const reads = [];
	const reject = data => {
		if ([].concat(data).some(item => item.name === 'User 3')) throw new Error('Rejected row');
		return policy === 'transform' ? transform(data) : piiRedact(data);
	};
	__register(rpc, live.public(live.stream('reject-' + policy, () => [row(1)], {
		transform, piiRedact, [policy]: reject,
		delta: {
			version: () => 2,
			diff: () => [row(2), row(3)],
			fromSeq: since => {
				reads.push(since);
				return [{ event: 'created', data: row(2), seq: 1 }, { event: 'created', data: row(3), seq: 2 }];
			}
		}
	})));
	for (const cursor of [{ version: 1, seq: 0 }, { seq: 0 }]) {
		const reply = await subscribe(rpc, cursor);
		expect(reply.delta).toBeUndefined();
		expect(reply.replay).not.toBe(true);
		expect(reply.data).toEqual([visible(1)]);
	}
	expect(reads).toEqual([0]);
});

it('replays the already projected buffer without projecting the event again', async () => {
	let redactions = 0;
	__register('projection/buffer', live.public(live.stream('projected-buffer', () => [], {
		transform, piiRedact: data => { redactions++; return piiRedact(data); },
		replay: true, delta: { fromSeq: () => [] }
	})));
	await subscribe('projection/buffer');
	publish('projected-buffer', 'created', row(1), { seq: 1 });
	const reply = await subscribe('projection/buffer', { seq: 0, applicationSeq: true });
	expect(reply.replay).toBe(true);
	expect(reply.fromSeq).toBeUndefined();
	expect(reply.data).toMatchObject([{ event: 'created', data: visible(1), seq: 1 }]);
	expect(reply.data[0].data).toEqual(visible(1));
	expect(redactions).toBe(2); // Initial load and publish.
});

it.each(['reverse', 'splice'])('reloads when a redactor changes the diff with %s', async method => {
	const rpc = 'projection/' + method;
	__register(rpc, live.public(live.stream('changed-' + method, () => [{ sku: 2 }], {
		key: 'sku',
		piiRedact: items => {
			if (items.length > 1) items[method](0, 1);
			return items;
		},
		delta: { version: () => 2, diff: () => [{ sku: 1, _deleted: true }, { sku: 2 }] }
	})));
	const reply = await subscribe(rpc, { version: 1 });
	expect(reply.data).toEqual([{ sku: 2 }]);
	expect(reply.delta).toBeUndefined();
});

it.each(['class', 'object', 'list'])('keeps the %s serializer intact when a diff removes a row', async kind => {
	const rpc = 'projection/serializer-' + kind;
	class Item {
		constructor(id) { this.id = id; this.salary = 500; }
		toJSON() { return { id: this.id }; }
	}
	__register(rpc, live.public(live.stream('serializer-' + kind, () => [{ id: 2 }], {
		transform: ({ id }) => kind === 'class' ? new Item(id) : kind === 'object'
			? { id, salary: 500, toJSON: Item.prototype.toJSON } : { id, salary: 500 },
		piiRedact: items => kind === 'list' ? Object.assign(items, {
			toJSON() { return this.map(({ id }) => ({ id })); }
		}) : items,
		delta: { version: () => 2, diff: () => [{ id: 1, _deleted: true }] }
	})));
	const reply = await subscribe(rpc, { version: 1 });
	expect(reply.data).toEqual([{ id: 2 }]);
	expect(reply.delta).toBeUndefined();
});

it.each(['diff', 'log', 'buffer', 'numbered', 'trimmed'])('a piped version change reloads the full list with %s recovery', async mode => {
	const replay = !['diff', 'log'].includes(mode);
	const hasLog = mode !== 'buffer';
	const topic = 'piped-' + mode;
	const rpc = 'projection/pipe-' + mode;
	server.platform.replay = createReplay({ size: mode === 'trimmed' ? 1 : 10 });
	let diffs = 0;
	let reads = 0;
	let unavailable = false;
	const rows = [{ id: 1 }, { id: 2 }];
	const feed = pipe(
		live.stream(topic, () => rows, {
			replay,
			delta: {
				version: () => {
					if (unavailable) throw new Error('Version unavailable');
					return rows.length;
				},
				diff: mode === 'log' ? undefined : since => { diffs++; return rows.slice(since); },
				fromSeq: hasLog ? since => {
					reads++;
					return rows.slice(since).map(data => ({ event: 'created', data, seq: data.id }));
				} : undefined
			}
		}),
		pipe.filter((_ctx, item) => !item.dismissed),
		pipe.sort('id', 'desc'),
		pipe.limit(2),
		pipe.join('id', async id => 'User ' + id, 'name')
	);
	__register(rpc, live.public(live.gate(() => true, feed)));
	const send = item => publish(topic, 'created', item, hasLog ? { seq: item.id } : {});
	if (replay) {
		await subscribe(rpc);
		rows.forEach(send);
	}
	const first = await subscribe(rpc);
	expect(first.data).toEqual([visible(2), visible(1)]);
	const cursor = hasLog ? { seq: 2, applicationSeq: true } : { seq: 2, epoch: first.epoch };
	if (replay) {
		expect(first.seq).toBe(2);
		expect((await subscribe(rpc, { ...cursor, version: 2 })).replay).toBe(true);
	} else if (mode === 'diff') {
		expect((await subscribe(rpc, { version: 2 })).unchanged).toBe(true);
	}
	rows.push({ id: 3 }, { id: 4, dismissed: true });
	rows.slice(2).forEach(send);
	for (unavailable of [false, true]) {
		const reply = await subscribe(rpc, { ...cursor, version: first.version });
		expect(reply.data).toEqual([visible(3), visible(2)]);
		expect(reply.delta).toBeUndefined();
		expect(reply.replay).toBe(false);
		if (replay) {
			expect(reply.seq).toBe(4);
			expect(reply.epoch).toBe(first.epoch);
			expect(reply.applicationSeq).toBe(first.applicationSeq);
		}
	}
	expect(diffs).toBe(0);
	expect(reads).toBe(0);
	const events = await subscribe(rpc, cursor);
	expect(events.replay).toBe(true);
	expect(events.data.map(item => item.data)).toEqual(rows.slice(2));
});
