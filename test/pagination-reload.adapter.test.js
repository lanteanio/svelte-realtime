import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { connect } from 'svelte-adapter-uws/client';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { live, LiveError, publish, realtime, __register, _prepareHmr, _resetLifecycle } from '../src/server.js';
import { __stream, configure, simulateOffline, resumeOnline } from '../src/client.js';

let server, conn, stream;
const stops = [];
const poll = read => expect.poll(read, { timeout: 2500, interval: 5 });
const rows = (...ids) => ids.map(id => ({ id }));

beforeAll(async () => {
	_resetLifecycle();
	server = await createTestServer({ handler: realtime() });
	server.platform.replay = createReplay({ size: 10 });
	conn = connect({ url: server.wsUrl });
});

afterEach(() => {
	for (const stop of stops.splice(0)) stop();
	stream?.detach();
	resumeOnline();
});

afterAll(async () => {
	conn?.close();
	await server?.close();
	_prepareHmr();
});

async function open(topic, loader, options = {}) {
	const path = 'pages/' + topic;
	__register(path, live.public(live.stream(topic, loader, options)));
	stream = __stream(path, { merge: options.merge ?? 'crud' });
	await stream.attach();
}

function listen(topic) {
	const frames = [];
	stops.push(conn.on(topic).subscribe(frame => { if (frame) frames.push(frame); }));
	return frames;
}

it.each(['invalidateOn', 'staleAfterMs'])('%s projects and redacts the rows before replacing the first page', async trigger => {
	const rpc = listen('__rpc');
	const reload = Promise.withResolvers();
	await open(trigger, async ctx => {
		if (ctx.rerun) await reload.promise;
		const start = ctx.cursor ?? (ctx.rerun ? 10 : 0);
		const data = rows(start + 1, start + 2).map(row => ({ ...row, secret: 'private', address: 'private' }));
		return { data, hasMore: start % 10 === 0, cursor: start + 2 };
	}, {
		[trigger]: trigger === 'invalidateOn' ? 'change' : 100,
		transform: ({ secret, address, ...row }) => ({ ...row, email: address }),
		piiRedact: data => Array.isArray(data) ? data.map(({ email, ...row }) => row) : data
	});
	const frames = listen(trigger);
	expect(stream.current).toEqual(rows(1, 2));
	await stream.loadMore();
	expect(stream.current).toEqual(rows(1, 2, 3, 4));
	expect(stream.hasMore).toBe(false);
	reload.resolve();
	if (trigger === 'invalidateOn') publish('change', 'updated', {});
	await poll(() => frames.length).toBeGreaterThan(0);
	expect(JSON.stringify([rpc, frames])).not.toContain('private');
	expect(frames[0]).toMatchObject({ event: 'refreshed', data: { data: rows(11, 12), hasMore: true, cursor: 12 } });
	expect(stream.current).toEqual(rows(11, 12));
	expect([stream.hasMore, stream.cursor]).toEqual([true, 12]);
	expect(await stream.loadMore()).toBe(false);
	expect(stream.current).toEqual(rows(11, 12, 13, 14));
});

it('runs both redactors in order, drops refused reloads and ignores a page serializer that returns raw rows', async () => {
	const topic = 'redactors';
	const calls = [];
	let attempt = 0;
	__register('pages/other', live.public(live.stream(topic, () => [], {
		piiRedact: data => {
			calls.push(data);
			if (attempt === 2) throw new Error('topic refused');
			return data.map(({ id }) => ({ id }));
		}
	})));
	const other = __stream('pages/other', { merge: 'crud' });
	stops.push(() => other.detach());
	await other.attach();
	await open(topic, () => {
		const data = [{ id: attempt, secret: 'private' }];
		return { data, hasMore: false, toJSON: () => ({ data }) };
	}, {
		invalidateOn: 'redact',
		transform: ({ id }) => ({ id, label: 'projected' }),
		piiRedact: data => {
			calls.push(data);
			if (attempt === 1) throw new Error('stream refused');
			return data.map(({ id }) => ({ id, label: 'filtered' }));
		}
	});
	const frames = listen(topic);
	for (const count of [3, 5, 7]) {
		publish('redact', 'changed', ++attempt);
		await poll(() => calls.length).toBe(count);
	}
	await poll(() => frames.length).toBe(1);
	expect(calls.slice(-2)).toEqual([[{ id: 3, label: 'projected' }], [{ id: 3, label: 'filtered' }]]);
	expect(frames[0].data).toEqual({ data: rows(3), hasMore: false });
	expect(stream.current).toEqual(rows(3));
	expect(other.current).toEqual(rows(3));
});

it.each(['array', 'object'])('retains the wire format of an ordinary %s reload', async kind => {
	const socket = new WebSocket(server.wsUrl);
	const received = [];
	socket.addEventListener('message', ({ data }) => received.push(data));
	try {
		const rpc = 'ordinary/' + kind;
		const value = kind === 'array' ? rows(1) : { data: 1 };
		__register(rpc, live.public(live.stream(kind, () => value, { merge: 'set', invalidateOn: kind + '-change' })));
		await poll(() => socket.readyState).toBe(WebSocket.OPEN);
		socket.send(JSON.stringify({ rpc, id: kind, stream: true, args: [] }));
		await poll(() => received.some(frame => JSON.parse(frame).data?.ok)).toBe(true);
		publish(kind + '-change', 'updated', {});
		await poll(() => received.find(frame => JSON.parse(frame).topic === kind))
			.toBe(JSON.stringify({ topic: kind, event: 'refreshed', data: value }));
	} finally { socket.close(); }
});

it.each(['snapshot first', 'page first', 'replay'])('keeps every row when a page queues offline (%s)', async order => {
	const topic = order.replace(' ', '-');
	const gate = Promise.withResolvers();
	const replay = order === 'replay';
	let reconnect = false;
	const requests = [];
	await open(topic, async ({ cursor }) => {
		requests.push(cursor);
		if (reconnect && (order === 'page first' ? cursor === null : cursor === 4)) await gate.promise;
		const start = cursor ?? 0;
		return { data: rows(start + 1, start + 2), hasMore: start < 6, cursor: start + 2 };
	}, { replay, invalidateOn: topic + '-change' });
	expect(await stream.loadMore()).toBe(true);
	expect(stream.current).toEqual(rows(1, 2, 3, 4));
	simulateOffline();
	reconnect = true;
	if (replay) publish(topic, 'updated', { id: 1, changed: true });
	const pending = stream.loadMore();
	resumeOnline();
	try {
		if (order === 'page first') await poll(() => stream.cursor).toBe(6);
		else if (replay) await poll(() => stream.current[0]?.changed).toBe(true);
		else await poll(() => stream.cursor).toBe(2);
	} finally { gate.resolve(); }
	expect(await pending).toBe(true);
	if (order === 'page first') await poll(() => stream.cursor).toBe(2);
	if (replay) expect(requests).toEqual([null, 2, 4]);
	if (order === 'snapshot first') expect(stream.current).toEqual(rows(1, 2, 3, 4));
	for (let i = 0; i < 4 && stream.hasMore; i++) await stream.loadMore();
	expect(stream.current.map(row => row.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
	publish(topic + '-change', 'updated', {});
	await poll(() => requests.at(-1)).toBeNull();
	await poll(() => stream.current).toEqual(rows(1, 2));
});

it.each(['hydrate', 'gap', 'reconnect'])('asks for page two again when the old page answers before the new list (%s)', async trigger => {
	const topic = 'overtaken-' + trigger;
	const rpc = listen('__rpc');
	const page = Promise.withResolvers();
	const snapshot = Promise.withResolvers();
	const requests = [];
	let socket;
	await open(topic, async ({ cursor, ws }) => {
		socket = ws;
		const count = requests.push(cursor);
		if (count === 2) await page.promise;
		if (count === 3) await snapshot.promise;
		const start = cursor ?? (count > 1 ? 10 : 0);
		return { data: rows(start + 1, start + 2), hasMore: start % 10 < 4, cursor: start + 2 };
	});
	let pending;
	try {
		if (trigger === 'reconnect') {
			// The outage outlasts the cursor, so the queued page answers for a list that is given up.
			configure({ resumeMaxCursorAgeMs: 1 });
			simulateOffline();
			await new Promise(resolve => setTimeout(resolve, 10));
			pending = stream.loadMore();
			resumeOnline();
		} else {
			pending = stream.loadMore();
			await poll(() => requests.length).toBe(2);
			if (trigger === 'gap') server.platform.send(socket, '__replay:' + topic, 'gap', {});
			else stream.hydrate(rows(11));
		}
		await poll(() => requests.length).toBe(3);
		const answers = rpc.length;
		page.resolve();
		await poll(() => rpc.length).toBeGreaterThan(answers);
		snapshot.resolve();
		expect(await pending).toBe(true);
	} finally {
		configure({ resumeMaxCursorAgeMs: 60_000 });
		page.resolve();
		snapshot.resolve();
	}
	expect(requests).toEqual([null, 2, null, 12]);
	expect(stream.current).toEqual(rows(11, 12, 13, 14));
	expect([stream.hasMore, stream.cursor]).toEqual([true, 14]);
});

it('ends paging on a refreshed event with plain rows', async () => {
	const topic = 'plain-refreshed';
	await open(topic, ({ cursor }) => ({ data: rows((cursor ?? 0) + 1), hasMore: true, cursor: (cursor ?? 0) + 1 }));
	expect(await stream.loadMore()).toBe(true);
	server.platform.publish(topic, 'refreshed', rows(1));
	await poll(() => stream.current).toEqual(rows(1));
	expect([stream.hasMore, stream.cursor]).toEqual([false, null]);
	expect(await stream.loadMore()).toBe(false);
});

it.each([[true, false], [false, false], [true, true], [false, true]])('follows the new cursor (hasMore %s, old page refused %s)', async (hasMore, refused) => {
	const requests = [];
	const gate = Promise.withResolvers();
	await open('replace-' + hasMore, async ({ cursor, rerun }, extra) => {
		if (cursor !== null) requests.push([cursor, extra]);
		if (cursor === 2) {
			await gate.promise;
			if (refused) throw new LiveError('VALIDATION', 'invalid cursor');
		}
		const start = cursor ?? (rerun ? 10 : 0);
		return { data: rows(start + 1, start + 2), hasMore: start === 0 || (start === 10 && hasMore), cursor: start + 2 };
	}, { invalidateOn: 'replace' });
	const old = stream.loadMore('extra');
	try {
		await poll(() => requests.length).toBe(1);
		publish('replace', 'updated', {});
		await poll(() => stream.current).not.toEqual(rows(1, 2));
	} finally { gate.resolve(); }
	expect(await old).toBe(false);
	expect(requests).toEqual(hasMore ? [[2, 'extra'], [12, 'extra']] : [[2, 'extra']]);
	expect(stream.current).toEqual(hasMore ? rows(11, 12, 13, 14) : rows(11, 12));
	expect([stream.hasMore, stream.cursor]).toEqual([false, hasMore ? 14 : 12]);
});

it('bounds retries even when every reload gives the first page the same cursor', async () => {
	let attempts = 0;
	await open('busy', async ({ cursor }) => {
		if (cursor === null) return { data: rows(attempts), hasMore: true, cursor: 0 };
		if (++attempts > 4) throw new Error('too many attempts');
		publish('busy-change', 'updated', {});
		await poll(() => frames.length).toBe(attempts);
		return { data: rows(100), hasMore: false };
	}, { invalidateOn: 'busy-change' });
	const frames = listen('busy');
	await expect(stream.loadMore()).rejects.toMatchObject({ code: 'OVERLOADED' });
	expect(attempts).toBe(4);
	expect(stream.current).toEqual(rows(4));
	expect([stream.hasMore, stream.cursor]).toEqual([true, 0]);
});

it('keeps a late page from settling a newer session and its outstanding page', async () => {
	const old = Promise.withResolvers();
	const fresh = Promise.withResolvers();
	let start = 0;
	const requests = [];
	await open('reopen', async ({ cursor }) => {
		if (cursor === null) return { data: rows(++start), cursor: start, hasMore: true };
		requests.push(cursor);
		await (cursor === 1 ? old : fresh).promise;
		return { data: rows(cursor + 10), hasMore: false };
	});
	const pending = stream.loadMore();
	const pendingPages = [pending];
	try {
		await poll(() => requests.length).toBe(1);
		stream.detach();
		await poll(() => stream.cursor).toBeNull();
		await stream.attach();
		const next = stream.loadMore();
		pendingPages.push(next);
		await poll(() => requests.length).toBe(2);
		old.resolve();
		expect(await pending).toBe(false);
		expect(stream.current).toEqual(rows(2));
		expect([stream.hasMore, stream.cursor]).toEqual([true, 2]);
		pendingPages.push(stream.loadMore());
		fresh.resolve();
		expect(await next).toBe(false);
		expect(requests).toEqual([1, 2]);
		expect(stream.current).toEqual(rows(2, 12));
	} finally {
		old.resolve();
		fresh.resolve();
		await Promise.allSettled(pendingPages);
	}
});
