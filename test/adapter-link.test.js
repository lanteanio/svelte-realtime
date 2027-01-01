import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writable } from 'svelte/store';

/** An adapter that opens its connection without topics and adds them later. */
function adapter() {
	const status = writable('open');
	const listeners = new Map();
	const topics = new Map();
	const sent = [];
	const connection = {
		status, failure: writable(null), revoked: writable(null), denials: writable(null), bufferedAmount: 0,
		send: (frame) => { sent.push(frame); return true; },
		sendQueued: (frame) => { sent.push(frame); return true; },
		onRequest: () => () => {}
	};
	const topic = (name) => topics.get(name) ?? topics.set(name, writable(null)).get(name);
	let lease;
	return {
		connection, sent, topic, topics,
		opened: vi.fn(),
		connect: vi.fn(() => connection),
		answer(name, event) { for (const listener of listeners.get(name) ?? []) listener({ topic: name, ...event }); },
		addTopics() {
			connection.on = topic;
			connection.events = writable(null);
			connection._onLeaseDegraded = (fn) => { lease = fn; fn(false); return () => {}; };
		},
		degrade: () => lease(true),
		listen(name, fn) { listeners.set(name, (listeners.get(name) ?? new Set()).add(fn)); return () => listeners.get(name).delete(fn); }
	};
}

describe('a connection opened without topics', () => {
	/** @type {ReturnType<typeof adapter>} */
	let link;

	beforeEach(() => {
		vi.resetModules();
		link = adapter();
		const { connection, topic } = link;
		vi.doMock('svelte-adapter-uws/client', () => ({ connect: link.connect, on: (name) => { link.addTopics(); return topic(name); }, status: connection.status, failure: connection.failure, revoked: connection.revoked, setTopicManaged() {} }));
		vi.doMock('svelte-adapter-uws/client/core', () => ({ connectCore: (options) => { link.opened(options); return connection; }, getCoreConnection: () => { link.opened(); return connection; }, onReservedEvent: link.listen }));
		vi.doMock('../src/client/adapter-link.js', () => import('../src/client/adapter-link-core.js'));
	});
	afterEach(() => {
		for (const id of ['svelte-adapter-uws/client', 'svelte-adapter-uws/client/core', '../src/client/adapter-link.js']) vi.doUnmock(id);
		vi.resetModules();
	});

	it('answers calls', async () => {
		const { __rpc } = await import('../src/client/rpc.js');
		const answer = __rpc('a/add')(2);
		await vi.waitFor(() => expect(link.sent).toHaveLength(1));
		link.answer('__rpc', { event: link.sent[0].id, data: { ok: true, data: 3 } });
		await expect(answer).resolves.toBe(3);
		expect(link.opened).toHaveBeenCalledWith();
	});

	it('passes the address and the authentication on', async () => {
		const { configure } = await import('../src/client.js');
		configure({ url: 'wss://app.test/ws', auth: true });
		expect(link.opened).toHaveBeenCalledWith({ url: 'wss://app.test/ws', auth: true });
	});

	it('goes on after a listener that throws, and says so to the adapter', async () => {
		const { onReserved } = await import('../src/client/adapter-link-core.js');
		const seen = [];
		const stop = onReserved(null, '__realtime', (event) => {
			if (!event) return;
			seen.push(event.event);
			if (event.event === 'first') throw new Error('listener');
		});
		expect(() => link.answer('__realtime', { event: 'first' })).toThrow('listener');
		link.answer('__realtime', { event: 'second' });
		stop();
		link.answer('__realtime', { event: 'third' });
		expect(seen).toEqual(['first', 'second']);
	});

	it('brings topics to the open connection when a stream comes after calls', async () => {
		const { __rpc } = await import('../src/client/rpc.js');
		const answer = __rpc('a/add')(2);
		await vi.waitFor(() => expect(link.sent).toHaveLength(1));
		link.answer('__rpc', { event: link.sent[0].id, data: { ok: true, data: 3 } });
		await answer;
		expect(link.connection.on).toBeUndefined();
		const { __stream } = await import('../src/client.js');
		const seen = [];
		const stop = __stream('a/rows', { merge: 'crud', key: 'id' }).subscribe((rows) => seen.push(rows));
		await vi.waitFor(() => expect(link.sent).toHaveLength(2));
		link.answer('__rpc', { event: link.sent[1].id, data: { ok: true, data: [{ id: 1 }], topic: 'rows' } });
		link.topic('rows').set({ topic: 'rows', event: 'created', data: { id: 2 } });
		await vi.waitFor(() => expect(seen.at(-1)).toEqual([{ id: 1 }, { id: 2 }]));
		expect(link.connect).not.toHaveBeenCalled();
		stop();
	});

	it('does not open a closed connection again for a stream or a signal', async () => {
		const { __rpc } = await import('../src/client/rpc.js');
		__rpc('a/add')(2).catch(() => {});
		link.connection.status.set('failed');
		const client = await import('../src/client.js');
		const rows = client.__stream('a/rows', { merge: 'crud', key: 'id' });
		const stop = rows.subscribe(() => {});
		client.onSignal('ann', () => {});
		expect(rows.error.current.code).toBe('CONNECTION_CLOSED');
		expect(link.connect).not.toHaveBeenCalled();
		stop();
	});

	it('hears about degraded topics as soon as a page brings topics', async () => {
		const client = await import('../src/client.js');
		const health = [];
		const stop = client.health.subscribe((value) => health.push(value));
		link.addTopics();
		client.onSignal('ann', () => {});
		link.degrade();
		expect(health).toEqual(['healthy', 'degraded']);
		stop();
	});
});

describe('an adapter that has the topics of the server on their own', () => {
	/** @type {ReturnType<typeof adapter>} */
	let link;
	const swapped = { 'adapter-link': 'adapter-link-core', 'topic-plane': 'managed-topics' };

	beforeEach(() => {
		vi.resetModules();
		link = adapter();
		const { connection, topic } = link;
		delete connection.onRequest;
		/** @type {any} */ let handler = null;
		link.request = (event, data) => handler(event, data);
		link.full = vi.fn();
		vi.doMock('svelte-adapter-uws/client', () => ({ connect: link.connect, on: link.full, setTopicManaged: link.full, status: connection.status, failure: connection.failure, revoked: connection.revoked }));
		vi.doMock('svelte-adapter-uws/client/core', () => ({
			connectCore: (options) => { link.opened(options); return connection; },
			getCoreConnection: () => { connection.onRequest = (fn) => { handler = fn; return () => { handler = null; }; }; return connection; },
			getSendConnection: () => { link.opened(); return connection; },
			onReservedEvent: link.listen,
			sessionGeneration: () => 0,
			withManagedTopics: () => { link.addTopics(); connection.onManaged = connection.on; delete connection.on; return connection; }
		}));
		for (const [name, other] of Object.entries(swapped)) vi.doMock('../src/client/' + name + '.js', () => import('../src/client/' + other + '.js'));
		vi.doMock('../src/client/adapter-open.js', async () => ({ openShared: (await import('svelte-adapter-uws/client/core')).getSendConnection }));
		vi.doMock('../src/client/requests.js', async () => ({ withRequests: (await import('svelte-adapter-uws/client/core')).getCoreConnection }));
	});
	afterEach(() => {
		for (const id of ['svelte-adapter-uws/client', 'svelte-adapter-uws/client/core', ...[...Object.keys(swapped), 'adapter-open', 'requests'].map((name) => '../src/client/' + name + '.js')]) vi.doUnmock(id);
		vi.resetModules();
	});

	it('shows a stream without the topics that a page subscribes', async () => {
		const { __stream } = await import('../src/client/stream-whole.js');
		const seen = [];
		const stop = __stream('a/rows', { merge: 'crud', key: 'id' }).subscribe((rows) => seen.push(rows));
		await vi.waitFor(() => expect(link.sent).toHaveLength(1));
		link.answer('__rpc', { event: link.sent[0].id, data: { ok: true, data: [{ id: 1 }], topic: 'rows' } });
		link.topic('rows').set({ topic: 'rows', event: 'created', data: { id: 2 } });
		await vi.waitFor(() => expect(seen.at(-1)).toEqual([{ id: 1 }, { id: 2 }]));
		stop();
		expect(link.full).not.toHaveBeenCalled();
		expect(link.connect).not.toHaveBeenCalled();
	});

	it('reads signals, and answers the server on a page with onPush()', async () => {
		const { onPush, onSignal } = await import('../src/client/misc.js');
		const signals = [];
		onSignal('ann', (event, data) => signals.push([event, data]));
		expect(link.connection.onRequest).toBeUndefined();
		const [name] = link.topics.keys();
		link.topic(name).set({ topic: name, event: 'ring', data: 1 });
		expect(signals).toEqual([['ring', 1]]);
		onPush('confirm', (data) => data + 1);
		await expect(link.request('confirm', 1)).resolves.toBe(2);
		expect(link.full).not.toHaveBeenCalled();
	});
});
