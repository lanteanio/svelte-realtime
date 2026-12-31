import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { connect } from 'svelte-adapter-uws/client';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { live, LiveError, publish, realtime, __register, __registerCron, __registerDerived, _activateDerived, _prepareHmr, _resetLifecycle, _tickCron, setOperationalEventSink } from '../src/server.js';
import { __rpc, __stream, configure, simulateOffline, resumeOnline } from '../src/client.js';
import { holdCronClock } from './helpers/cron-clock.js';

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

const drop = ({ secret, ...row }) => row;
const policies = {
	transform: { transform: drop },
	'transform that picks': { transform: ({ id }) => ({ id }) },
	'field rules': { piiRedact: { fields: { secret: 'omit' } } },
	'a redactor': { piiRedact: data => (Array.isArray(data) ? data.map(drop) : drop(data)) },
	both: { transform: row => ({ ...row, more: 'private' }), piiRedact: { fields: { secret: 'omit', more: 'omit' } } }
};
const senders = {
	'ctx.publish': (ctx, topic, page) => ctx.publish(topic, 'refreshed', page),
	'ctx.batch': (ctx, topic, page) => ctx.batch([{ topic, event: 'refreshed', data: page }]),
	'ctx.publishBatched': (ctx, topic, page) => ctx.publishBatched([{ topic, event: 'refreshed', data: page }]),
	'ctx.publishThrottled': (ctx, topic, page) => ctx.publishThrottled(topic, 'refreshed', page, 5),
	'ctx.publishDebounced': (ctx, topic, page) => ctx.publishDebounced(topic, 'refreshed', page, 5),
	'publish()': (_ctx, topic, page) => publish(topic, 'refreshed', page),
	'platform.publish': (ctx, topic, page) => ctx.platform.publish(topic, 'refreshed', page),
	'platform.publishBatched': (ctx, topic, page) => ctx.platform.publishBatched([{ topic, event: 'refreshed', data: page }])
};
let sent = 0;
it.each([
	...Object.keys(senders).map(sender => [sender, 'transform', false]),
	...Object.keys(policies).map(policy => ['ctx.publish', policy, true]),
	...Object.keys(policies).map(policy => ['ctx.batch', policy, true])
])('%s projects the rows of a page it publishes (%s, factory: %s)', async (sender, policy, factory) => {
	const topic = 'page-' + ++sent;
	const page = start => ({ data: rows(start + 1, start + 2).map(row => ({ ...row, secret: 'private' })), hasMore: start < 14, cursor: start + 2, owner: 'private' });
	await open(topic, ({ cursor }) => page(cursor ?? 0), policies[policy]);
	__register('pages/twin' + sent, live.public(live.stream(factory ? (_ctx, id) => topic + ':' + id : topic + ':x', () => [], policies[policy])));
	__register('pages/send' + sent, live.public(ctx => {
		senders[sender](ctx, topic, page(10));
		senders[sender](ctx, topic + ':x', page(10));
	}));
	const frames = [topic, topic + ':x'].map(listen);
	const twin = __stream('pages/twin' + sent, { merge: 'crud' }, factory);
	const other = factory ? twin('x') : twin;
	stops.push(() => other.detach());
	await other.attach();
	await __rpc('pages/send' + sent)();
	for (const seen of frames) {
		await poll(() => seen.length).toBe(1);
		expect(seen[0]).toMatchObject({ event: 'refreshed', data: { data: rows(11, 12), hasMore: true, cursor: 12 } });
	}
	expect(JSON.stringify(frames)).not.toContain('private');
	expect(stream.current).toEqual(rows(11, 12));
	expect([stream.hasMore, stream.cursor]).toEqual([true, 12]);
	expect(await stream.loadMore()).toBe(true);
	expect(stream.current).toEqual(rows(11, 12, 13, 14));
});

it('sends a page as it is without a policy, and other events of page form too', async () => {
	const page = { data: [{ id: 1, secret: 'shown' }], hasMore: false, total: 1 };
	await open('openpage', () => []);
	__register('pages/formed', live.public(live.stream('formed', () => [], { transform: value => ({ seen: Object.keys(value) }) })));
	const [plain, formed] = [listen('openpage'), listen('formed')];
	const view = __stream('pages/formed', { merge: 'crud' });
	stops.push(() => view.detach());
	await view.attach();
	publish('openpage', 'refreshed', page);
	publish('formed', 'updated', page);
	__register('pages/plain', live.public(ctx => {
		ctx.publish('openpage', 'refreshed', page, { jitterMs: 1 });
		ctx.batch([{ topic: 'openpage', event: 'refreshed', data: page }]);
	}));
	await __rpc('pages/plain')();
	await poll(() => plain.length + formed.length).toBe(4);
	expect(plain.map(({ data }) => data)).toEqual([page, page, page]);
	expect(formed[0].data).toEqual({ seen: ['data', 'hasMore', 'total'] });
});

it('sends only rows and page controls when the policy leaves the rows as they are, and says when their key is lost', async () => {
	const reports = [];
	setOperationalEventSink(record => { if (record.event === 'stream.projection.direct-publish') reports.push(record.attributes); });
	stops.push(() => setOperationalEventSink(null));
	const page = { data: [{ id: 1, secret: 'shown' }], hasMore: false, owner: 'private' };
	await open('keptrows', () => [], { piiRedact: data => data });
	const frames = listen('keptrows');
	server.platform.publish('keptrows', 'refreshed', page);
	await poll(() => frames.length).toBe(1);
	expect(frames[0].data).toEqual({ data: page.data, hasMore: false });
	expect(reports).toEqual([]);
	stream.detach();
	await open('keyless', () => [], { transform: ({ secret }) => ({ secret }) });
	server.platform.publish('keyless', 'refreshed', page);
	expect(reports).toEqual([{ stream: 'pages/keyless', reason: 'missing-key' }]);
});

it.each([['with a policy', { transform: drop }, rows(1)], ['without one', {}, [{ id: 1, secret: 'shown' }]]])('gives clients the rows of a page that a cron job returns (%s)', async (_name, options, expected) => {
	const topic = 'cronpage-' + Object.keys(options).length;
	const page = start => ({ data: [{ id: start, secret: 'shown' }], hasMore: true, cursor: start, owner: 'private' });
	await open(topic, () => page(1), { merge: 'set', ...options });
	expect(stream.current).toEqual(expected);
	const frames = listen(topic);
	let loads = 0;
	__register('pages/watch-' + topic, live.public(live.stream('watch-' + topic, () => [{ id: ++loads }], { invalidateOn: topic })));
	const watch = __stream('pages/watch-' + topic, { merge: 'crud' });
	stops.push(() => watch.detach());
	await watch.attach();
	holdCronClock();
	__registerCron('pages/cron-' + topic, live.cron('* * * * *', topic, () => page(2)));
	await _tickCron();
	await poll(() => frames.length).toBe(1);
	const next = expected.map(row => ({ ...row, id: 2 }));
	expect(frames[0]).toMatchObject({ event: 'refreshed', data: { data: next, hasMore: true, cursor: 2 } });
	expect(frames[0].data).not.toHaveProperty('owner');
	expect(stream.current).toEqual(next);
	expect([stream.hasMore, stream.cursor]).toEqual([true, 2]);
	await poll(() => watch.current).toEqual([{ id: 2 }]);
});

it('takes a page of a NOTIFY bridge apart, unless the bridge names another event', async () => {
	await open('notified', () => [], { transform: ({ secret, ...row }) => row });
	const project = server.platform[Symbol.for('svelte-realtime.project-notify.v1')];
	const page = { data: [{ id: 1, secret: 'private' }], hasMore: false, owner: 'private' };
	const bare = { data: page.data, hasMore: true, cursor: 1 };
	expect(project('notified', page, 'refreshed')).toEqual({ data: { data: rows(1), hasMore: false } });
	for (const event of [undefined, 'refreshed']) expect(project('notified', bare, event)).toEqual({ data: { data: rows(1), hasMore: true, cursor: 1 } });
	// Rows with columns of these names stay rows.
	for (const data of [{ ssn: 1 }, [{ ssn: 1 }], 'text']) {
		expect(project('notified', { id: 5, data, hasMore: true, secret: 'private' })).toEqual({ data: { id: 5, data, hasMore: true } });
	}
	expect(project('notified', { data: { ssn: 1 }, hasMore: true })).toEqual({ data: { data: { ssn: 1 }, hasMore: true } });
	await open('hidden', () => [], { transform: ({ data, ...row }) => row });
	expect(project('hidden', { data: { ssn: 1 }, hasMore: true })).toEqual({ data: { hasMore: true } });
	expect(project('notified', { id: 1, secret: 'private' }, 'updated')).toEqual({ data: { id: 1 } });
	expect(project('notified', { ...page, secret: 'private' }, 'updated')).toEqual({ data: page });
});

it.each(['set', 'latest', 'crud'].flatMap(merge => [[merge, false], [merge, true]]))('keeps the rows of a derived page after a recomputation (%s, dynamic: %s)', async (merge, dynamic) => {
	const name = 'derived-' + merge + '-' + dynamic, source = name + '-source';
	let runs = 0;
	const fn = live.public(live.derived(dynamic ? () => [source] : [source], () => {
		const start = runs++ * 10;
		return { data: rows(start + 1, start + 2), hasMore: true, cursor: start + 2, owner: 'private' };
	}, { merge }));
	__register('pages/' + name, fn);
	__registerDerived('pages/' + name, fn);
	_activateDerived(server.platform);
	const made = __stream('pages/' + name, { merge }, dynamic);
	const view = dynamic ? made('x') : made;
	stops.push(() => view.detach());
	const replies = listen('__rpc');
	await view.attach();
	expect(view.current).toEqual(rows(1, 2));
	expect([view.hasMore, view.cursor]).toEqual([true, 2]);
	const frames = listen(replies.at(-1).data.topic);
	publish(source, 'changed', 1);
	await poll(() => view.current).toEqual(rows(11, 12));
	expect(JSON.stringify(frames)).not.toContain('private');
	expect(frames).toHaveLength(1);
	expect([view.hasMore, view.cursor]).toEqual([true, 12]);
});

it.each([false, true].flatMap(dynamic => [[dynamic, false], [dynamic, true]]))('replaces a derived list and appends single values with latest (dynamic: %s, replay: %s)', async (dynamic, replay) => {
	const path = 'pages/list-' + dynamic + '-' + replay, source = 'list-source-' + dynamic + '-' + replay;
	let result = rows(1, 2);
	const options = { merge: 'latest', replay };
	const fn = live.public(live.derived(dynamic ? () => [source] : [source], () => result, options));
	__register(path, fn);
	__registerDerived(path, fn);
	_activateDerived(server.platform);
	const made = __stream(path, options, dynamic);
	const view = dynamic ? made('x') : made;
	stops.push(() => view.detach());
	const replies = listen('__rpc');
	await view.attach();
	expect(view.current).toEqual(rows(1, 2));
	const frames = listen(replies.at(-1).data.topic);
	for (const [i, next] of [rows(1, 2), rows(3), { id: 4 }, []].entries()) {
		result = next;
		publish(source, 'changed', i);
		await poll(() => frames.length).toBe(i + 1);
		expect(view.current).toEqual(Array.isArray(next) ? next : rows(3, 4));
	}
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

it.each(['detach', 'refuse'])('settles a page waiting for hydration when the reload cannot finish (%s)', async action => {
	const reload = Promise.withResolvers();
	const requests = [];
	await open('hydrating-' + action, async ({ cursor }) => {
		if (requests.push(cursor) > 1) {
			await reload.promise;
			if (action === 'refuse') throw new LiveError('FORBIDDEN', 'access changed');
		}
		return { data: rows(1), hasMore: true, cursor: 1 };
	});
	try {
		stream.hydrate(rows(2));
		await poll(() => requests).toEqual([null, null]);
		const pending = stream.loadMore();
		if (action === 'detach') {
			const attaching = stream.attach();
			stream.detach();
			await Promise.all([
				expect(pending).resolves.toBe(false),
				expect(attaching).rejects.toMatchObject({ code: 'CANCELLED' })
			]);
		} else {
			reload.resolve();
			await expect(pending).rejects.toMatchObject({ code: 'FORBIDDEN' });
		}
		expect(requests).toEqual([null, null]);
	} finally { reload.resolve(); }
});

it('stops paging when the stream detaches after an old page answers during hydration', async () => {
	const rpc = listen('__rpc');
	const page = Promise.withResolvers();
	const reload = Promise.withResolvers();
	const requests = [];
	await open('detached-retry', async ({ cursor }) => {
		const count = requests.push(cursor);
		if (count === 2) await page.promise;
		if (count === 3) await reload.promise;
		return { data: rows((cursor ?? 0) + 1), hasMore: true, cursor: (cursor ?? 0) + 1 };
	});
	try {
		const pending = stream.loadMore();
		await poll(() => requests.length).toBe(2);
		stream.hydrate(rows(3));
		await poll(() => requests.length).toBe(3);
		const answers = rpc.length;
		page.resolve();
		await poll(() => rpc.length).toBeGreaterThan(answers);
		stream.detach();
		await expect(pending).resolves.toBe(false);
		expect(requests).toEqual([null, 1, null]);
	} finally { page.resolve(); reload.resolve(); }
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
