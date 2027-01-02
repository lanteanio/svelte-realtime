import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fc from 'fast-check';
// The real derived(), taken before any test mocks svelte/store.
import { derived as realDerived } from 'svelte/store';
// Transform both module graphs during collection. Setup still imports a
// fresh client and, for the multiplayer cases, a fresh server after reset.
import '../src/client.js';
import '../src/server.js';
import { answersMark } from './helpers/retry-mark.js';

let __rpc, __stream, __binaryRpc, __upload, _resetUploadAutoDiscovery, RpcError, batch, configure, combine, onSignal, onDerived, failure, quiescent, _resetQuiescence, health, _resetHealth, onPush, _resetPushHandlers, __devtools, MAX_OPTIMISTIC_QUEUE_DEPTH, _setCapsForTest, _resetCapsForTest, assert, getAssertionCounters, _resetAssertCounters, _resetDedupCoalesceWarned, _resetClientPublishRateWarning;
let topicCallbacks;
/** Last envelope per topic, handed to new listeners like the adapter's topic store; null to disable. */
let retainedTopicValues;
let statusCallbacks;
let statusInitialValue;
let failureCallbacks;
let failureValue;
let denialsCallbacks;
let denialsValue;
let sendQueuedFn;
let connectFn;
/** The members the mocked connection object shares with the module mock. */
let connShape;
let mockBufferedAmount;
/** @type {((event: string, data: any) => any | Promise<any>) | null} */
let onRequestHandler;
/** @type {Set<() => void>} */
let onRequestUnsubs;

/**
 * Simulate a failure store update from the adapter.
 */
function simulateFailure(value) {
	failureValue = value;
	for (const cb of failureCallbacks) cb(value);
}

/**
 * Simulate a subscribe-denial frame from the adapter.
 */
function simulateDenial(value) {
	denialsValue = value;
	for (const cb of denialsCallbacks) cb(value);
}

/**
 * The mock connection's send. Unless a test opts into a server with receiver
 * credits, it answers a credit-mode upload chunk 0 (a `path` header) the way
 * a server without credits does, so the client resends with the `rpc` header
 * and the frames tests inspect are the ones such a server accepts.
 */
let uploadServerGrantsCredits = false;
function sendMockFrame(frame) {
	if (!uploadServerGrantsCredits && frame instanceof ArrayBuffer && frame.byteLength >= 12) {
		const view = new DataView(frame);
		if (view.getUint8(0) === 0x01 && (view.getUint8(1) & 0x01) !== 0) {
			const header = JSON.parse(new TextDecoder().decode(new Uint8Array(frame, 12, view.getUint16(10, false))));
			if (typeof header.path === 'string') {
				const hex = view.getUint32(2, false).toString(16).padStart(8, '0');
				queueMicrotask(() => simulateTopicMessage('__upload', {
					event: hex, data: { ok: false, code: 'INVALID_REQUEST', error: 'missing rpc path' }
				}));
				return;
			}
		}
	}
	if (answersMark(frame, simulateRpcResponse)) return true;
	return sendQueuedFn(frame);
}

/**
 * Simulate an RPC response arriving from the server.
 */
function simulateRpcResponse(correlationId, payload) {
	const fns = topicCallbacks.get('__rpc');
	if (fns) for (const cb of fns) cb({ event: correlationId, data: payload });
}

/**
 * Simulate a pub/sub message on a topic.
 */
function simulateTopicMessage(topic, envelope) {
	retainedTopicValues?.set(topic, envelope);
	const fns = topicCallbacks.get(topic);
	if (fns) for (const cb of fns) cb(envelope);
}

/**
 * Simulate a connection status change.
 */
function simulateStatus(s) {
	// Like the adapter's status store, a later subscriber gets the last value.
	statusInitialValue = s;
	for (const cb of [...statusCallbacks]) cb(s);
}

/**
 * Wait one microtask. Needed after stream subscribe() because stream RPCs
 * are now batched within a microtask via _batchedSubscribe.
 */
function flush() {
	return new Promise((r) => queueMicrotask(r));
}

beforeEach(async () => {
	vi.resetModules();

	topicCallbacks = new Map();
	retainedTopicValues = null;
	statusCallbacks = new Set();
	statusInitialValue = 'open';
	failureCallbacks = new Set();
	failureValue = null;
	denialsCallbacks = new Set();
	denialsValue = null;
	sendQueuedFn = vi.fn();
	uploadServerGrantsCredits = false;
	onRequestHandler = null;
	onRequestUnsubs = new Set();
	mockBufferedAmount = 0;

	connectFn = vi.fn(() => ({
		sendQueued: sendMockFrame,
		send: sendMockFrame,
		get bufferedAmount() { return mockBufferedAmount; },
		...connShape
	}));

	const adapterMock = {
		connect: connectFn,
		features: { sourceGap: true },
		setTopicManaged: () => {},
		on: (topic) => ({
			subscribe: (fn) => {
				let fns = topicCallbacks.get(topic);
				if (!fns) { fns = new Set(); topicCallbacks.set(topic, fns); }
				fns.add(fn);
				const retained = retainedTopicValues?.get(topic);
				if (retained) fn(retained);
				return () => {
					fns.delete(fn);
					if (fns.size === 0) topicCallbacks.delete(topic);
				};
			}
		}),
		status: {
			subscribe: (fn) => {
				statusCallbacks.add(fn);
				fn(statusInitialValue);
				return () => statusCallbacks.delete(fn);
			}
		},
		failure: {
			subscribe: (fn) => {
				failureCallbacks.add(fn);
				fn(failureValue);
				return () => failureCallbacks.delete(fn);
			}
		},
		denials: {
			subscribe: (fn) => {
				denialsCallbacks.add(fn);
				fn(denialsValue);
				return () => denialsCallbacks.delete(fn);
			}
		},
		onRequest: (handler) => {
			onRequestHandler = handler;
			const unsub = () => {
				if (onRequestHandler === handler) onRequestHandler = null;
				onRequestUnsubs.delete(unsub);
			};
			onRequestUnsubs.add(unsub);
			return unsub;
		}
	};
	// The adapter's connection object carries the same topic factory, stores
	// and request hook as its module exports; the client reads them from the
	// connection it is bound to.
	connShape = {
		on: adapterMock.on,
		status: adapterMock.status,
		failure: adapterMock.failure,
		denials: adapterMock.denials,
		onRequest: adapterMock.onRequest
	};
	vi.doMock('svelte-adapter-uws/client', () => adapterMock);

	vi.doMock('svelte/store', () => ({
		derived: realDerived,
		writable: (initial) => {
			let value = initial;
			const subs = new Set();
			return {
				set(v) { value = v; for (const fn of subs) fn(v); },
				subscribe(fn) { subs.add(fn); fn(value); return () => subs.delete(fn); }
			};
		},
		readable: (initial) => {
			const subs = new Set();
			return {
				subscribe(fn) { subs.add(fn); fn(initial); return () => subs.delete(fn); }
			};
		},
		// Minimal Svelte 5 fromStore mock for `.rune()` round-trip tests:
		// subscribes to the source and exposes a synchronous { current }
		// reader. Real fromStore uses createSubscriber for fine-grained
		// reactivity; outside an effect it falls back to a synchronous read,
		// which is what the mock provides.
		fromStore: (store) => {
			let current;
			store.subscribe((v) => { current = v; });
			return { get current() { return current; } };
		}
	}));

	const mod = await import('../src/client.js');
	__rpc = mod.__rpc;
	__stream = mod.__stream;
	__binaryRpc = mod.__binaryRpc;
	__upload = mod.__upload;
	_resetUploadAutoDiscovery = mod._resetUploadAutoDiscovery;
	if (_resetUploadAutoDiscovery) _resetUploadAutoDiscovery();
	RpcError = mod.RpcError;
	batch = mod.batch;
	configure = mod.configure;
	combine = mod.combine;
	onSignal = mod.onSignal;
	onDerived = mod.onDerived;
	failure = mod.failure;
	quiescent = mod.quiescent;
	_resetQuiescence = mod._resetQuiescence;
	_resetQuiescence();
	health = mod.health;
	_resetHealth = mod._resetHealth;
	_resetHealth();
	onPush = mod.onPush;
	_resetPushHandlers = mod._resetPushHandlers;
	_resetPushHandlers();
	__devtools = mod.__devtools;
	if (__devtools) {
		__devtools.unsafeCapturePayloads = false;
		__devtools.streams.clear();
		__devtools.pending.clear();
		for (let i = 0; i < __devtools.history.length; i++) __devtools.history[i] = null;
		if (Array.isArray(__devtools.volatile)) {
			for (let i = 0; i < __devtools.volatile.length; i++) __devtools.volatile[i] = null;
		}
		__devtools.volatileDropped = 0;
	}
	MAX_OPTIMISTIC_QUEUE_DEPTH = mod.MAX_OPTIMISTIC_QUEUE_DEPTH;
	_setCapsForTest = mod._setCapsForTest;
	_resetCapsForTest = mod._resetCapsForTest;
	_resetCapsForTest();
	assert = mod.assert;
	getAssertionCounters = mod.getAssertionCounters;
	_resetAssertCounters = mod._resetAssertCounters;
	_resetAssertCounters();
	_resetDedupCoalesceWarned = mod._resetDedupCoalesceWarned;
	if (_resetDedupCoalesceWarned) _resetDedupCoalesceWarned();
	_resetClientPublishRateWarning = mod._resetClientPublishRateWarning;
	if (_resetClientPublishRateWarning) _resetClientPublishRateWarning();
});

// - __rpc --------------------------------------------------------------------

describe('__rpc()', () => {
	it('resolves with unwrapped data.data for regular RPC', async () => {
		const call = __rpc('chat/send');
		const promise = call('hello');

		// The call sends a message; extract the correlation ID
		const sent = sendQueuedFn.mock.calls[0][0];
		expect(sent.rpc).toBe('chat/send');

		simulateRpcResponse(sent.id, { ok: true, data: { id: 1, text: 'hello' } });

		const result = await promise;
		expect(result).toEqual({ id: 1, text: 'hello' });
	});

	it('rejects with RpcError on failure', async () => {
		const call = __rpc('test/fail');
		const promise = call();

		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: false, code: 'FORBIDDEN', error: 'Nope' });

		await expect(promise).rejects.toThrow('Nope');
		await expect(promise).rejects.toMatchObject({ code: 'FORBIDDEN' });
	});
});

// - __stream -----------------------------------------------------------------

describe('initial stream notifications with Svelte stores', () => {
	beforeEach(async () => {
		vi.doUnmock('svelte/store');
		vi.resetModules();
		({ __stream, quiescent } = await import('../src/client.js'));
	});

	it('releases the stream when its first subscriber throws during setup', async () => {
		const store = __stream('feed/current', { merge: 'set' });
		const failure = new Error('reader failed');
		const reader = vi.fn(() => { throw failure; });
		const settled = [];
		const stopQuiescent = quiescent.subscribe(value => settled.push(value));
		expect(() => store.subscribe(reader)).toThrow(failure);
		await flush();
		expect(sendQueuedFn).not.toHaveBeenCalled();
		expect(settled.at(-1)).toBe(true);
		const listeners = statusCallbacks.size;
		const seen = [];
		const stop = store.subscribe(value => seen.push(value));
		await flush();
		const request = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(request.id, { ok: true, data: 'loaded', topic: 'feed', merge: 'set' });
		expect(seen).toEqual([undefined, 'loaded']);
		expect(reader).toHaveBeenCalledTimes(1);
		expect(statusCallbacks.size).toBe(listeners + 1);
		stop();
		await flush();
		expect(statusCallbacks.size).toBe(listeners);
		expect(topicCallbacks.has('feed')).toBe(false);
		stopQuiescent();
	});

	it('preserves a reader added inside a throwing initial callback', async () => {
		const store = __stream('feed/shared', { merge: 'set' });
		const seen = [];
		let stop;
		const failure = new Error('reader failed');
		const reader = vi.fn(() => {
			stop = store.subscribe(value => seen.push(value));
			throw failure;
		});
		expect(() => store.subscribe(reader)).toThrow(failure);
		await flush();
		const request = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(request.id, { ok: true, data: 'loaded', topic: 'shared', merge: 'set' });
		simulateTopicMessage('shared', { event: 'set', data: 'live' });
		expect(seen).toEqual([undefined, 'loaded', 'live']);
		expect(reader).toHaveBeenCalledTimes(1);
		stop();
		await flush();
		expect(topicCallbacks.has('shared')).toBe(false);
	});
});

describe('__stream()', () => {
	it('resolves with full response (topic + data) for stream requests', async () => {
		const store = __stream('chat/messages', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		// Extract the sent message to get the correlation ID
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		expect(sent.stream).toBe(true);

		// Simulate server stream response with topic
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ id: 1, text: 'hi' }],
			topic: 'messages',
			merge: 'crud',
			key: 'id'
		});

		// Store should have the data, and topic subscription should be active
		const lastValue = values[values.length - 1];
		expect(lastValue).toEqual([{ id: 1, text: 'hi' }]);
		expect(topicCallbacks.has('messages')).toBe(true);

		unsub();
	});

	it('receives live updates after initial load', async () => {
		const store = __stream('items/list', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ id: 1, name: 'A' }],
			topic: 'items',
			merge: 'crud',
			key: 'id'
		});

		// Simulate a live 'created' event
		simulateTopicMessage('items', { event: 'created', data: { id: 2, name: 'B' } });

		const lastValue = values[values.length - 1];
		expect(lastValue).toEqual([{ id: 1, name: 'A' }, { id: 2, name: 'B' }]);

		unsub();
	});

	it('uses server-provided options over build-time defaults', async () => {
		// Build-time says merge:'crud' key:'id', server overrides with key:'uid'
		const store = __stream('users/list', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ uid: 'a', name: 'Alice' }],
			topic: 'users',
			merge: 'crud',
			key: 'uid'
		});

		// Update using server-provided key 'uid'
		simulateTopicMessage('users', {
			event: 'updated',
			data: { uid: 'a', name: 'Alice Updated' }
		});

		const lastValue = values[values.length - 1];
		expect(lastValue).toEqual([{ uid: 'a', name: 'Alice Updated' }]);

		unsub();
	});

	it('latest merge pushes raw data, not envelopes', async () => {
		const store = __stream('activity/feed', { merge: 'latest', max: 10 });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ type: 'login', user: 'Alice' }],
			topic: 'activity',
			merge: 'latest',
			max: 10
		});

		simulateTopicMessage('activity', {
			event: 'action',
			data: { type: 'logout', user: 'Alice' }
		});

		const lastValue = values[values.length - 1];
		// Should be raw data items, not { event, data } envelopes
		expect(lastValue).toEqual([
			{ type: 'login', user: 'Alice' },
			{ type: 'logout', user: 'Alice' }
		]);

		unsub();
	});

	it('cleanup removes pending entry from shared map', async () => {
		const store = __stream('temp/data', { merge: 'set' });
		const unsub = store.subscribe(() => {});

		// There should be a pending entry (the stream fetch)
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		expect(sent.stream).toBe(true);

		// Unsubscribe before the server responds - cleanup should remove pending
		unsub();
		await new Promise((r) => queueMicrotask(r)); // Wait for deferred cleanup

		// Simulate a late response - should be ignored (no crash, no side effects)
		simulateRpcResponse(sent.id, {
			ok: true,
			data: { count: 42 },
			topic: 'temp'
		});

		// No topic subscription should have been created
		expect(topicCallbacks.has('temp')).toBe(false);
	});

	it('reconnects after disconnect during initial load', async () => {
		const store = __stream('recover/data', { merge: 'set' });
		const values = [];
		const errors = [];
		const unsub = store.subscribe((v) => values.push(v));
		store.error.subscribe((v) => errors.push(v));

		await flush();
		const firstSent = sendQueuedFn.mock.calls[0][0];

		// Disconnect before the initial load completes
		simulateStatus('disconnected');

		// The disconnect listener rejects pending entries
		// Data store stays undefined, error is on .error store
		const afterDisconnect = values[values.length - 1];
		expect(afterDisconnect).toBeUndefined();
		expect(errors[errors.length - 1]).not.toBe(null);
		expect(errors[errors.length - 1].code).toBe('DISCONNECTED');

		// Reconnect (debounced with jitter - wait for it)
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 250));

		// Should have re-fetched (second sendQueued call)
		expect(sendQueuedFn).toHaveBeenCalledTimes(2);
		const secondSent = sendQueuedFn.mock.calls[1][0];
		expect(secondSent.stream).toBe(true);

		// Now the second request succeeds
		simulateRpcResponse(secondSent.id, {
			ok: true,
			data: { status: 'recovered' },
			topic: 'recover'
		});

		const lastValue = values[values.length - 1];
		expect(lastValue).toEqual({ status: 'recovered' });

		unsub();
	});
});

/**
 * Load a client whose events are batched per animation frame (the path is
 * chosen at module load, from a window with requestAnimationFrame) and run
 * `body` with a function that flushes the pending frame.
 */
async function withAnimationFrames(body) {
	const rafCallbacks = [];
	const hadWindow = 'window' in globalThis;
	const origWindow = globalThis.window;
	const origRaf = globalThis.requestAnimationFrame;
	const origCancel = globalThis.cancelAnimationFrame;
	if (!hadWindow) globalThis.window = /** @type {any} */ ({});
	globalThis.requestAnimationFrame = (cb) => { rafCallbacks.push(cb); return rafCallbacks.length; };
	globalThis.cancelAnimationFrame = () => {};
	try {
		vi.resetModules();
		const mod = await import('../src/client.js');
		const frame = () => {
			const pending = rafCallbacks.splice(0);
			expect(pending).toHaveLength(1);
			pending[0]();
		};
		await body(mod, frame);
	} finally {
		globalThis.requestAnimationFrame = origRaf;
		globalThis.cancelAnimationFrame = origCancel;
		if (hadWindow) globalThis.window = origWindow; else delete globalThis.window;
	}
}

// - __stream() optimistic updates ---------------------------------------------

describe('__stream() optimistic', () => {
	for (const browser of [false, true]) {
		it.each([
			['crud', [{ id: 'a' }], 'created', { id: 'b' }, { id: 'c' }, [{ id: 'a' }, { id: 'c' }]],
			['latest', ['old', 'a'], 'push', 'b', 'c', ['a', 'c']],
			['set', 'a', 'set', 'b', 'c', 'c'],
			['presence', [{ key: 'u1', name: 'A' }], 'join', { key: 'me', name: 'Me' }, { key: 'u2', name: 'B' }, [{ key: 'u1', name: 'A' }, { key: 'u2', name: 'B' }]],
			['cursor', [{ key: 'c1', x: 1 }], 'update', { key: 'me', x: 2 }, { key: 'c2', x: 3 }, [{ key: 'c1', x: 1 }, { key: 'c2', x: 3 }]]
		])('retains accepted %s events after manual rollback (' + (browser ? 'animation frame' : 'Node') + ')', async (merge, initial, event, local, accepted, expected) => {
			async function run(mod, frame) {
				const topic = 'manual-' + merge;
				const stream = mod.__stream('manual/' + merge, { merge, key: 'id', max: 2 });
				const seen = [];
				const off = stream.subscribe(v => seen.push(v));
				try {
					await flush();
					const request = sendQueuedFn.mock.calls.at(-1)[0];
					simulateRpcResponse(request.id, { ok: true, topic, merge, data: initial, seq: 11 });
					const rollback = stream.optimistic(event, local);
					simulateTopicMessage(topic, { event, data: accepted, seq: 12 });
					frame();
					rollback();
					expect(stream.current).toEqual(expected);
					expect(seen.at(-1)).toEqual(expected);
					const countAfterRollback = seen.length;
					rollback();
					expect(stream.current).toEqual(expected);
					expect(seen.length).toBe(countAfterRollback);
				} finally { off(); }
			}
			if (browser) await withAnimationFrames(run);
			else await run({ __stream }, () => {});
		});
	}

	it.each([true, false])('keeps duplicate latest samples when overlapping rollbacks settle (earliest first %s)', async earliestFirst => {
		const stream = __stream('manual/overlap', { merge: 'latest', max: 3 }).hydrate(['a', 'b']);
		const seen = [];
		const off = stream.subscribe(v => seen.push(v));
		try {
			await flush();
			const request = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(request.id, { ok: true, topic: 'overlap', merge: 'latest', data: ['a', 'b'] });
			const first = stream.optimistic('push', 'x');
			simulateTopicMessage('overlap', { event: 'push', data: 'c', seq: 1 });
			const second = stream.optimistic('push', 'x');
			simulateTopicMessage('overlap', { event: 'push', data: 'x', seq: 2 });
			expect(stream.current).toEqual(['c', 'x', 'x']);
			expect(seen.at(-1)).toEqual(['c', 'x', 'x']);
			if (earliestFirst) {
				first();
				expect(stream.current).toEqual(['c', 'x', 'x']);
				expect(seen.at(-1)).toEqual(['c', 'x', 'x']);
				second();
			} else {
				second();
				expect(stream.current).toEqual(['x', 'c', 'x']);
				expect(seen.at(-1)).toEqual(['x', 'c', 'x']);
				first();
			}
			expect(stream.current).toEqual(['b', 'c', 'x']);
			expect(seen.at(-1)).toEqual(['b', 'c', 'x']);
		} finally { off(); }
	});

	it.each([false, true])('preserves local and authoritative CRUD arrival order through a later rollback (prepend %s)', async prepend => {
		const stream = __stream('manual/ordered', { merge: 'crud', key: 'id', max: 2, prepend });
		const off = stream.subscribe(() => {});
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(sent.id, { ok: true, topic: 'ordered-manual', merge: 'crud', data: [] });
			const first = stream.optimistic('created', { id: 'b' });
			simulateTopicMessage('ordered-manual', { event: 'created', data: { id: 'c' }, seq: 1 });
			const second = stream.optimistic('created', { id: 'd' });
			second();
			expect(stream.current.map(row => row.id)).toEqual(prepend ? ['c', 'b'] : ['b', 'c']);
			first();
			expect(stream.current).toEqual([{ id: 'c' }]);
		} finally { off(); }
	});

	it('rebuilds capped CRUD from the retained server window after an overlapping rollback', async () => {
		const stream = __stream('manual/keep-capacity', { merge: 'crud', key: 'id', max: 2 });
		const off = stream.subscribe(() => {});
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(sent.id, { ok: true, topic: 'keep-capacity', merge: 'crud', data: [{ id: 'a' }, { id: 'b' }] });
			const first = stream.optimistic('deleted', { id: 'b' });
			const second = stream.optimistic('created', { id: 'd' });
			simulateTopicMessage('keep-capacity', { event: 'created', data: { id: 'c' }, seq: 1 });
			second();
			expect(stream.current.map(row => row.id)).toEqual(['c']);
			first();
			expect(stream.current.map(row => row.id)).toEqual(['b', 'c']);
		} finally { off(); }
	});

	it.each([false, true])('keeps the authoritative window through three overlapping CRUD rollbacks (prepend %s)', async prepend => {
		const stream = __stream('manual/three', { merge: 'crud', key: 'id', max: 2, prepend });
		const off = stream.subscribe(() => {});
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(sent.id, { ok: true, topic: 'three-manual', merge: 'crud', data: [{ id: 'a' }, { id: 'b' }] });
			const showA = stream.optimistic('deleted', { id: 'a' });
			const showB = stream.optimistic('deleted', { id: 'b' });
			simulateTopicMessage('three-manual', { event: 'created', data: { id: 'w' } });
			const removeR = stream.optimistic('created', { id: 'r' });
			showA();
			expect(stream.current.map(row => row.id)).toEqual(prepend ? ['r', 'w'] : ['w', 'r']);
			removeR();
			expect(stream.current.map(row => row.id)).toEqual(prepend ? ['w', 'a'] : ['w']);
			showB();
			expect(stream.current.map(row => row.id)).toEqual(prepend ? ['w', 'a'] : ['b', 'w']);
		} finally { off(); }
	});

	it.each([false, true])('discards evicted wire samples with two rollback handles (release latest first %s)', async releaseLatest => {
		const stream = __stream('manual/retention', { merge: 'latest', max: 2 });
		const seen = [];
		const off = stream.subscribe(v => seen.push(v));
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(sent.id, { ok: true, topic: 'retention', merge: 'latest', data: [] });
			const first = stream.optimistic('push', 'first');
			const second = stream.optimistic('push', 'second');
			if (releaseLatest) second();
			let reads = 0;
			for (let i = 0; i < 256; i++) {
				simulateTopicMessage('retention', { get event() { reads++; return 'push'; }, data: i, seq: i + 1 });
			}
			const before = reads;
			first();
			second();
			expect(reads).toBe(before);
			expect(stream.current).toEqual([254, 255]);
			expect(seen.at(-1)).toEqual([254, 255]);
		} finally { off(); }
	});

	it.each(['deleted', 'updated'])('accepts a server update after a local %s even if the display cannot apply it directly', async event => {
		const stream = __stream('manual/authoritative', { merge: 'crud', key: 'id', rowVersion: 'v' });
		const off = stream.subscribe(() => {});
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(sent.id, { ok: true, topic: 'authoritative', merge: 'crud', data: [{ id: 'a', v: 1 }, { id: 'b', v: 1 }] });
			const rollback = stream.optimistic(event, { id: 'a', v: 10 });
			simulateTopicMessage('authoritative', { event: 'updated', data: { id: 'a', v: 2 }, seq: 1 });
			expect(stream.current).toEqual([{ id: 'a', v: 2 }, { id: 'b', v: 1 }]);
			rollback();
			expect(stream.current).toEqual([{ id: 'a', v: 2 }, { id: 'b', v: 1 }]);
		} finally { off(); }
	});

	it('preserves both same-key server confirmation and a later authoritative snapshot', async () => {
		const stream = __stream('manual/snapshot', { merge: 'crud', key: 'id' });
		const off = stream.subscribe(() => {});
		try {
			await flush();
			const request = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(request.id, { ok: true, topic: 'confirmed', merge: 'crud', data: [] });
			const first = stream.optimistic('created', { id: 'a', v: 'pending' });
			simulateTopicMessage('confirmed', { event: 'created', data: { id: 'a', v: 'server' }, seq: 1 });
			first();
			expect(stream.current).toEqual([{ id: 'a', v: 'server' }]);
			const updated = stream.optimistic('created', { id: 'b', v: 'pending' });
			simulateTopicMessage('confirmed', { event: 'updated', data: { id: 'b', v: 'confirmed' }, seq: 2 });
			updated();
			expect(stream.current).toEqual([{ id: 'a', v: 'server' }, { id: 'b', v: 'confirmed' }]);
			const second = stream.optimistic('deleted', { id: 'a' });
			stream.hydrate([{ id: 'from snapshot' }]);
			second();
			expect(stream.current).toEqual([{ id: 'from snapshot' }]);
		} finally { off(); }
	});

	it('keeps a successful queued change after an independent manual rollback', async () => {
		const stream = __stream('manual/mutate', { merge: 'crud', key: 'id' }).hydrate([{ id: 'a' }]);
		const rollback = stream.optimistic('created', { id: 'b' });
		await stream.mutate(() => Promise.resolve(), { event: 'created', data: { id: 'c' } });
		rollback();
		expect(stream.current).toEqual([{ id: 'a' }, { id: 'c' }]);
	});

	it('admits a successful ordered presence change once and keeps it through rollback', async () => {
		const stream = __stream('manual/settle-presence', { merge: 'presence' }).hydrate([{ key: 'a' }]);
		const seen = [];
		const off = stream.subscribe(value => seen.push(value));
		try {
			const rollback = stream.optimistic('join', { key: 'local' });
			await stream.mutate(() => Promise.resolve(), {
				event: 'update',
				data: { key: 'a', online: true, _p: 'publisher', _n: 7 }
			});
			rollback();
			expect(seen.at(-1)).toEqual([{ key: 'a', online: true }]);
		} finally { off(); }
	});

	it('keeps cursor publisher order when a successful mutate graduates against the baseline', async () => {
		const base = { key: 'a', x: 5, _p: 'publisher', _n: 5 };
		const stream = __stream('manual/settle-cursor', { merge: 'cursor' }).hydrate([base]);
		const seen = [];
		const off = stream.subscribe(value => seen.push(value));
		try {
			const local = { key: 'a', x: 10, _p: 'local', _n: 2 };
			const rollback = stream.optimistic('update', local);
			// This is superseded by the authoritative sample, so it does not
			// confirm the independent optimistic update.
			await stream.mutate(() => Promise.resolve(), {
				event: 'update',
				data: { key: 'a', x: 3, _p: 'publisher', _n: 3 }
			});
			expect(seen.at(-1)).toEqual([local]);
			rollback();
			expect(seen.at(-1)).toEqual([base]);
		} finally { off(); }
	});

	it.each([
		['crud', 'refreshed', 'created', [{ id: 'a' }], { id: 'local' }, [{ id: 'result' }]],
		['presence', 'set', 'join', [{ key: 'a' }], { key: 'local' }, [{ key: 'result' }]],
		['cursor', 'set', 'update', [{ key: 'a' }], { key: 'local' }, [{ key: 'result' }]],
		['latest', 'refreshed', 'push', ['a'], 'local', ['result']]
	])('supersedes earlier manual edits on a successful queued %s snapshot', async (merge, event, edit, initial, local, result) => {
		const stream = __stream('manual/settle-snapshot-' + merge, { merge }).hydrate(initial);
		const seen = [];
		const off = stream.subscribe(value => seen.push(value));
		try {
			const rollback = stream.optimistic(edit, local);
			await stream.mutate(() => Promise.resolve(), { event, data: result });
			expect(seen.at(-1)).toEqual(result);
			const count = seen.length;
			rollback();
			expect(seen.length).toBe(count);
			expect(seen.at(-1)).toEqual(result);
		} finally { off(); }
	});

	it.each(['hydrate', 'loader'])('lets a %s snapshot supersede an immediate manual edit before the next browser frame', async kind => {
		await withAnimationFrames(async (mod, frame) => {
			const stream = mod.__stream('manual/queued-snapshot', { merge: 'crud', key: 'id' });
			const off = stream.subscribe(() => {});
			try {
				await flush();
				const request = sendQueuedFn.mock.calls.at(-1)[0];
				const rollback = stream.optimistic('created', { id: 'b' });
				expect(stream.current).toEqual([{ id: 'b' }]);
				const data = [{ id: 'snapshot' }];
				if (kind === 'hydrate') stream.hydrate(data);
				else simulateRpcResponse(request.id, { ok: true, topic: 'queued-snapshot', merge: 'crud', data });
				expect(stream.current).toEqual(data);
				rollback();
				expect(stream.current).toEqual(data);
			} finally { off(); }
		});
	});

	it('drains earlier and later wire data around an immediate manual rollback', async () => {
		await withAnimationFrames(async (mod, frame) => {
			const stream = mod.__stream('manual/cancel', { merge: 'crud', key: 'id' });
			const off = stream.subscribe(() => {});
			try {
				await flush();
				const request = sendQueuedFn.mock.calls.at(-1)[0];
				simulateRpcResponse(request.id, { ok: true, topic: 'cancel', merge: 'crud', data: [{ id: 'a' }] });
				simulateTopicMessage('cancel', { event: 'created', data: { id: 'first' }, seq: 11 });
				const rollback = stream.optimistic('created', { id: 'b' });
				expect(stream.current.map(row => row.id)).toEqual(['a', 'first', 'b']);
				simulateTopicMessage('cancel', { event: 'created', data: { id: 'c' }, seq: 12 });
				rollback();
				expect(stream.current.map(row => row.id)).toEqual(['a', 'first', 'c']);
			} finally { off(); }
		});
	});

	it.each([false, true])('does not re-insert a server-evicted crud row when a server updated arrives during a local delete (prepend %s)', async prepend => {
		const stream = __stream('manual/evicted-update', { merge: 'crud', key: 'id', max: 2, prepend });
		const seen = [];
		const off = stream.subscribe(v => seen.push(v));
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(sent.id, { ok: true, topic: 'evicted-update', merge: 'crud', data: [{ id: 'a', v: 1 }, { id: 'b', v: 1 }] });
			const kept = prepend ? 'a' : 'b';
			const evicted = prepend ? 'b' : 'a';
			const rb = stream.optimistic('deleted', { id: kept });
			simulateTopicMessage('evicted-update', { event: 'created', data: { id: 'c', v: 1 }, seq: 1 });
			simulateTopicMessage('evicted-update', { event: 'updated', data: { id: evicted, v: 2 }, seq: 2 });
			rb();
			const expected = prepend ? [{ id: 'c', v: 1 }, { id: 'a', v: 1 }] : [{ id: 'b', v: 1 }, { id: 'c', v: 1 }];
			expect(stream.current).toEqual(expected);
			expect(seen.at(-1)).toEqual(expected);
		} finally { off(); }
	});

	it.each([false, true])('does not revive a server-evicted crud row via a surviving local update after another rollback (prepend %s)', async prepend => {
		const stream = __stream('manual/evicted-local-update', { merge: 'crud', key: 'id', max: 2, prepend });
		const seen = [];
		const off = stream.subscribe(v => seen.push(v));
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(sent.id, { ok: true, topic: 'evicted-local-update', merge: 'crud', data: [{ id: 'a', v: 1 }, { id: 'b', v: 1 }] });
			const evicted = prepend ? 'b' : 'a';
			const kept = prepend ? 'a' : 'b';
			stream.optimistic('updated', { id: evicted, v: 2 });
			simulateTopicMessage('evicted-local-update', { event: 'created', data: { id: 'c', v: 1 }, seq: 1 });
			const rb2 = stream.optimistic('created', { id: 'd', v: 1 });
			simulateTopicMessage('evicted-local-update', { event: 'deleted', data: { id: 'c' }, seq: 2 });
			rb2();
			expect(stream.current).toEqual([{ id: kept, v: 1 }]);
			expect(seen.at(-1)).toEqual([{ id: kept, v: 1 }]);
		} finally { off(); }
	});

	it('preserves ordered presence updates and keeps server peers across presence optimistic rollbacks', async () => {
		const stream = __stream('manual/presence-ordered', { merge: 'presence' });
		const seen = [];
		const off = stream.subscribe(v => seen.push(v));
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(sent.id, { ok: true, topic: 'presence-ordered', merge: 'presence', data: [{ key: 'u1', name: 'Alice' }] });
			const rbJoin = stream.optimistic('join', { key: 'me', name: 'Me' });
			const rbTyping = stream.optimistic('update', { key: 'u1', draft: true });
			simulateTopicMessage('presence-ordered', { event: 'join', data: { key: 'u2', name: 'Bob' }, seq: 1 });
			// Ordered field delta for u2 (seq 2 accepted, stale seq 1 rejected even while rollback tracker is active).
			simulateTopicMessage('presence-ordered', { event: 'update', data: { key: 'u2', typing: true, _p: 'pub1', _n: 2 }, seq: 2 });
			simulateTopicMessage('presence-ordered', { event: 'update', data: { key: 'u2', typing: false, _p: 'pub1', _n: 1 }, seq: 3 });

			rbJoin();
			expect(stream.current).toEqual([
				{ key: 'u1', name: 'Alice', draft: true },
				{ key: 'u2', name: 'Bob', typing: true }
			]);
			expect(seen.at(-1)).toEqual(stream.current);

			rbTyping();
			expect(stream.current).toEqual([
				{ key: 'u1', name: 'Alice' },
				{ key: 'u2', name: 'Bob', typing: true }
			]);
			expect(seen.at(-1)).toEqual(stream.current);
		} finally { off(); }
	});

	it('preserves ordered cursor samples and keeps sibling cursors across cursor optimistic rollbacks', async () => {
		const stream = __stream('manual/cursor-ordered', { merge: 'cursor' });
		const seen = [];
		const off = stream.subscribe(v => seen.push(v));
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(sent.id, { ok: true, topic: 'cursor-ordered', merge: 'cursor', data: [{ key: 'c1', x: 1, y: 1 }] });
			const rbRemove = stream.optimistic('remove', { key: 'c1' });
			const rbMe = stream.optimistic('update', { key: 'me', x: 10, y: 20 });
			simulateTopicMessage('cursor-ordered', { event: 'update', data: { key: 'c2', x: 5, y: 6, _p: 'p2', _n: 3 }, seq: 1 });
			simulateTopicMessage('cursor-ordered', { event: 'update', data: { key: 'c2', x: 0, y: 0, _p: 'p2', _n: 2 }, seq: 2 });

			rbMe();
			expect(stream.current).toEqual([{ key: 'c2', x: 5, y: 6, _p: 'p2', _n: 3 }]);
			expect(seen.at(-1)).toEqual(stream.current);

			rbRemove();
			expect(stream.current).toEqual([
				{ key: 'c1', x: 1, y: 1 },
				{ key: 'c2', x: 5, y: 6, _p: 'p2', _n: 3 }
			]);
			expect(seen.at(-1)).toEqual(stream.current);
		} finally { off(); }
	});

	it.each([
		['crud', [{ id: 'a' }], 'refreshed', [{ id: 'x' }], 'created', { id: 'b' }, [{ id: 'a' }, { id: 'b' }]],
		['latest', ['a'], 'refreshed', ['x'], 'push', 'b', ['a', 'b']],
		['presence', [{ key: 'u1' }], 'set', [{ key: 'x' }], 'join', { key: 'u2' }, [{ key: 'u1' }, { key: 'u2' }]],
		['cursor', [{ key: 'c1', x: 1 }], 'set', [{ key: 'x', x: 9 }], 'update', { key: 'c2', x: 2 }, [{ key: 'c1', x: 1 }, { key: 'c2', x: 2 }]]
	])('tracks and rolls back whole-list optimistic %s/%s while keeping later server events', async (merge, initial, localEvent, localRows, serverEvent, serverData, expected) => {
		const topic = 'whole-' + merge + '-' + localEvent;
		const stream = __stream('manual/' + topic, { merge, key: 'id' });
		const seen = [];
		const off = stream.subscribe(v => seen.push(v));
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(sent.id, { ok: true, topic, merge, data: initial, seq: 1 });
			const rb = stream.optimistic(localEvent, localRows);
			expect(stream.current).toEqual(localRows);
			expect(seen.at(-1)).toEqual(localRows);

			simulateTopicMessage(topic, { event: serverEvent, data: serverData, seq: 2 });
			rb();
			expect(stream.current).toEqual(expected);
			expect(seen.at(-1)).toEqual(expected);

			// Server whole-list replacement supersedes a local whole-list optimistic edit.
			const rb2 = stream.optimistic(localEvent, localRows);
			simulateTopicMessage(topic, { event: localEvent, data: initial, seq: 3 });
			const countBefore = seen.length;
			rb2();
			expect(stream.current).toEqual(initial);
			expect(seen.length).toBe(countBefore);
		} finally { off(); }
	});

	it('keeps whole-list order and server removals through an independent rollback', async () => {
		const topic = 'whole-crud-reconcile';
		const stream = __stream('manual/' + topic, { merge: 'crud' });
		const seen = [];
		const off = stream.subscribe(value => seen.push(value));
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls.at(-1)[0];
			const initial = [{ id: 'a' }, { id: 'b' }, { id: 'hidden' }];
			simulateRpcResponse(sent.id, { ok: true, topic, merge: 'crud', data: initial });
			const refresh = stream.optimistic('refreshed', [{ id: 'b' }, { id: 'a' }, { id: 'drop' }]);
			const update = stream.optimistic('updated', { id: 'a', draft: true });
			const extra = stream.optimistic('created', { id: 'extra' });
			simulateTopicMessage(topic, { event: 'updated', data: { id: 'hidden', v: 2 }, seq: 1 });
			simulateTopicMessage(topic, { event: 'deleted', data: { id: 'drop' }, seq: 2 });
			extra();
			expect(seen.at(-1)).toEqual([{ id: 'b' }, { id: 'a', draft: true }]);
			update();
			expect(seen.at(-1)).toEqual([{ id: 'b' }, { id: 'a' }]);
			refresh();
			expect(seen.at(-1)).toEqual([{ id: 'a' }, { id: 'b' }, { id: 'hidden', v: 2 }]);
		} finally { off(); }
	});

	it('updates only accepted presence fields in an optimistic roster and keeps a later leave', async () => {
		const topic = 'whole-presence-reconcile';
		const stream = __stream('manual/' + topic, { merge: 'presence', max: 3, prepend: true });
		const seen = [];
		const off = stream.subscribe(value => seen.push(value));
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(sent.id, { ok: true, topic, merge: 'presence', data: [{ key: 'a', name: 'Server' }] });
			const set = stream.optimistic('set', [{ key: 'drop' }, { key: 'a', name: 'Local' }]);
			const extra = stream.optimistic('join', { key: 'extra' });
			simulateTopicMessage(topic, { event: 'update', data: { key: 'a', typing: true, _p: 'p', _n: 2 }, seq: 1 });
			simulateTopicMessage(topic, { event: 'update', data: { key: 'a', typing: false, idle: true, _p: 'p', _n: 1 }, seq: 2 });
			simulateTopicMessage(topic, { event: 'leave', data: { key: 'drop' }, seq: 3 });
			extra();
			expect(seen.at(-1)).toEqual([{ key: 'a', name: 'Local', typing: true, idle: true }]);
			set();
			expect(seen.at(-1)).toEqual([{ key: 'a', name: 'Server', typing: true, idle: true }]);
		} finally { off(); }
	});

	it('returns to the single-merge fast path after an unconfirmed optimistic create handle is finalized', async () => {
		const originalFR = globalThis.FinalizationRegistry;
		const registered = [];
		globalThis.FinalizationRegistry = class StubFinalizationRegistry {
			constructor(cb) { this.cb = cb; }
			register(_target, heldValue, token) { registered.push({ cb: this.cb, heldValue, token, active: true }); }
			unregister(token) { for (const r of registered) if (r.token === token) r.active = false; }
		};
		try {
			const stream = __stream('manual/finalized-fast-path', { merge: 'crud', key: 'id' });
			const seen = [];
			const off = stream.subscribe(v => seen.push(v));
			try {
				await flush();
				const sent = sendQueuedFn.mock.calls.at(-1)[0];
				simulateRpcResponse(sent.id, { ok: true, topic: 'finalized-fast-path', merge: 'crud', data: [{ id: 'a' }] });

				// Measure baseline envelope.data reads on the untracked single-merge fast path.
				const countReads = (row, seq) => {
					let reads = 0;
					simulateTopicMessage('finalized-fast-path', {
						event: 'created',
						get data() { reads++; return row; },
						seq
					});
					return reads;
				};
				const baselineReads = countReads({ id: 'base-1' }, 1);

				// Create with a temporary id whose handle is dropped and never confirmed by the server.
				stream.optimistic('created', { id: 'temp-1' });
				expect(stream.current).toEqual([{ id: 'a' }, { id: 'base-1' }, { id: 'temp-1' }]);
				expect(registered.length).toBeGreaterThan(0);

				// While the handle is live, the tracked path reads the envelope for both base and display.
				const trackedReads = countReads({ id: 'during-1' }, 2);
				expect(trackedReads).toBeGreaterThan(baselineReads);

				// Simulate garbage collection of the dropped rollback handle.
				for (const entry of registered) if (entry.active) entry.cb(entry.heldValue);
				await Promise.resolve();

				// Future server events return to the exact single-merge fast path.
				const afterFinalizeReads = countReads({ id: 'server-1' }, 3);
				expect(afterFinalizeReads).toBe(baselineReads);
				expect(stream.current).toEqual([
					{ id: 'a' }, { id: 'base-1' }, { id: 'temp-1' }, { id: 'during-1' }, { id: 'server-1' }
				]);
				expect(seen.at(-1)).toEqual(stream.current);
			} finally { off(); }
		} finally {
			globalThis.FinalizationRegistry = originalFR;
		}
	});

	it('optimistic created immediately adds item to store', async () => {
		const store = __stream('opt/items', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ id: 1, name: 'A' }],
			topic: 'opt-items',
			merge: 'crud',
			key: 'id'
		});

		// Apply optimistic create
		const rollback = store.optimistic('created', { id: 'temp', name: 'Optimistic' });
		const afterOpt = values[values.length - 1];
		expect(afterOpt).toEqual([{ id: 1, name: 'A' }, { id: 'temp', name: 'Optimistic' }]);

		// Rollback
		rollback();
		const afterRollback = values[values.length - 1];
		expect(afterRollback).toEqual([{ id: 1, name: 'A' }]);

		unsub();
	});

	it('server event with same key replaces optimistic entry (no duplicate)', async () => {
		const store = __stream('opt/dedup', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [],
			topic: 'opt-dedup',
			merge: 'crud',
			key: 'id'
		});

		// Add optimistic item
		store.optimistic('created', { id: 'temp-1', name: 'Pending' });

		// Server publishes created with the same key
		simulateTopicMessage('opt-dedup', {
			event: 'created',
			data: { id: 'temp-1', name: 'Confirmed' }
		});

		const last = values[values.length - 1];
		// Should replace, not duplicate
		expect(last).toEqual([{ id: 'temp-1', name: 'Confirmed' }]);

		unsub();
	});

	it('optimistic set replaces value, rollback restores', async () => {
		const store = __stream('opt/set', { merge: 'set' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: { count: 10 },
			topic: 'opt-set-topic',
			merge: 'set'
		});

		const rollback = store.optimistic('set', { count: 11 });
		expect(values[values.length - 1]).toEqual({ count: 11 });

		rollback();
		expect(values[values.length - 1]).toEqual({ count: 10 });

		unsub();
	});

	it('optimistic updated snapshots previous, rollback restores', async () => {
		const store = __stream('opt/upd', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ id: 1, name: 'Old' }],
			topic: 'opt-upd-topic',
			merge: 'crud',
			key: 'id'
		});

		const rollback = store.optimistic('updated', { id: 1, name: 'New' });
		expect(values[values.length - 1]).toEqual([{ id: 1, name: 'New' }]);

		rollback();
		expect(values[values.length - 1]).toEqual([{ id: 1, name: 'Old' }]);

		unsub();
	});
});

// - __stream() mutate (optimistic + auto-rollback) ---------------------------

describe('__stream() mutate', () => {
	async function setupCrudStream(path, topic, initial = []) {
		const store = __stream(path, { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: initial, topic, merge: 'crud', key: 'id' });
		return { store, values, unsub, topic };
	}

	it('event-based: returns asyncOp result on success and leaves store at optimistic state', async () => {
		const ctx = await setupCrudStream('mut/items', 'mut-items', [{ id: 1, name: 'A' }]);

		const result = await ctx.store.mutate(
			() => Promise.resolve({ id: 't1', name: 'New', serverField: true }),
			{ event: 'created', data: { id: 't1', name: 'New' } }
		);
		expect(result).toEqual({ id: 't1', name: 'New', serverField: true });
		expect(ctx.values[ctx.values.length - 1]).toEqual([
			{ id: 1, name: 'A' },
			{ id: 't1', name: 'New' }
		]);
		ctx.unsub();
	});

	it('a set stream that holds null takes a live event while a mutate is pending', async () => {
		const store = __stream('mut/setnull', { merge: 'set' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: null, topic: 'mut-setnull', merge: 'set' });
		let resolve;
		const op = store.mutate(() => new Promise((r) => { resolve = r; }), { event: 'set', data: 'mine' });
		expect(values[values.length - 1]).toBe('mine');
		simulateTopicMessage('mut-setnull', { event: 'set', data: 'theirs' });
		expect(getAssertionCounters().get('realtime/optimistic.queue.serverValue-iff-nonempty')).toBeUndefined();
		resolve('ok');
		await op;
		expect(values[values.length - 1]).toBe('theirs');
		unsub();
	});

	it('event-based: rolls back and throws when asyncOp rejects', async () => {
		const ctx = await setupCrudStream('mut/fail', 'mut-fail', [{ id: 1, name: 'A' }]);

		await expect(
			ctx.store.mutate(
				() => Promise.reject(new Error('rpc failed')),
				{ event: 'created', data: { id: 't1', name: 'New' } }
			)
		).rejects.toThrow('rpc failed');
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1, name: 'A' }]);
		ctx.unsub();
	});

	it('event-based: server event with same key reconciles after asyncOp succeeds', async () => {
		const ctx = await setupCrudStream('mut/recon', 'mut-recon', []);

		const opPromise = ctx.store.mutate(
			() => new Promise((r) => setTimeout(() => r({ id: 't1', name: 'Real' }), 10)),
			{ event: 'created', data: { id: 't1', name: 'Pending' } }
		);
		// Optimistic value present immediately
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 't1', name: 'Pending' }]);

		// Server publishes the confirmed version with the same key
		simulateTopicMessage('mut-recon', { event: 'created', data: { id: 't1', name: 'Confirmed' } });
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 't1', name: 'Confirmed' }]);

		await opPromise;
		// Store still reflects the server's confirmed version (asyncOp success leaves it alone)
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 't1', name: 'Confirmed' }]);
		ctx.unsub();
	});

	it('free-form mutator (returns new value) applies and rolls back on failure', async () => {
		const ctx = await setupCrudStream('mut/free', 'mut-free', [{ id: 1, name: 'A' }, { id: 2, name: 'B' }]);

		await expect(
			ctx.store.mutate(
				() => Promise.reject(new Error('boom')),
				(current) => current.filter((t) => t.id !== 2)
			)
		).rejects.toThrow('boom');
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1, name: 'A' }, { id: 2, name: 'B' }]);
		ctx.unsub();
	});

	it('free-form mutator (in-place mutation, returns void) is supported', async () => {
		const ctx = await setupCrudStream('mut/inplace', 'mut-inplace', [{ id: 1, name: 'A' }]);

		const result = await ctx.store.mutate(
			() => Promise.resolve('ok'),
			(draft) => { draft.push({ id: 2, name: 'B' }); }
		);
		expect(result).toBe('ok');
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1, name: 'A' }, { id: 2, name: 'B' }]);
		ctx.unsub();
	});

	it('free-form mutator: in-place push is rolled back on failure', async () => {
		// NOTE: snapshot is shallow (slice for arrays). Top-level shape changes
		// (push, pop, filter, splice on the array) are rolled back; in-place
		// mutations of individual items (e.g. draft[0].name = 'x') ARE NOT,
		// because the snapshot and the items share references. Documented in
		// the JSDoc; apps mutating item fields in place should return a new
		// item object instead.
		const ctx = await setupCrudStream('mut/inplace-fail', 'mut-inplace-fail', [{ id: 1 }, { id: 2 }]);

		await expect(
			ctx.store.mutate(
				() => Promise.reject(new Error('nope')),
				(draft) => { draft.push({ id: 3 }); }
			)
		).rejects.toThrow('nope');
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1 }, { id: 2 }]);
		ctx.unsub();
	});

	it('asyncOp returning a sync value works (Promise.resolve wrap)', async () => {
		const ctx = await setupCrudStream('mut/sync', 'mut-sync');

		const result = await ctx.store.mutate(
			() => 42,
			{ event: 'created', data: { id: 't1' } }
		);
		expect(result).toBe(42);
		ctx.unsub();
	});

	it('asyncOp throwing synchronously rolls back and re-throws', async () => {
		const ctx = await setupCrudStream('mut/throw', 'mut-throw', [{ id: 1 }]);

		await expect(
			ctx.store.mutate(
				() => { throw new Error('sync throw'); },
				{ event: 'created', data: { id: 't1' } }
			)
		).rejects.toThrow('sync throw');
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1 }]);
		ctx.unsub();
	});

	it('sends its call before subscribers react to the optimistic change', async () => {
		const ctx = await setupCrudStream('mut/order', 'mut-order', [{ id: 1 }]);
		const save = __rpc('mut/save');
		const follow = __rpc('mut/follow');
		let followed = false;
		const unsub = ctx.store.subscribe((v) => {
			if (!followed && Array.isArray(v) && v.some((row) => row.id === 't1')) {
				followed = true;
				follow('after-t1').catch(() => {});
			}
		});
		const before = sendQueuedFn.mock.calls.length;
		const op = ctx.store.mutate(() => save({ id: 't1' }), { event: 'created', data: { id: 't1' } });
		expect(followed).toBe(true);
		const frames = sendQueuedFn.mock.calls.slice(before).map((c) => c[0]).filter((f) => f && f.rpc);
		// The frame that caused the change is on the wire ahead of the frame a
		// subscriber sent in reaction to it.
		expect(frames.map((f) => f.rpc)).toEqual(['mut/save', 'mut/follow']);
		simulateRpcResponse(frames[0].id, { ok: true, data: 'saved' });
		simulateRpcResponse(frames[1].id, { ok: true, data: 'ok' });
		expect(await op).toBe('saved');
		unsub();
		ctx.unsub();
	});

	it('an optimistic change that throws rejects with no call sent and nothing queued', async () => {
		const ctx = await setupCrudStream('mut/change-throws', 'mut-change-throws', [{ id: 1 }]);
		const save = __rpc('mut/save-throwing-change');
		const before = sendQueuedFn.mock.calls.length;
		let called = false;
		await expect(
			ctx.store.mutate(
				() => { called = true; return save({ id: 't1' }); },
				() => { throw new Error('change threw'); }
			)
		).rejects.toThrow('change threw');
		expect(called).toBe(false);
		expect(sendQueuedFn.mock.calls.slice(before).filter((c) => c[0] && c[0].rpc)).toEqual([]);
		// Nothing is left in the queue: a server event applies directly instead
		// of replaying the throwing change over it.
		simulateTopicMessage('mut-change-throws', { event: 'created', data: { id: 2 } });
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1 }, { id: 2 }]);
		ctx.unsub();
	});

	it('a subscriber that throws on the optimistic change does not fail the call it follows', async () => {
		const ctx = await setupCrudStream('mut/sub-throws', 'mut-sub-throws', [{ id: 1 }]);
		const save = __rpc('mut/save-throwing-sub');
		const report = vi.fn();
		vi.stubGlobal('reportError', report);
		let thrown = false;
		const unsub = ctx.store.subscribe((v) => {
			if (!thrown && Array.isArray(v) && v.some((row) => row.id === 't1')) {
				thrown = true;
				throw new Error('subscriber threw');
			}
		});
		try {
			const before = sendQueuedFn.mock.calls.length;
			const op = ctx.store.mutate(() => save({ id: 't1' }), { event: 'created', data: { id: 't1' } });
			const frames = sendQueuedFn.mock.calls.slice(before).map((c) => c[0]).filter((f) => f && f.rpc);
			expect(frames.map((f) => f.rpc)).toEqual(['mut/save-throwing-sub']);
			expect(thrown).toBe(true);
			expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: 'subscriber threw' }));
			simulateRpcResponse(frames[0].id, { ok: true, data: 'saved' });
			expect(await op).toBe('saved');
			// The entry settled: a later server event applies over the confirmed state.
			simulateTopicMessage('mut-sub-throws', { event: 'created', data: { id: 2 } });
			expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1 }, { id: 't1' }, { id: 2 }]);
		} finally {
			vi.unstubAllGlobals();
			unsub();
			ctx.unsub();
		}
	});

	/** The rpc frames sent since `before`. */
	const rpcFramesSince = (before) => sendQueuedFn.mock.calls.slice(before).map((c) => c[0]).filter((f) => f && f.rpc);

	it.each([
		['succeeds', { ok: true, data: 'a' }],
		['fails', { ok: false, code: 'A_FAILED', error: 'a failed' }]
	])('another queued change that throws on replay is hidden while a mutate %s', async (_outcome, replyA) => {
		const ctx = await setupCrudStream('mut/replay-throws', 'mut-replay-throws', [{ id: 1 }]);
		const report = vi.fn();
		vi.stubGlobal('reportError', report);
		try {
			const before = sendQueuedFn.mock.calls.length;
			// B leaves the rows as they are, so it touches no key and no server
			// event supersedes it; it throws once row 1 is gone.
			const b = ctx.store.mutate(() => __rpc('mut/replay-b')(1), (draft) => {
				if (!draft.some((row) => row.id === 1)) throw new TypeError('row 1 is gone');
			});
			const a = ctx.store.mutate(() => __rpc('mut/replay-a')(2), { event: 'created', data: { id: 2 } });
			const [frameB, frameA] = rpcFramesSince(before);
			expect([frameB.rpc, frameA.rpc]).toEqual(['mut/replay-b', 'mut/replay-a']);
			// The event that breaks B does not throw out of the message handler.
			expect(() => simulateTopicMessage('mut-replay-throws', { event: 'deleted', data: { id: 1 } })).not.toThrow();
			expect(report).toHaveBeenCalledTimes(1);
			expect(report.mock.calls[0][0]).toEqual(expect.objectContaining({ message: 'row 1 is gone' }));
			expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 2 }]);
			expect(() => simulateTopicMessage('mut-replay-throws', { event: 'created', data: { id: 3 } })).not.toThrow();
			// The server's rows, with A's pending row on top.
			expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 3 }, { id: 2 }]);
			simulateRpcResponse(frameA.id, replyA);
			if (replyA.ok) {
				await expect(a).resolves.toBe('a');
				expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 3 }, { id: 2 }]);
			} else {
				await expect(a).rejects.toMatchObject({ code: 'A_FAILED' });
				expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 3 }]);
			}
			simulateRpcResponse(frameB.id, { ok: true, data: 'b' });
			await expect(b).resolves.toBe('b');
			expect(report).toHaveBeenCalledTimes(1);
			// The queue is empty: a server event applies directly.
			simulateTopicMessage('mut-replay-throws', { event: 'created', data: { id: 4 } });
			expect(ctx.values[ctx.values.length - 1]).toEqual(replyA.ok ? [{ id: 3 }, { id: 2 }, { id: 4 }] : [{ id: 3 }, { id: 4 }]);
		} finally {
			vi.unstubAllGlobals();
			ctx.unsub();
		}
	});

	it('a queued change that throws when another mutate replays it is hidden, and both mutates follow their calls', async () => {
		const ctx = await setupCrudStream('mut/replay-once', 'mut-replay-once', [{ id: 1 }]);
		const report = vi.fn();
		vi.stubGlobal('reportError', report);
		let runs = 0;
		try {
			const before = sendQueuedFn.mock.calls.length;
			const b = ctx.store.mutate(() => __rpc('mut/once-b')('b'), (draft) => {
				if (++runs > 1) throw new Error('second run');
				draft.push({ id: 'b' });
			});
			expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1 }, { id: 'b' }]);
			const a = ctx.store.mutate(() => __rpc('mut/once-a')('a'), { event: 'created', data: { id: 'a' } });
			expect(report).toHaveBeenCalledTimes(1);
			expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1 }, { id: 'a' }]);
			const [frameB, frameA] = rpcFramesSince(before);
			simulateRpcResponse(frameA.id, { ok: true, data: 'a' });
			await expect(a).resolves.toBe('a');
			simulateRpcResponse(frameB.id, { ok: true, data: 'b' });
			await expect(b).resolves.toBe('b');
			expect(runs).toBe(2);
			expect(report).toHaveBeenCalledTimes(1);
			expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1 }, { id: 'a' }]);
		} finally {
			vi.unstubAllGlobals();
			ctx.unsub();
		}
	});

	it('a resubscribe answer that removes the row a queued change needs hides that change', async () => {
		const ctx = await setupCrudStream('mut/replay-refetch', 'mut-replay-refetch', [{ id: 1, n: 0 }]);
		const report = vi.fn();
		vi.stubGlobal('reportError', report);
		try {
			let resolveB;
			// Not an RPC, so the reconnect does not settle it.
			const b = ctx.store.mutate(() => new Promise((r) => { resolveB = r; }), (draft) => {
				const i = draft.findIndex((row) => row.id === 1);
				draft[i] = { ...draft[i], n: draft[i].n + 1 };
			});
			expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1, n: 1 }]);
			simulateStatus('disconnected');
			simulateStatus('open');
			await new Promise((r) => setTimeout(r, 250));
			const resubscribe = sendQueuedFn.mock.calls.map((c) => c[0]).filter((f) => f && f.rpc === 'mut/replay-refetch').at(-1);
			expect(() => simulateRpcResponse(resubscribe.id, { ok: true, data: [{ id: 2, n: 0 }], topic: 'mut-replay-refetch', merge: 'crud', key: 'id' })).not.toThrow();
			expect(report).toHaveBeenCalledTimes(1);
			expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 2, n: 0 }]);
			resolveB('b');
			await expect(b).resolves.toBe('b');
			expect(report).toHaveBeenCalledTimes(1);
			expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 2, n: 0 }]);
		} finally {
			vi.unstubAllGlobals();
			ctx.unsub();
		}
	});

	it('a mutate whose call throws synchronously drops the output of a change its replay hid', async () => {
		const ctx = await setupCrudStream('mut/replay-sync-throw', 'mut-replay-sync-throw', [{ id: 1, n: 0 }]);
		const report = vi.fn();
		vi.stubGlobal('reportError', report);
		let runs = 0;
		try {
			const b = ctx.store.mutate(() => __rpc('mut/counter-b')(), (draft) => {
				if (++runs > 1) throw new Error('counted twice');
				draft[0] = { ...draft[0], n: draft[0].n + 1 };
			});
			expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1, n: 1 }]);
			await expect(ctx.store.mutate(() => { throw new Error('sync throw'); }, { event: 'created', data: { id: 'a' } })).rejects.toThrow('sync throw');
			expect(report).toHaveBeenCalledTimes(1);
			expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1, n: 0 }]);
			const frame = sendQueuedFn.mock.calls.map((c) => c[0]).filter((f) => f && f.rpc === 'mut/counter-b').at(-1);
			simulateRpcResponse(frame.id, { ok: true, data: 'b' });
			await expect(b).resolves.toBe('b');
			expect(runs).toBe(2);
		} finally {
			vi.unstubAllGlobals();
			ctx.unsub();
		}
	});

	it('a subscriber that throws on that redraw is reported and the call error is the one rethrown', async () => {
		const ctx = await setupCrudStream('mut/redraw-sub-throws', 'mut-redraw-sub-throws', [{ id: 1, n: 0 }]);
		const report = vi.fn();
		vi.stubGlobal('reportError', report);
		let runs = 0;
		let sawCount = false;
		const unsub = ctx.store.subscribe((v) => {
			if (!Array.isArray(v) || !v[0]) return;
			if (v[0].n === 1) sawCount = true;
			else if (sawCount && v[0].n === 0) { sawCount = false; throw new Error('redraw subscriber threw'); }
		});
		try {
			const b = ctx.store.mutate(() => __rpc('mut/redraw-b')(), (draft) => {
				if (++runs > 1) throw new Error('counted twice');
				draft[0] = { ...draft[0], n: draft[0].n + 1 };
			});
			await expect(ctx.store.mutate(() => { throw new Error('sync throw'); }, { event: 'created', data: { id: 'a' } })).rejects.toThrow('sync throw');
			const subscriberReports = report.mock.calls.filter(([err]) => err && err.message === 'redraw subscriber threw');
			expect(subscriberReports).toHaveLength(1);
			expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1, n: 0 }]);
			const frame = sendQueuedFn.mock.calls.map((c) => c[0]).filter((f) => f && f.rpc === 'mut/redraw-b').at(-1);
			simulateRpcResponse(frame.id, { ok: true, data: 'b' });
			await expect(b).resolves.toBe('b');
		} finally {
			vi.unstubAllGlobals();
			unsub();
			ctx.unsub();
		}
	});

	it('a change that throws when applied to the server state is left out and reported', async () => {
		const ctx = await setupCrudStream('mut/graduate-throws', 'mut-graduate-throws', [{ id: 1 }]);
		const save = __rpc('mut/save-graduate-throws');
		vi.stubGlobal('reportError', undefined);
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		let runs = 0;
		try {
			const before = sendQueuedFn.mock.calls.length;
			const op = ctx.store.mutate(() => save({ id: 2 }), (draft) => {
				if (++runs > 1) throw new Error('second run');
				draft.push({ id: 2 });
			});
			expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1 }, { id: 2 }]);
			const frame = sendQueuedFn.mock.calls.slice(before).map((c) => c[0]).find((f) => f && f.rpc);
			simulateRpcResponse(frame.id, { ok: true, data: 'saved' });
			expect(await op).toBe('saved');
			expect(runs).toBe(2);
			expect(errorSpy).toHaveBeenCalledTimes(1);
			expect(errorSpy.mock.calls[0][0]).toContain('applied to the server state');
			expect(errorSpy.mock.calls[0][1]).toEqual(expect.objectContaining({ message: 'second run' }));
			// Rolled back to the server state, out of queue mode: a server event
			// applies directly instead of replaying the change.
			expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1 }]);
			simulateTopicMessage('mut-graduate-throws', { event: 'created', data: { id: 2, saved: true } });
			expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1 }, { id: 2, saved: true }]);
			expect(runs).toBe(2);
		} finally {
			vi.unstubAllGlobals();
			errorSpy.mockRestore();
			ctx.unsub();
		}
	});

	it('a call that throws synchronously never shows its optimistic change', async () => {
		const ctx = await setupCrudStream('mut/throw-early', 'mut-throw-early', [{ id: 1 }]);
		const seen = ctx.values.length;
		await expect(
			ctx.store.mutate(
				() => { throw new Error('sync throw'); },
				{ event: 'created', data: { id: 't1' } }
			)
		).rejects.toThrow('sync throw');
		expect(ctx.values.slice(seen).some((v) => v.some((row) => row.id === 't1'))).toBe(false);
		ctx.unsub();
	});

	it('rejects missing asyncOp', async () => {
		const ctx = await setupCrudStream('mut/no-op', 'mut-no-op');
		await expect(ctx.store.mutate(null, { event: 'created', data: {} })).rejects.toThrow(/asyncOp must be a function/);
		ctx.unsub();
	});

	it('rejects missing optimisticChange', async () => {
		const ctx = await setupCrudStream('mut/no-change', 'mut-no-change');
		await expect(ctx.store.mutate(() => 'x')).rejects.toThrow(/optimisticChange is required/);
		ctx.unsub();
	});

	it('rejects malformed optimisticChange', async () => {
		const ctx = await setupCrudStream('mut/bad-shape', 'mut-bad-shape');
		await expect(ctx.store.mutate(() => 'x', { wrong: 'shape' })).rejects.toThrow(/{ event, data } or a function/);
		ctx.unsub();
	});

	it('works on set merge with free-form mutator', async () => {
		const store = __stream('mut/set', { merge: 'set' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: { count: 10 }, topic: 'mut-set-topic', merge: 'set' });

		const result = await store.mutate(
			() => Promise.resolve('ok'),
			(current) => ({ ...current, count: 11 })
		);
		expect(result).toBe('ok');
		expect(values[values.length - 1]).toEqual({ count: 11 });
		unsub();
	});
});

// - __stream() mutate queue-replay correctness -------------------------------
//
// Covers the always-on queue-replay machinery: server events apply to an
// un-overlaid `_serverValue` while a mutate is in flight, the displayed
// value is recomputed by replaying the queue against `_serverValue`, and
// the queue drains back to single-value mode when all mutates settle. The
// big correctness win is concurrent mutates: today's snapshot/restore loses
// state when two overlapping mutates both fail; queue-replay does not.

describe('__stream() mutate queue-replay correctness', () => {
	async function setupCrudStream(path, topic, initial = []) {
		const store = __stream(path, { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: initial, topic, merge: 'crud', key: 'id' });
		return { store, values, unsub, topic };
	}

	function deferred() {
		let resolve, reject;
		const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
		return { promise, resolve, reject };
	}

	// - concurrent mutate scenarios (the bug this design closes) ----------

	it('concurrent: A and B both fail leaves no phantom traces', async () => {
		const ctx = await setupCrudStream('qr/both-fail', 't-bf', [{ id: 1, name: 'X' }]);
		const dA = deferred();
		const dB = deferred();
		const a = ctx.store.mutate(() => dA.promise, { event: 'created', data: { id: 'a', name: 'A' } });
		const b = ctx.store.mutate(() => dB.promise, { event: 'created', data: { id: 'b', name: 'B' } });
		expect(ctx.values[ctx.values.length - 1]).toEqual([
			{ id: 1, name: 'X' }, { id: 'a', name: 'A' }, { id: 'b', name: 'B' }
		]);

		dA.reject(new Error('fail-a'));
		await expect(a).rejects.toThrow('fail-a');
		expect(ctx.values[ctx.values.length - 1]).toEqual([
			{ id: 1, name: 'X' }, { id: 'b', name: 'B' }
		]);

		dB.reject(new Error('fail-b'));
		await expect(b).rejects.toThrow('fail-b');
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1, name: 'X' }]);
		ctx.unsub();
	});

	it('concurrent: A succeeds, B fails leaves only A visible', async () => {
		const ctx = await setupCrudStream('qr/a-ok-b-fail', 't-aobf', []);
		const dA = deferred();
		const dB = deferred();
		const a = ctx.store.mutate(() => dA.promise, { event: 'created', data: { id: 'a', name: 'A' } });
		const b = ctx.store.mutate(() => dB.promise, { event: 'created', data: { id: 'b', name: 'B' } });
		expect(ctx.values[ctx.values.length - 1]).toEqual([
			{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }
		]);

		dA.resolve('ok-a');
		await a;
		// 'a' graduated to server state; 'b' still in queue
		expect(ctx.values[ctx.values.length - 1]).toEqual([
			{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }
		]);

		dB.reject(new Error('fail-b'));
		await expect(b).rejects.toThrow('fail-b');
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 'a', name: 'A' }]);
		ctx.unsub();
	});

	it('concurrent: A fails, B succeeds leaves only B visible', async () => {
		const ctx = await setupCrudStream('qr/a-fail-b-ok', 't-afbo', []);
		const dA = deferred();
		const dB = deferred();
		const a = ctx.store.mutate(() => dA.promise, { event: 'created', data: { id: 'a', name: 'A' } });
		const b = ctx.store.mutate(() => dB.promise, { event: 'created', data: { id: 'b', name: 'B' } });

		dA.reject(new Error('fail-a'));
		await expect(a).rejects.toThrow('fail-a');
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 'b', name: 'B' }]);

		dB.resolve('ok-b');
		await b;
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 'b', name: 'B' }]);
		ctx.unsub();
	});

	it('concurrent: A and B both succeed leaves both visible (no double-apply)', async () => {
		const ctx = await setupCrudStream('qr/both-ok', 't-bo', []);
		const dA = deferred();
		const dB = deferred();
		const a = ctx.store.mutate(() => dA.promise, { event: 'created', data: { id: 'a', name: 'A' } });
		const b = ctx.store.mutate(() => dB.promise, { event: 'created', data: { id: 'b', name: 'B' } });

		dA.resolve(); dB.resolve();
		await Promise.all([a, b]);
		expect(ctx.values[ctx.values.length - 1]).toEqual([
			{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }
		]);
		ctx.unsub();
	});

	it('three concurrent mutates with mixed outcomes interleave correctly', async () => {
		const ctx = await setupCrudStream('qr/three', 't-three', []);
		const d1 = deferred(); const d2 = deferred(); const d3 = deferred();
		const m1 = ctx.store.mutate(() => d1.promise, { event: 'created', data: { id: 1, n: 'one' } });
		const m2 = ctx.store.mutate(() => d2.promise, { event: 'created', data: { id: 2, n: 'two' } });
		const m3 = ctx.store.mutate(() => d3.promise, { event: 'created', data: { id: 3, n: 'three' } });

		d2.reject(new Error('fail-2'));
		await expect(m2).rejects.toThrow();
		expect(ctx.values[ctx.values.length - 1]).toEqual([
			{ id: 1, n: 'one' }, { id: 3, n: 'three' }
		]);

		d1.resolve(); await m1;
		expect(ctx.values[ctx.values.length - 1]).toEqual([
			{ id: 1, n: 'one' }, { id: 3, n: 'three' }
		]);

		d3.resolve(); await m3;
		expect(ctx.values[ctx.values.length - 1]).toEqual([
			{ id: 1, n: 'one' }, { id: 3, n: 'three' }
		]);
		ctx.unsub();
	});

	// - server event interleaving while mutate is in flight ---------------

	it('server event for unrelated key interleaves with optimistic mutate', async () => {
		const ctx = await setupCrudStream('qr/interleave', 't-il', []);
		const d = deferred();
		const m = ctx.store.mutate(() => d.promise, { event: 'created', data: { id: 'opt', n: 'O' } });
		simulateTopicMessage('t-il', { event: 'created', data: { id: 'srv', n: 'S' } });
		// Both visible: server entry under 'srv', optimistic still under 'opt'
		const last = ctx.values[ctx.values.length - 1];
		expect(last.length).toBe(2);
		expect(last.some((x) => x.id === 'opt')).toBe(true);
		expect(last.some((x) => x.id === 'srv')).toBe(true);

		d.resolve(); await m;
		// After settle, server entry preserved AND graduated optimistic preserved
		const final = ctx.values[ctx.values.length - 1];
		expect(final.length).toBe(2);
		expect(final.some((x) => x.id === 'opt')).toBe(true);
		expect(final.some((x) => x.id === 'srv')).toBe(true);
		ctx.unsub();
	});

	it('server event for matching key absorbs the optimistic entry (no flicker)', async () => {
		const ctx = await setupCrudStream('qr/absorb', 't-ab', []);
		const d = deferred();
		const m = ctx.store.mutate(
			() => d.promise,
			{ event: 'created', data: { id: 't1', name: 'Pending' } }
		);
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 't1', name: 'Pending' }]);

		simulateTopicMessage('t-ab', { event: 'created', data: { id: 't1', name: 'Confirmed' } });
		// Server's value wins, optimistic absorbed
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 't1', name: 'Confirmed' }]);

		d.resolve(); await m;
		// asyncOp success on absorbed entry: just dropped, no graduate-overwrite
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 't1', name: 'Confirmed' }]);
		ctx.unsub();
	});

	it('a null-keyed server event confirms only the matching keyed mutate', async () => {
		const ctx = await setupCrudStream('qr/null-key', 't-null-key', []);
		const keyed = deferred();
		const free = deferred();
		const a = ctx.store.mutate(() => keyed.promise, { event: 'created', data: { id: null, name: 'Pending' } });
		const b = ctx.store.mutate(() => free.promise, (rows) => [...rows, { id: 'local', name: 'Local' }]);
		simulateTopicMessage('t-null-key', { event: 'created', data: { id: null, name: 'Confirmed' } });
		expect(ctx.values.at(-1)).toEqual([{ id: null, name: 'Confirmed' }, { id: 'local', name: 'Local' }]);
		keyed.resolve();
		await a;
		free.resolve();
		await b;
		expect(ctx.values.at(-1)).toEqual([{ id: null, name: 'Confirmed' }, { id: 'local', name: 'Local' }]);
		ctx.unsub();
	});

	it('absorbed optimistic on asyncOp failure: server-confirmed value retained', async () => {
		const ctx = await setupCrudStream('qr/abs-fail', 't-af', []);
		const d = deferred();
		const m = ctx.store.mutate(
			() => d.promise,
			{ event: 'created', data: { id: 't1', name: 'Pending' } }
		);
		simulateTopicMessage('t-af', { event: 'created', data: { id: 't1', name: 'Confirmed' } });
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 't1', name: 'Confirmed' }]);

		d.reject(new Error('boom'));
		await expect(m).rejects.toThrow('boom');
		// Server already accepted; failure does not roll back the server's confirmation
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 't1', name: 'Confirmed' }]);
		ctx.unsub();
	});

	it('server deleted event for matching key does NOT absorb optimistic created', async () => {
		const ctx = await setupCrudStream('qr/del-no-absorb', 't-dna', [{ id: 1 }]);
		const d = deferred();
		const m = ctx.store.mutate(
			() => d.promise,
			{ event: 'created', data: { id: 't1', name: 'Opt' } }
		);
		// Server deletes a different key while optimistic in flight
		simulateTopicMessage('t-dna', { event: 'deleted', data: { id: 1 } });
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 't1', name: 'Opt' }]);

		d.resolve(); await m;
		// Optimistic graduated; server delete persisted
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 't1', name: 'Opt' }]);
		ctx.unsub();
	});

	it('refreshed event during in-flight mutate replaces server state but keeps optimistic on top', async () => {
		const ctx = await setupCrudStream('qr/refresh', 't-rf', [{ id: 1, n: 'old' }]);
		const d = deferred();
		const m = ctx.store.mutate(
			() => d.promise,
			{ event: 'created', data: { id: 'opt', n: 'O' } }
		);
		simulateTopicMessage('t-rf', { event: 'refreshed', data: [{ id: 99, n: 'fresh' }] });
		// _serverValue replaced; optimistic still applied on top
		const after = ctx.values[ctx.values.length - 1];
		expect(after.some((x) => x.id === 99 && x.n === 'fresh')).toBe(true);
		expect(after.some((x) => x.id === 'opt')).toBe(true);
		expect(after.length).toBe(2);

		d.resolve(); await m;
		const final = ctx.values[ctx.values.length - 1];
		expect(final.some((x) => x.id === 99)).toBe(true);
		expect(final.some((x) => x.id === 'opt')).toBe(true);
		expect(final.length).toBe(2);
		ctx.unsub();
	});

	// - queue lifecycle / drain ------------------------------------------

	it('queue empty before first mutate: hot path identical to today', async () => {
		const ctx = await setupCrudStream('qr/hot', 't-hot', [{ id: 1 }]);
		simulateTopicMessage('t-hot', { event: 'created', data: { id: 2 } });
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1 }, { id: 2 }]);
		ctx.unsub();
	});

	it('queue drains to single-value mode after all mutates settle', async () => {
		const ctx = await setupCrudStream('qr/drain', 't-drain', []);
		await ctx.store.mutate(() => 'ok', { event: 'created', data: { id: 'a' } });
		// After drain, server events take the hot path
		simulateTopicMessage('t-drain', { event: 'created', data: { id: 'b' } });
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 'a' }, { id: 'b' }]);
		ctx.unsub();
	});

	// - free-form function changes ---------------------------------------

	it('free-form mutator: concurrent fails leave no phantom changes', async () => {
		const ctx = await setupCrudStream('qr/ff-fail', 't-ff', [{ id: 1, n: 'X' }]);
		const dA = deferred(); const dB = deferred();
		const a = ctx.store.mutate(() => dA.promise, (cur) => [...cur, { id: 'a', n: 'A' }]);
		const b = ctx.store.mutate(() => dB.promise, (cur) => [...cur, { id: 'b', n: 'B' }]);
		expect(ctx.values[ctx.values.length - 1]).toEqual([
			{ id: 1, n: 'X' }, { id: 'a', n: 'A' }, { id: 'b', n: 'B' }
		]);

		dA.reject(new Error('fa'));
		await expect(a).rejects.toThrow();
		expect(ctx.values[ctx.values.length - 1]).toEqual([
			{ id: 1, n: 'X' }, { id: 'b', n: 'B' }
		]);

		dB.reject(new Error('fb'));
		await expect(b).rejects.toThrow();
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1, n: 'X' }]);
		ctx.unsub();
	});

	it('free-form mutator: success graduates the change onto server state', async () => {
		const ctx = await setupCrudStream('qr/ff-ok', 't-ffo', [{ id: 1 }, { id: 2 }]);
		await ctx.store.mutate(
			() => 'ok',
			(cur) => cur.filter((x) => x.id !== 2)
		);
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1 }]);
		// Server event after drain takes hot path on the post-graduate state
		simulateTopicMessage('t-ffo', { event: 'created', data: { id: 3 } });
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1 }, { id: 3 }]);
		ctx.unsub();
	});

	// - per-merge-strategy: latest, set, presence, cursor ----------------

	it('latest merge: optimistic push + concurrent fail rolls back cleanly', async () => {
		const store = __stream('qr/latest', { merge: 'latest', max: 10 });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: ['x'], topic: 't-lat', merge: 'latest' });

		const dA = deferred();
		const dB = deferred();
		const a = store.mutate(() => dA.promise, { event: 'push', data: 'a' });
		const b = store.mutate(() => dB.promise, { event: 'push', data: 'b' });
		expect(values[values.length - 1]).toEqual(['x', 'a', 'b']);

		dA.reject(new Error('fa'));
		await expect(a).rejects.toThrow();
		expect(values[values.length - 1]).toEqual(['x', 'b']);

		dB.reject(new Error('fb'));
		await expect(b).rejects.toThrow();
		expect(values[values.length - 1]).toEqual(['x']);
		unsub();
	});

	it('set merge: optimistic replacement + fail rolls back to server state', async () => {
		const store = __stream('qr/setm', { merge: 'set' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: { count: 10 }, topic: 't-set', merge: 'set' });

		const d = deferred();
		const p = store.mutate(() => d.promise, (cur) => ({ ...cur, count: 99 }));
		expect(values[values.length - 1]).toEqual({ count: 99 });

		d.reject(new Error('boom'));
		await expect(p).rejects.toThrow();
		expect(values[values.length - 1]).toEqual({ count: 10 });
		unsub();
	});

	it('presence merge: optimistic join + matching server join absorbs', async () => {
		const store = __stream('qr/pres', { merge: 'presence' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: [], topic: 't-pres', merge: 'presence' });

		const d = deferred();
		const p = store.mutate(
			() => d.promise,
			{ event: 'join', data: { key: 'u1', name: 'Pending' } }
		);
		expect(values[values.length - 1]).toEqual([{ key: 'u1', name: 'Pending' }]);

		simulateTopicMessage('t-pres', { event: 'join', data: { key: 'u1', name: 'Confirmed' } });
		expect(values[values.length - 1]).toEqual([{ key: 'u1', name: 'Confirmed' }]);

		d.resolve(); await p;
		expect(values[values.length - 1]).toEqual([{ key: 'u1', name: 'Confirmed' }]);
		unsub();
	});

	it('presence merge: server leave during in-flight optimistic join does NOT absorb', async () => {
		const store = __stream('qr/pres2', { merge: 'presence' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: [{ key: 'u0' }], topic: 't-pres2', merge: 'presence' });

		const d = deferred();
		const p = store.mutate(() => d.promise, { event: 'join', data: { key: 'u1', name: 'New' } });
		simulateTopicMessage('t-pres2', { event: 'leave', data: { key: 'u0' } });
		expect(values[values.length - 1]).toEqual([{ key: 'u1', name: 'New' }]);

		d.resolve(); await p;
		expect(values[values.length - 1]).toEqual([{ key: 'u1', name: 'New' }]);
		unsub();
	});

	it('cursor merge: optimistic update + matching server update absorbs', async () => {
		const store = __stream('qr/cur', { merge: 'cursor' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: [], topic: 't-cur', merge: 'cursor' });

		const d = deferred();
		const p = store.mutate(
			() => d.promise,
			{ event: 'update', data: { key: 'c1', x: 1 } }
		);
		simulateTopicMessage('t-cur', { event: 'update', data: { key: 'c1', x: 2 } });
		expect(values[values.length - 1]).toEqual([{ key: 'c1', x: 2 }]);

		d.resolve(); await p;
		expect(values[values.length - 1]).toEqual([{ key: 'c1', x: 2 }]);
		unsub();
	});

	// - error propagation contract ---------------------------------------

	it('asyncOp result is returned on success (Promise resolution preserved)', async () => {
		const ctx = await setupCrudStream('qr/result', 't-res', []);
		const result = await ctx.store.mutate(
			() => Promise.resolve({ id: 't', server: true }),
			{ event: 'created', data: { id: 't', client: true } }
		);
		expect(result).toEqual({ id: 't', server: true });
		ctx.unsub();
	});

	it('asyncOp rejection is rethrown unchanged', async () => {
		const ctx = await setupCrudStream('qr/reject', 't-rj', []);
		const err = new Error('original');
		await expect(
			ctx.store.mutate(() => Promise.reject(err), { event: 'created', data: { id: 'x' } })
		).rejects.toBe(err);
		ctx.unsub();
	});

	it('asyncOp synchronous throw rolls back and rethrows', async () => {
		const ctx = await setupCrudStream('qr/throw', 't-th', [{ id: 1 }]);
		await expect(
			ctx.store.mutate(
				() => { throw new Error('sync-throw'); },
				{ event: 'created', data: { id: 't' } }
			)
		).rejects.toThrow('sync-throw');
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1 }]);
		ctx.unsub();
	});

	// - subscribe answers that land while a mutate is in flight ----------
	//
	// In queue mode the server state lives apart from the display, and the
	// drain promotes it. A snapshot that arrives meanwhile has to become that
	// server state, or the drain puts the pre-snapshot baseline back.

	it('hydrate during a pending mutate keeps the hydrated rows after it settles', async () => {
		const ctx = await setupCrudStream('qr/rehydrate', 't-rehydrate', [{ id: 1, name: 'A' }]);
		const d = deferred();
		const m = ctx.store.mutate(() => d.promise, { event: 'created', data: { id: 'n', name: 'N' } });
		// A load re-run (an invalidation) hands the page fresh rows.
		ctx.store.hydrate([{ id: 1, name: 'A2' }, { id: 3, name: 'C' }]);
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1, name: 'A2' }, { id: 3, name: 'C' }, { id: 'n', name: 'N' }]);
		simulateTopicMessage('t-rehydrate', { event: 'created', data: { id: 'n', name: 'N' } });
		d.resolve();
		await m;
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1, name: 'A2' }, { id: 3, name: 'C' }, { id: 'n', name: 'N' }]);
		// The key index follows the hydrated rows.
		simulateTopicMessage('t-rehydrate', { event: 'updated', data: { id: 3, name: 'Cee' } });
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1, name: 'A2' }, { id: 3, name: 'Cee' }, { id: 'n', name: 'N' }]);
		ctx.unsub();
	});

	it('mutate before the first load keeps the loaded rows after it settles', async () => {
		const store = __stream('qr/early-click', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];

		const d = deferred();
		const m = store.mutate(() => d.promise, { event: 'created', data: { id: 'n', name: 'N' } });
		expect(values[values.length - 1]).toEqual([{ id: 'n', name: 'N' }]);

		simulateRpcResponse(sent.id, {
			ok: true, data: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }], topic: 't-early', merge: 'crud', key: 'id'
		});
		expect(values[values.length - 1]).toEqual([{ id: 1, name: 'A' }, { id: 2, name: 'B' }, { id: 'n', name: 'N' }]);

		simulateTopicMessage('t-early', { event: 'created', data: { id: 'n', name: 'N' } });
		d.resolve();
		await m;
		expect(values[values.length - 1]).toEqual([{ id: 1, name: 'A' }, { id: 2, name: 'B' }, { id: 'n', name: 'N' }]);

		// The key index follows the loaded rows, so an update edits in place.
		simulateTopicMessage('t-early', { event: 'updated', data: { id: 2, name: 'Bea' } });
		expect(values[values.length - 1]).toEqual([{ id: 1, name: 'A' }, { id: 2, name: 'Bea' }, { id: 'n', name: 'N' }]);
		unsub();
	});

	it('mutate before the first load keeps the loaded rows when no confirming event arrives', async () => {
		const store = __stream('qr/early-click-quiet', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];

		const d = deferred();
		const m = store.mutate(() => d.promise, { event: 'created', data: { id: 'n' } });
		simulateRpcResponse(sent.id, { ok: true, data: [{ id: 1 }], topic: 't-early-quiet', merge: 'crud', key: 'id' });

		d.resolve();
		await m;
		expect(values[values.length - 1]).toEqual([{ id: 1 }, { id: 'n' }]);
		unsub();
	});

	it('a reconnect snapshot that lands during a pending mutate survives the drain', async () => {
		const ctx = await setupCrudStream('qr/reconnect-pending', 't-rp', [{ id: 1, name: 'A' }]);
		const d = deferred();
		const m = ctx.store.mutate(() => d.promise, { event: 'created', data: { id: 'n', name: 'N' } });

		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 250));
		const resub = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(resub.rpc).toBe('qr/reconnect-pending');

		// B was created and A renamed while the socket was down.
		simulateRpcResponse(resub.id, {
			ok: true, data: [{ id: 1, name: 'A2' }, { id: 2, name: 'B' }], topic: 't-rp', merge: 'crud', key: 'id'
		});
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1, name: 'A2' }, { id: 2, name: 'B' }, { id: 'n', name: 'N' }]);

		simulateTopicMessage('t-rp', { event: 'created', data: { id: 'n', name: 'N' } });
		d.resolve();
		await m;
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1, name: 'A2' }, { id: 2, name: 'B' }, { id: 'n', name: 'N' }]);
		ctx.unsub();
	});

	it('a set-merge snapshot that lands during a pending mutate survives the drain', async () => {
		const store = __stream('qr/set-pending', { merge: 'set' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const first = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(first.id, { ok: true, data: { n: 1 }, topic: 't-sp', merge: 'set' });

		const d = deferred();
		const m = store.mutate(() => d.promise, (v) => ({ ...v, draft: true }));
		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 250));
		const resub = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(resub.id, { ok: true, data: { n: 5 }, topic: 't-sp', merge: 'set' });
		expect(values[values.length - 1]).toEqual({ n: 5, draft: true });

		d.reject(new Error('refused'));
		await expect(m).rejects.toThrow('refused');
		expect(values[values.length - 1]).toEqual({ n: 5 });
		unsub();
	});
});

// - __stream() mutate queue-replay property tests (fast-check) ---------------
//
// Generates random sequences of (server-event, mutate-start, mutate-settle)
// operations and asserts that the displayed value at the end of each
// sequence matches a brute-force reference model. The reference is a
// straight transcription of the design contract in plain JS: server events
// build a server-state, mutate-starts open queued entries, mutate-settles
// either graduate (success + not absorbed) or just remove the entry.
//
// The win over hand-written core tests: random sequences hit interleavings
// that the unit tests miss, including races between in-flight mutates and
// server events that share or do not share keys.
//
// Scope: event-based crud changes only. Free-form function changes and
// non-crud merges are covered by core unit tests; modelling them in a
// brute-force reference would just re-state the implementation.

describe('__stream() mutate queue-replay property tests (fast-check)', () => {
	let _streamSeq = 0;

	async function setupCrudStream(initial) {
		const seq = _streamSeq++;
		const path = `qrp/s${seq}`;
		const topic = `tqrp-${seq}`;
		const store = __stream(path, { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: initial, topic, merge: 'crud', key: 'id' });
		return { store, values, unsub, topic };
	}

	function deferred() {
		let resolve, reject;
		const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
		return { promise, resolve, reject };
	}

	/**
	 * Brute-force reference model. Replays the operation sequence against a
	 * plain-JS state machine that mirrors the design contract for crud
	 * event-based mutates with key. Returns the expected final store value
	 * after every operation has been processed and every mutate has settled.
	 *
	 * @param {Array<{id: number, name: string}>} initial
	 * @param {Array<any>} ops
	 * @returns {Array<{id: number, name: string}>}
	 */
	function reference(initial, ops) {
		let serverState = initial.map((x) => ({ ...x }));
		const findIdx = (state, id) => state.findIndex((x) => x.id === id);
		/** @type {Map<number, { change: any, settled: boolean, success: boolean, absorbed: boolean, key: any }>} */
		const mutates = new Map();

		// Apply one merge event to (state) per the real _applyMergeFn semantics
		// for crud: 'created' for missing key pushes; 'created' for existing key
		// replaces; 'updated' is a no-op for missing key (does NOT insert);
		// 'deleted' for missing key is a no-op.
		const applyOne = (state, envelope) => {
			const { event, data } = envelope;
			const idx = findIdx(state, data.id);
			if (event === 'created') {
				if (idx >= 0) state[idx] = data;
				else state.push(data);
			} else if (event === 'updated') {
				if (idx >= 0) state[idx] = data;
			} else if (event === 'deleted') {
				if (idx >= 0) state.splice(idx, 1);
			}
		};

		for (const op of ops) {
			if (op.type === 'server') {
				applyOne(serverState, op.envelope);
				// Absorb check: any in-flight mutate with matching key, regardless
				// of whether the server event actually changed serverState. Any
				// event on the key supersedes it: on success it is not applied
				// again over the newer server state.
				const { event, data } = op.envelope;
				for (const m of mutates.values()) {
					if (m.settled || m.key !== data.id) continue;
					m.superseded = true;
					if (event === 'created' || event === 'updated') m.absorbed = true;
				}
			} else if (op.type === 'mutate-start') {
				mutates.set(op.id, {
					change: op.change,
					settled: false,
					success: false,
					absorbed: false,
					key: op.change.data.id
				});
			} else if (op.type === 'mutate-settle') {
				const m = mutates.get(op.id);
				if (!m || m.settled) continue;
				m.settled = true;
				m.success = op.success;
				if (op.success && !m.absorbed && !m.superseded) {
					applyOne(serverState, m.change);
				}
			}
		}
		return serverState;
	}

	/**
	 * Generate an operation sequence as a fast-check arbitrary. The shape
	 * is constrained so settle ops only reference previously-started
	 * mutates. Each mutate has a small key space (1..6) so absorption
	 * actually fires on a meaningful fraction of generated sequences.
	 */
	function opSeqArb() {
		const eventName = fc.constantFrom('created', 'updated', 'deleted');
		const idArb = fc.integer({ min: 1, max: 6 });
		const nameArb = fc.constantFrom('A', 'B', 'C', 'D');
		const dataArb = fc.record({ id: idArb, name: nameArb });
		const envelopeArb = fc.record({ event: eventName, data: dataArb });

		return fc.array(
			fc.oneof(
				{ weight: 4, arbitrary: fc.record({ tag: fc.constant('server'), envelope: envelopeArb }) },
				{ weight: 3, arbitrary: fc.record({ tag: fc.constant('start'), change: envelopeArb }) },
				{ weight: 2, arbitrary: fc.record({ tag: fc.constant('settle'), success: fc.boolean(), index: fc.integer({ min: 0, max: 99 }) }) }
			),
			{ minLength: 0, maxLength: 30 }
		).map((raw) => {
			// Resolve settle indices into actual mutate ids: settle 'index' picks
			// from the unsettled mutates so far. Skip if none available.
			const ops = [];
			let nextId = 1;
			const unsettled = [];
			for (const r of raw) {
				if (r.tag === 'server') {
					ops.push({ type: 'server', envelope: r.envelope });
				} else if (r.tag === 'start') {
					const id = nextId++;
					ops.push({ type: 'mutate-start', id, change: r.change });
					unsettled.push(id);
				} else if (r.tag === 'settle') {
					if (unsettled.length === 0) continue;
					const pickIdx = r.index % unsettled.length;
					const id = unsettled.splice(pickIdx, 1)[0];
					ops.push({ type: 'mutate-settle', id, success: r.success });
				}
			}
			// Settle any remaining mutates so the final state is deterministic.
			for (const id of unsettled) {
				ops.push({ type: 'mutate-settle', id, success: true });
			}
			return ops;
		});
	}

	/**
	 * Drive a real stream through the operation sequence and return the
	 * final displayed value.
	 */
	async function runOnRealStream(initial, ops) {
		const ctx = await setupCrudStream(initial);
		/** @type {Map<number, { d: ReturnType<typeof deferred>, p: Promise<any> }>} */
		const liveMutates = new Map();

		for (const op of ops) {
			if (op.type === 'server') {
				simulateTopicMessage(ctx.topic, op.envelope);
			} else if (op.type === 'mutate-start') {
				const d = deferred();
				const p = ctx.store.mutate(() => d.promise, op.change).catch(() => {});
				liveMutates.set(op.id, { d, p });
			} else if (op.type === 'mutate-settle') {
				const m = liveMutates.get(op.id);
				if (!m) continue;
				if (op.success) m.d.resolve('ok');
				else m.d.reject(new Error('boom'));
				await m.p;
				liveMutates.delete(op.id);
			}
		}

		// Drain any not-yet-settled (shouldn't happen given the arbitrary).
		for (const m of liveMutates.values()) {
			m.d.resolve('ok');
			await m.p;
		}

		const final = ctx.values[ctx.values.length - 1];
		ctx.unsub();
		return final;
	}

	it('property: final state matches brute-force reference for random sequences', async () => {
		await fc.assert(
			fc.asyncProperty(opSeqArb(), async (ops) => {
				const initial = [{ id: 100, name: 'Z' }];
				const expected = reference(initial, ops);
				const actual = await runOnRealStream(initial, ops);
				expect(actual).toEqual(expected);
				return true;
			}),
			{ numRuns: 100 }
		);
	}, 30000);

	it('property: all mutates fail leaves only initial + applied server events (no phantoms)', async () => {
		const allFailOpsArb = opSeqArb().map((ops) =>
			ops.map((op) => (op.type === 'mutate-settle' ? { ...op, success: false } : op))
		);
		await fc.assert(
			fc.asyncProperty(allFailOpsArb, async (ops) => {
				const initial = [{ id: 100, name: 'Z' }];
				// Reference with only server events (mutates filtered)
				const serverOnly = ops.filter((op) => op.type === 'server');
				const expected = reference(initial, serverOnly);
				const actual = await runOnRealStream(initial, ops);
				expect(actual).toEqual(expected);
				return true;
			}),
			{ numRuns: 60 }
		);
	}, 30000);

	it('property: a successful absorbed mutate yields the same state as the server event alone', async () => {
		const scenarioArb = fc.record({
			optimisticName: fc.constantFrom('Pending', 'Draft'),
			confirmedName: fc.constantFrom('Confirmed', 'Done'),
			delayServerBeforeSettle: fc.boolean()
		});
		await fc.assert(
			fc.asyncProperty(scenarioArb, async (scenario) => {
				const initial = [];
				const opsAbsorb = [
					{ type: 'mutate-start', id: 1, change: { event: 'created', data: { id: 7, name: scenario.optimisticName } } },
					{ type: 'server', envelope: { event: 'created', data: { id: 7, name: scenario.confirmedName } } },
					{ type: 'mutate-settle', id: 1, success: true }
				];
				const opsServerOnly = [
					{ type: 'server', envelope: { event: 'created', data: { id: 7, name: scenario.confirmedName } } }
				];
				const a = await runOnRealStream(initial, opsAbsorb);
				const b = await runOnRealStream(initial, opsServerOnly);
				expect(a).toEqual(b);
				return true;
			}),
			{ numRuns: 25 }
		);
	}, 30000);

	it('property: queue mode exits cleanly: post-drain server event applies via the hot path', async () => {
		// After all mutates settle, the queue should drain. A subsequent server
		// event should apply directly to currentValue with no replay overhead.
		// Observable signal: the displayed value matches the brute-force
		// reference (which doesn't model queue mode at all).
		const tailArb = fc.record({
			body: opSeqArb(),
			tailEvent: fc.record({
				event: fc.constantFrom('created', 'updated'),
				data: fc.record({ id: fc.integer({ min: 50, max: 60 }), name: fc.constantFrom('X', 'Y') })
			})
		});
		await fc.assert(
			fc.asyncProperty(tailArb, async (input) => {
				const initial = [{ id: 100, name: 'Z' }];
				const ops = [...input.body, { type: 'server', envelope: input.tailEvent }];
				const expected = reference(initial, ops);
				const actual = await runOnRealStream(initial, ops);
				expect(actual).toEqual(expected);
				return true;
			}),
			{ numRuns: 60 }
		);
	}, 30000);
});

// - __rpc() createOptimistic --------------------------------------------------

describe('__rpc() createOptimistic', () => {
	async function setupCrudStream(path, topic, initial = []) {
		const store = __stream(path, { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: initial, topic, merge: 'crud', key: 'id' });
		return { store, values, unsub, topic };
	}

	it('event-form: applies optimistic event, sends RPC, returns server result', async () => {
		const ctx = await setupCrudStream('opt/items', 'opt-items', [{ id: 1, name: 'A' }]);
		const addItem = __rpc('opt/add');

		const promise = addItem.createOptimistic(
			ctx.store,
			[{ name: 'New' }],
			{ event: 'created', data: { id: 't1', name: 'New' } }
		);
		expect(ctx.values[ctx.values.length - 1]).toEqual([
			{ id: 1, name: 'A' },
			{ id: 't1', name: 'New' }
		]);

		// Simulate the RPC reply for the createOptimistic-issued call
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(sent.rpc).toBe('opt/add');
		expect(sent.args).toEqual([{ name: 'New' }]);
		simulateRpcResponse(sent.id, { ok: true, data: { id: 't1', name: 'New', server: true } });

		const result = await promise;
		expect(result).toEqual({ id: 't1', name: 'New', server: true });
		ctx.unsub();
	});

	it('callback-form: threads callArgs into the (current, args) callback', async () => {
		const ctx = await setupCrudStream('opt/cb', 'opt-cb', [{ id: 1, name: 'A' }]);
		const append = __rpc('opt/append');

		const seenArgs = [];
		const promise = append.createOptimistic(
			ctx.store,
			['hello', 42],
			(current, args) => {
				seenArgs.push(args);
				return [...current, { id: 'tmp', name: args[0], n: args[1] }];
			}
		);
		expect(seenArgs).toEqual([['hello', 42]]);
		expect(ctx.values[ctx.values.length - 1]).toEqual([
			{ id: 1, name: 'A' },
			{ id: 'tmp', name: 'hello', n: 42 }
		]);

		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(sent.args).toEqual(['hello', 42]);
		simulateRpcResponse(sent.id, { ok: true, data: 'ok' });
		await promise;
		ctx.unsub();
	});

	it('rolls back the store when the RPC rejects', async () => {
		const ctx = await setupCrudStream('opt/fail', 'opt-fail', [{ id: 1, name: 'A' }]);
		const create = __rpc('opt/create');

		const promise = create.createOptimistic(
			ctx.store,
			[{ name: 'New' }],
			{ event: 'created', data: { id: 't1', name: 'New' } }
		);
		expect(ctx.values[ctx.values.length - 1]).toEqual([
			{ id: 1, name: 'A' },
			{ id: 't1', name: 'New' }
		]);

		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: false, code: 'INTERNAL_ERROR', error: 'boom' });

		await expect(promise).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1, name: 'A' }]);
		ctx.unsub();
	});

	it('throws when first arg is not a store', () => {
		const r = __rpc('opt/bad');
		expect(() => r.createOptimistic(null, [], () => {})).toThrow(/must be a stream store/);
		expect(() => r.createOptimistic({}, [], () => {})).toThrow(/must be a stream store/);
	});

	it('throws when callArgs is not an array', () => {
		const r = __rpc('opt/bad');
		const fakeStore = { mutate: () => {} };
		expect(() => r.createOptimistic(fakeStore, 'not-an-array', () => {})).toThrow(/callArgs must be an array/);
	});

	it('throws when optimisticChange is missing', () => {
		const r = __rpc('opt/bad');
		const fakeStore = { mutate: () => {} };
		expect(() => r.createOptimistic(fakeStore, [], null)).toThrow(/optimisticChange is required/);
	});

	// Curry-form -------------------------------------------------------------

	it('curry-form: 2 args returns a callable that runs the optimistic mutation', async () => {
		const ctx = await setupCrudStream('curry/items', 'curry-items', [{ id: 1, name: 'A' }]);
		const append = __rpc('curry/append');

		const optimisticAppend = append.createOptimistic(
			ctx.store,
			(current, args) => [...current, { id: 'tmp', name: args[0] }]
		);

		expect(typeof optimisticAppend).toBe('function');

		const promise = optimisticAppend('hello');
		expect(ctx.values[ctx.values.length - 1]).toEqual([
			{ id: 1, name: 'A' },
			{ id: 'tmp', name: 'hello' }
		]);

		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(sent.rpc).toBe('curry/append');
		expect(sent.args).toEqual(['hello']);
		simulateRpcResponse(sent.id, { ok: true, data: 'ok' });
		await promise;
		ctx.unsub();
	});

	it('curry-form: same callable handles many call sites with different args', async () => {
		const ctx = await setupCrudStream('curry/many', 'curry-many', []);
		const create = __rpc('curry/create');

		const optimisticCreate = create.createOptimistic(
			ctx.store,
			{ event: 'created', data: { id: 'placeholder' } }
		);

		const p1 = optimisticCreate('first');
		const sent1 = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(sent1.args).toEqual(['first']);
		simulateRpcResponse(sent1.id, { ok: true, data: { id: 'a' } });
		await p1;

		const p2 = optimisticCreate('second');
		const sent2 = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(sent2.args).toEqual(['second']);
		simulateRpcResponse(sent2.id, { ok: true, data: { id: 'b' } });
		await p2;

		ctx.unsub();
	});

	it('curry-form: throws if change is missing', () => {
		const r = __rpc('curry/bad');
		const fakeStore = { mutate: () => {} };
		expect(() => r.createOptimistic(fakeStore, null)).toThrow(/optimisticChange is required/);
	});

	it('curry-form: still validates the store on the entry call', () => {
		const r = __rpc('curry/bad');
		expect(() => r.createOptimistic(null, () => {})).toThrow(/must be a stream store/);
	});
});

describe('store.createOptimistic (stream-side counterpart)', () => {
	async function setupCrudStream(path, topic, initial = []) {
		const store = __stream(path, { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: initial, topic, merge: 'crud', key: 'id' });
		return { store, values, unsub, topic };
	}

	it('forwards to rpc.createOptimistic with this as the store', async () => {
		const ctx = await setupCrudStream('side/items', 'side-items', [{ id: 1, name: 'A' }]);
		const create = __rpc('side/create');

		const promise = ctx.store.createOptimistic(
			create,
			[{ name: 'B' }],
			{ event: 'created', data: { id: 't1', name: 'B' } }
		);
		expect(ctx.values[ctx.values.length - 1]).toEqual([
			{ id: 1, name: 'A' },
			{ id: 't1', name: 'B' }
		]);

		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(sent.rpc).toBe('side/create');
		expect(sent.args).toEqual([{ name: 'B' }]);
		simulateRpcResponse(sent.id, { ok: true, data: { id: 't1', name: 'B', server: true } });

		const result = await promise;
		expect(result).toEqual({ id: 't1', name: 'B', server: true });
		ctx.unsub();
	});

	it('rolls back on RPC failure (forwarded behavior)', async () => {
		const ctx = await setupCrudStream('side/fail', 'side-fail', [{ id: 1, name: 'A' }]);
		const create = __rpc('side/create-fail');

		const promise = ctx.store.createOptimistic(
			create,
			[{ name: 'B' }],
			{ event: 'created', data: { id: 't1', name: 'B' } }
		);
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: false, code: 'INTERNAL_ERROR', error: 'boom' });

		await expect(promise).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
		expect(ctx.values[ctx.values.length - 1]).toEqual([{ id: 1, name: 'A' }]);
		ctx.unsub();
	});

	it('throws when first arg is not an RPC stub', async () => {
		const ctx = await setupCrudStream('side/bad', 'side-bad', []);
		expect(() => ctx.store.createOptimistic(null, [], () => {})).toThrow(/RPC stub/);
		expect(() => ctx.store.createOptimistic({}, [], () => {})).toThrow(/RPC stub/);
		ctx.unsub();
	});
});

// - __devtools stream tracking ------------------------------------------------

describe('__devtools stream tracking', () => {
	it('records merge strategy on first subscribe', async () => {
		if (!__devtools) return;
		const store = __stream('dt/merge', { merge: 'crud', key: 'id' });
		const unsub = store.subscribe(() => {});
		await flush();

		const entry = __devtools.streams.get('dt/merge');
		expect(entry).toBeTruthy();
		expect(entry.merge).toBe('crud');
		expect(entry.subCount).toBe(1);
		unsub();
	});

	it('records lastEvent + lastEventTime on each pub/sub event', async () => {
		if (!__devtools) return;
		const store = __stream('dt/events', { merge: 'crud', key: 'id' });
		const unsub = store.subscribe(() => {});
		await flush();

		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'dt-events', merge: 'crud', key: 'id' });

		const before = __devtools.streams.get('dt/events');
		expect(before.lastEventTime).toBeNull();
		expect(before.lastEvent).toBeNull();

		simulateTopicMessage('dt-events', { event: 'created', data: { id: 'a', name: 'A' } });

		const after = __devtools.streams.get('dt/events');
		expect(after.lastEvent).toBe('created');
		expect(after.lastEventTime).toBeGreaterThan(0);
		unsub();
	});

	it('records error state on stream failure', async () => {
		if (!__devtools) return;
		const store = __stream('dt/err', { merge: 'crud', key: 'id' });
		const unsub = store.subscribe(() => {});
		await flush();

		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: false, code: 'FORBIDDEN', error: 'no access' });

		const errored = __devtools.streams.get('dt/err');
		expect(errored.error).toEqual({ code: 'FORBIDDEN', message: '[message omitted]' });
		unsub();
	});

	it('records CONNECTION_CLOSED for a stream mounted after the connection failed', async () => {
		if (!__devtools) return;
		__rpc('warmup/dt-closed')('x').catch(() => {});
		await flush();
		simulateStatus('failed');

		const store = __stream('dt/closed', { merge: 'crud', key: 'id' });
		const unsub = store.subscribe(() => {});
		expect(__devtools.streams.get('dt/closed').error).toEqual({ code: 'CONNECTION_CLOSED', message: '[message omitted]' });
		unsub();
	});

	it('removes the entry once the resume-grace window expires after the last subscriber leaves', async () => {
		if (!__devtools) return;
		vi.useFakeTimers();
		try {
			const store = __stream('dt/gone', { merge: 'crud', key: 'id' });
			const unsub = store.subscribe(() => {});
			await flush();

			expect(__devtools.streams.has('dt/gone')).toBe(true);

			unsub();
			await flush();
			// Entry persists during grace (state is being retained for resume)
			expect(__devtools.streams.has('dt/gone')).toBe(true);

			// Advance past the 60s default grace
			await vi.advanceTimersByTimeAsync(60_001);
			expect(__devtools.streams.has('dt/gone')).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it('captures recentEvents on each pub/sub event up to the cap', async () => {
		if (!__devtools) return;
		__devtools.paused = false;
		const store = __stream('dt/payload', { merge: 'crud', key: 'id' });
		const unsub = store.subscribe(() => {});
		await flush();

		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'dt-payload', merge: 'crud', key: 'id' });

		simulateTopicMessage('dt-payload', { event: 'created', data: { id: 'a', name: 'A' } });
		simulateTopicMessage('dt-payload', { event: 'updated', data: { id: 'a', name: 'A2' } });

		const entry = __devtools.streams.get('dt/payload');
		expect(entry.recentEvents).toHaveLength(2);
		expect(entry.recentEvents[0]).toMatchObject({
			event: 'created',
			data: { dataClass: 'confidential', captured: false, type: 'object', fields: 2 }
		});
		expect(entry.recentEvents[1]).toMatchObject({
			event: 'updated',
			data: { dataClass: 'confidential', captured: false, type: 'object', fields: 2 }
		});
		expect(typeof entry.recentEvents[0].ts).toBe('number');
		unsub();
	});

	it('caps recentEvents per stream at 20 (oldest dropped)', async () => {
		if (!__devtools) return;
		__devtools.paused = false;
		const store = __stream('dt/cap', { merge: 'crud', key: 'id' });
		const unsub = store.subscribe(() => {});
		await flush();

		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'dt-cap', merge: 'crud', key: 'id' });

		for (let i = 0; i < 25; i++) {
			simulateTopicMessage('dt-cap', { event: 'created-' + i, data: { id: i } });
		}

		const entry = __devtools.streams.get('dt/cap');
		expect(entry.recentEvents).toHaveLength(20);
		// Oldest five dropped; structural event names prove which entries remain
		// without retaining the payload values just to test FIFO behavior.
		expect(entry.recentEvents[0].event).toBe('created-5');
		expect(entry.recentEvents[19].event).toBe('created-24');
		unsub();
	});

	it('redacts default sensitive keys (case-insensitive) in captured payloads', async () => {
		if (!__devtools) return;
		__devtools.unsafeCapturePayloads = true;
		__devtools.paused = false;
		const store = __stream('dt/redact', { merge: 'crud', key: 'id' });
		const unsub = store.subscribe(() => {});
		await flush();

		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'dt-redact', merge: 'crud', key: 'id' });

		simulateTopicMessage('dt-redact', {
			event: 'created',
			data: {
				id: 'u1',
				name: 'Alice',
				password: 'p4ssw0rd',
				Authorization: 'Bearer xyz',
				profile: { token: 'inner-token', age: 30 }
			}
		});

		const entry = __devtools.streams.get('dt/redact');
		const captured = entry.recentEvents[0].data;
		expect(captured.id).toBe('u1');
		expect(captured.name).toBe('Alice');
		expect(captured.password).toBe('[REDACTED]');
		expect(captured.Authorization).toBe('[REDACTED]');
		expect(captured.profile.token).toBe('[REDACTED]');
		expect(captured.profile.age).toBe(30);
		unsub();
		__devtools.unsafeCapturePayloads = false;
	});

	it('respects __devtools.paused (no capture while paused)', async () => {
		if (!__devtools) return;
		const store = __stream('dt/pause', { merge: 'crud', key: 'id' });
		const unsub = store.subscribe(() => {});
		await flush();

		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'dt-pause', merge: 'crud', key: 'id' });

		__devtools.paused = true;
		simulateTopicMessage('dt-pause', { event: 'created', data: { id: 1 } });

		const entry = __devtools.streams.get('dt/pause');
		expect(entry.recentEvents).toHaveLength(0);
		// lastEvent / lastEventTime still update so the panel shows live activity
		expect(entry.lastEvent).toBe('created');

		// Resume captures new events normally
		__devtools.paused = false;
		simulateTopicMessage('dt-pause', { event: 'updated', data: { id: 1, v: 2 } });
		expect(entry.recentEvents).toHaveLength(1);
		expect(entry.recentEvents[0].data).toEqual({
			dataClass: 'confidential',
			captured: false,
			type: 'object',
			fields: 2
		});
		unsub();
	});
});

// - __stream() dynamic topics ------------------------------------------------

describe('__stream() dynamic topics', () => {
	it('returns a function when isDynamic is true', () => {
		const factory = __stream('rooms/messages', { merge: 'crud', key: 'id' }, true);
		expect(typeof factory).toBe('function');
	});

	it('different args produce separate stores', () => {
		const factory = __stream('rooms/msgs', { merge: 'crud', key: 'id' }, true);

		const store1 = factory('room-1');
		const store2 = factory('room-2');
		expect(store1).not.toBe(store2);
	});

	it('isolates route names and argument values containing cache separators', () => {
		const factory = __stream('a', { merge: 'set' }, true);
		const nested = __stream('a\x01b', { merge: 'set' }, true);
		expect(factory('b\x01c')).not.toBe(nested('c'));
		expect(factory(null)).not.toBe(factory(undefined));
	});

	it('preserves argument type and arity on the wire for cached stores', async () => {
		const factory = __stream('rooms/typed', { merge: 'set' }, true);
		const inputs = [[123], ['123'], ['[1,2]'], [1, 2], ['[]'], [], [[1, 2]], [null], ['[null]']];
		const stores = inputs.map(args => factory(...args));
		expect(new Set(stores).size).toBe(inputs.length);
		for (let i = 0; i < inputs.length; i++) {
			expect(factory(...inputs[i])).toBe(stores[i]);
			const stop = stores[i].subscribe(() => {});
			await flush();
			const request = sendQueuedFn.mock.lastCall[0];
			expect(request).toMatchObject({ rpc: 'rooms/typed', args: inputs[i] });
			simulateRpcResponse(request.id, { ok: true, topic: 'typed', data: null, merge: 'set' });
			stop();
			await flush();
		}
	});

	it('same args return the same cached store', () => {
		const factory = __stream('rooms/cached', { merge: 'crud', key: 'id' }, true);

		const store1 = factory('room-1');
		const store2 = factory('room-1');
		expect(store1).toBe(store2);
	});

	it('makes a cached stream evictable when its initial subscriber throws', () => {
		const factory = __stream('rooms/feed', { merge: 'set' }, true);
		const first = factory('first');
		expect(() => first.subscribe(() => { throw new Error('reader failed'); })).toThrow('reader failed');
		for (let i = 0; i < 1000; i++) factory(i);
		expect(factory('first')).not.toBe(first);
	});

	it('sends args in the stream request', async () => {
		const factory = __stream('rooms/withargs', { merge: 'crud', key: 'id' }, true);
		const store = factory('room-42');
		const unsub = store.subscribe(() => {});

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		expect(sent.rpc).toBe('rooms/withargs');
		expect(sent.args).toEqual(['room-42']);
		expect(sent.stream).toBe(true);

		unsub();
	});
});

// - batch() ------------------------------------------------------------------

describe('batch()', () => {
	it('collects RPC calls and sends as single frame', async () => {
		const add = __rpc('math/add');
		const mul = __rpc('math/mul');

		const promise = batch(() => [add(2, 3), mul(4, 5)]);

		// Should send one frame with batch array
		expect(sendQueuedFn).toHaveBeenCalledTimes(1);
		const sent = sendQueuedFn.mock.calls[0][0];
		expect(sent.batch).toHaveLength(2);
		expect(sent.batch[0].rpc).toBe('math/add');
		expect(sent.batch[1].rpc).toBe('math/mul');

		// Simulate batch response
		simulateTopicMessage('__rpc', {
			event: '__batch',
			data: {
				batch: [
					{ id: sent.batch[0].id, ok: true, data: 5 },
					{ id: sent.batch[1].id, ok: true, data: 20 }
				]
			}
		});

		const results = await promise;
		expect(results).toEqual([5, 20]);
	});

	it('individual promises reject independently on failure', async () => {
		const ok = __rpc('batch/ok');
		const fail = __rpc('batch/fail');

		const promise = batch(() => [ok(), fail()]);

		const sent = sendQueuedFn.mock.calls[0][0];

		simulateTopicMessage('__rpc', {
			event: '__batch',
			data: {
				batch: [
					{ id: sent.batch[0].id, ok: true, data: 'good' },
					{ id: sent.batch[1].id, ok: false, code: 'FAIL', error: 'oops' }
				]
			}
		});

		await expect(promise).rejects.toThrow('oops');
	});

	it.each([false, true])('sends the sequential flag only when requested (%s)', async (sequential) => {
		const a = __rpc('seq/a');
		const b = __rpc('seq/b');
		const promise = batch(() => [a(), b()], sequential ? { sequential: true } : undefined);
		const sent = sendQueuedFn.mock.calls[0][0];
		expect(sent.sequential).toBe(sequential || undefined);
		simulateTopicMessage('__rpc', {
			event: '__batch', data: { batch: sent.batch.map(({ id }) => ({ id, ok: true, data: id })) }
		});
		expect(await promise).toEqual(sent.batch.map(call => call.id));
	});

	it('returns empty array for empty batch', async () => {
		const result = await batch(() => []);
		expect(result).toEqual([]);
		expect(sendQueuedFn).not.toHaveBeenCalled();
	});

	it('batch-of-1 sends a bare RPC frame, not a batch envelope', async () => {
		const fn = __rpc('solo/test');

		const promise = batch(() => [fn('x')]);

		expect(sendQueuedFn).toHaveBeenCalledTimes(1);
		const sent = sendQueuedFn.mock.calls[0][0];
		expect(sent.rpc).toBe('solo/test');
		expect(sent.id).toBeDefined();
		expect(sent.args).toEqual(['x']);
		expect(sent.batch).toBeUndefined();

		simulateRpcResponse(sent.id, { ok: true, data: 'ok' });
		const results = await promise;
		expect(results).toEqual(['ok']);
	});

	it('batch-of-1 still returns an array, matching multi-call batch shape', async () => {
		const fn = __rpc('solo/shape');

		const promise = batch(() => [fn()]);
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: true, data: 42 });
		const results = await promise;
		expect(Array.isArray(results)).toBe(true);
		expect(results).toEqual([42]);
	});

	it('batch-of-1 rejection bubbles through Promise.all', async () => {
		const fn = __rpc('solo/fail');

		const promise = batch(() => [fn()]);
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: false, code: 'BOOM', error: 'nope' });
		await expect(promise).rejects.toThrow('nope');
	});
});

// - .fireAndForget() ---------------------------------------------------------

describe('__rpc().fireAndForget()', () => {
	it('sends a bare {rpc, args} frame with no id', () => {
		const moveCursor = __rpc('cursors/move');
		moveCursor.fireAndForget('board-1', { x: 10, y: 20 });

		expect(sendQueuedFn).toHaveBeenCalledTimes(1);
		const sent = sendQueuedFn.mock.calls[0][0];
		expect(sent.rpc).toBe('cursors/move');
		expect(sent.args).toEqual(['board-1', { x: 10, y: 20 }]);
		expect('id' in sent).toBe(false);
	});

	it('returns void (no Promise)', () => {
		const fn = __rpc('vol/void');
		const ret = fn.fireAndForget();
		expect(ret).toBeUndefined();
	});

	it('does not allocate a pending Map entry', () => {
		const fn = __rpc('vol/no-pending');
		const sizeBefore = __devtools ? __devtools.pending.size : 0;
		fn.fireAndForget('x');
		const sizeAfter = __devtools ? __devtools.pending.size : 0;
		expect(sizeAfter).toBe(sizeBefore);
	});

	it('records the send in the devtools volatile ring buffer', () => {
		const fn = __rpc('vol/track');
		fn.fireAndForget('arg');
		expect(__devtools).toBeTruthy();
		const entries = __devtools.volatile.filter((e) => e !== null);
		expect(entries).toHaveLength(1);
		expect(entries[0].path).toBe('vol/track');
		expect(entries[0].args).toEqual([
			{ dataClass: 'confidential', captured: false, type: 'string', length: 3 }
		]);
	});

	it('drops silently when bufferedAmount exceeds threshold and ticks the dropped counter', () => {
		const fn = __rpc('vol/backpressured');
		mockBufferedAmount = 5 * 1024 * 1024; // 5 MB > default 4 MB
		fn.fireAndForget('x');
		expect(sendQueuedFn).not.toHaveBeenCalled();
		expect(__devtools.volatileDropped).toBe(1);

		// Subsequent drops also count
		fn.fireAndForget('y');
		expect(__devtools.volatileDropped).toBe(2);
	});

	it('respects a configured volatileBackpressureBytes override', () => {
		configure({ volatileBackpressureBytes: 1024 });
		const fn = __rpc('vol/custom-cap');
		mockBufferedAmount = 2048;
		fn.fireAndForget('x');
		expect(sendQueuedFn).not.toHaveBeenCalled();
		expect(__devtools.volatileDropped).toBe(1);
	});

	it('throws in dev when used inside batch()', () => {
		const fn = __rpc('vol/inside-batch');
		expect(() => {
			batch(() => {
				fn.fireAndForget('x');
				return [];
			});
		}).toThrow(/cannot be used inside batch/);
	});

	// This test previously asserted NOTHING - it called fireAndForget and then only
	// described in a comment what it would have liked to check, so it passed against
	// any behaviour at all. It now pins the mirror, which was genuinely broken: the
	// offline branch bumped the module counter without copying it to devtools, and
	// the backpressure branch assigns the WHOLE counter, so the field stayed stale
	// and then jumped by every accumulated offline drop at the next backpressure one.
	it('drops silently when disconnected and mirrors the counter to devtools', async () => {
		expect(__devtools).not.toBeNull();
		const fn = __rpc('vol/offline');
		// The config status listener acts only on 'disconnected'/'failed' (it
		// ignores 'closed') and skips its FIRST status, so the test sends
		// 'disconnected' to reach the offline branch it is named for.
		// Sent twice so it lands whether or not the first-status skip is still armed.
		configure({});
		simulateStatus('disconnected');
		simulateStatus('disconnected');
		await new Promise((r) => setTimeout(r, 10));
		// The counter moving IS the proof the offline branch ran: on any other path
		// `fireAndForget` sends instead of dropping and never touches it.
		const before = __devtools.volatileDropped;
		fn.fireAndForget('x');
		expect(__devtools.volatileDropped).toBe(before + 1);
		fn.fireAndForget('y');
		expect(__devtools.volatileDropped).toBe(before + 2);
	});

	it('emits a one-shot dev warning on first backpressure drop', () => {
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const fn = __rpc('vol/warn-once');
		mockBufferedAmount = 5 * 1024 * 1024;
		fn.fireAndForget('x');
		fn.fireAndForget('y');
		fn.fireAndForget('z');
		const matches = warnSpy.mock.calls.filter((args) => /volatile RPC.*dropped/.test(args[0] || ''));
		expect(matches).toHaveLength(1);
		warnSpy.mockRestore();
	});

	it('coexists with normal RPC calls on the same path', async () => {
		const fn = __rpc('vol/mixed');

		const promise = fn('first');
		const sent = sendQueuedFn.mock.calls[0][0];
		expect(sent.id).toBeDefined();
		simulateRpcResponse(sent.id, { ok: true, data: 'reply' });
		expect(await promise).toBe('reply');

		fn.fireAndForget('second');
		const volatileSent = sendQueuedFn.mock.calls[1][0];
		expect('id' in volatileSent).toBe(false);
		expect(volatileSent.rpc).toBe('vol/mixed');
		expect(volatileSent.args).toEqual(['second']);
	});
});

// - __stream() presence merge -------------------------------------------------

describe('__stream() presence merge', () => {
	it('join adds to presence list', async () => {
		const store = __stream('room/presence', { merge: 'presence' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [],
			topic: 'presence-room',
			merge: 'presence'
		});

		simulateTopicMessage('presence-room', { event: 'join', data: { key: 'user1', name: 'Alice' } });
		expect(values[values.length - 1]).toEqual([{ key: 'user1', name: 'Alice' }]);

		simulateTopicMessage('presence-room', { event: 'join', data: { key: 'user2', name: 'Bob' } });
		expect(values[values.length - 1]).toEqual([
			{ key: 'user1', name: 'Alice' },
			{ key: 'user2', name: 'Bob' }
		]);

		unsub();
	});

	it('join with existing key updates in place', async () => {
		const store = __stream('room/upd', { merge: 'presence' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ key: 'u1', status: 'online' }],
			topic: 'pres-upd',
			merge: 'presence'
		});

		simulateTopicMessage('pres-upd', { event: 'join', data: { key: 'u1', status: 'away' } });
		expect(values[values.length - 1]).toEqual([{ key: 'u1', status: 'away' }]);

		unsub();
	});

	it('leave removes from presence list', async () => {
		const store = __stream('room/leave', { merge: 'presence' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ key: 'u1', name: 'Alice' }, { key: 'u2', name: 'Bob' }],
			topic: 'pres-leave',
			merge: 'presence'
		});

		simulateTopicMessage('pres-leave', { event: 'leave', data: { key: 'u1' } });
		expect(values[values.length - 1]).toEqual([{ key: 'u2', name: 'Bob' }]);

		unsub();
	});

	it('set replaces entire presence list', async () => {
		const store = __stream('room/set', { merge: 'presence' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ key: 'u1' }],
			topic: 'pres-set',
			merge: 'presence'
		});

		simulateTopicMessage('pres-set', { event: 'set', data: [{ key: 'u3' }, { key: 'u4' }] });
		expect(values[values.length - 1]).toEqual([{ key: 'u3' }, { key: 'u4' }]);

		unsub();
	});

	it('update shallow-merges fields into the roster entry, preserving key and identity', async () => {
		const store = __stream('room/field', { merge: 'presence' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ key: 'u1', name: 'Alice' }, { key: 'u2', name: 'Bob' }],
			topic: 'pres-field',
			merge: 'presence'
		});

		simulateTopicMessage('pres-field', { event: 'update', data: { key: 'u1', typing: true } });
		expect(values[values.length - 1]).toEqual([
			{ key: 'u1', name: 'Alice', typing: true },
			{ key: 'u2', name: 'Bob' }
		]);

		// A second field on the same entry layers on without dropping the first.
		simulateTopicMessage('pres-field', { event: 'update', data: { key: 'u1', selection: { start: 0, end: 5 } } });
		expect(values[values.length - 1]).toEqual([
			{ key: 'u1', name: 'Alice', typing: true, selection: { start: 0, end: 5 } },
			{ key: 'u2', name: 'Bob' }
		]);

		// Clearing a field sets it without touching siblings.
		simulateTopicMessage('pres-field', { event: 'update', data: { key: 'u1', typing: false } });
		expect(values[values.length - 1]).toEqual([
			{ key: 'u1', name: 'Alice', typing: false, selection: { start: 0, end: 5 } },
			{ key: 'u2', name: 'Bob' }
		]);

		unsub();
	});

	it('update before its join seeds the entry, and the join keeps the field', async () => {
		const store = __stream('room/race', { merge: 'presence' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [],
			topic: 'pres-race',
			merge: 'presence'
		});

		// A field delta arrives before the join (no entry yet): it seeds the entry.
		simulateTopicMessage('pres-race', { event: 'update', data: { key: 'u9', typing: true } });
		expect(values[values.length - 1]).toEqual([{ key: 'u9', typing: true }]);

		// The later join lands on the same entry (no duplicate), and the field
		// that overtook it stays.
		simulateTopicMessage('pres-race', { event: 'join', data: { key: 'u9', name: 'Late' } });
		expect(values[values.length - 1]).toEqual([{ key: 'u9', name: 'Late', typing: true }]);

		// Only the entry the update seeded: a repeated join replaces a joined one.
		simulateTopicMessage('pres-race', { event: 'join', data: { key: 'u9', name: 'Again' } });
		expect(values[values.length - 1]).toEqual([{ key: 'u9', name: 'Again' }]);

		// A field that overtook the join is newer than the join's own value.
		simulateTopicMessage('pres-race', { event: 'update', data: { key: 'u8', 'lock:title': null } });
		simulateTopicMessage('pres-race', { event: 'join', data: { key: 'u8', name: 'Held', 'lock:title': true } });
		expect(values[values.length - 1][1]).toEqual({ key: 'u8', name: 'Held', 'lock:title': null });

		unsub();
	});

	it('a join replaces an entry the snapshot or an earlier join put there, whatever its shape', async () => {
		// A plain presence stream publishes joins in its own shape (no `data`),
		// and documents a join as replacing the key's entry.
		const store = __stream('room/rejoin-shape', { merge: 'presence' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ key: 'u1', name: 'Ann', status: 'away' }],
			topic: 'pres-shape',
			merge: 'presence'
		});
		simulateTopicMessage('pres-shape', { event: 'join', data: { key: 'u1', name: 'Ann' } });
		expect(values[values.length - 1]).toEqual([{ key: 'u1', name: 'Ann' }]);

		// A refresh replaces the whole roster, marks included.
		simulateTopicMessage('pres-shape', { event: 'update', data: { key: 'u3', typing: true } });
		simulateTopicMessage('pres-shape', { event: 'refreshed', data: [{ key: 'u1', name: 'Ann' }, { key: 'u3', name: 'Cy', status: 'away' }] });
		simulateTopicMessage('pres-shape', { event: 'join', data: { key: 'u3', name: 'Cy' } });
		expect(values[values.length - 1]).toEqual([{ key: 'u1', name: 'Ann' }, { key: 'u3', name: 'Cy' }]);
		simulateTopicMessage('pres-shape', { event: 'leave', data: { key: 'u3' } });

		// A seeded key that left starts clean on its next join.
		simulateTopicMessage('pres-shape', { event: 'update', data: { key: 'u2', typing: true } });
		simulateTopicMessage('pres-shape', { event: 'leave', data: { key: 'u2' } });
		simulateTopicMessage('pres-shape', { event: 'join', data: { key: 'u2', name: 'Bo' } });
		simulateTopicMessage('pres-shape', { event: 'join', data: { key: 'u2', name: 'Bo2' } });
		expect(values[values.length - 1]).toEqual([{ key: 'u1', name: 'Ann' }, { key: 'u2', name: 'Bo2' }]);

		unsub();
	});

	it('update leaves an unrelated entry untouched and join/leave/set stay intact', async () => {
		const store = __stream('room/mixed', { merge: 'presence' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ key: 'a' }, { key: 'b' }],
			topic: 'pres-mixed',
			merge: 'presence'
		});

		simulateTopicMessage('pres-mixed', { event: 'update', data: { key: 'a', typing: true } });
		simulateTopicMessage('pres-mixed', { event: 'join', data: { key: 'c', name: 'C' } });
		simulateTopicMessage('pres-mixed', { event: 'leave', data: { key: 'b' } });
		expect(values[values.length - 1]).toEqual([
			{ key: 'a', typing: true },
			{ key: 'c', name: 'C' }
		]);

		unsub();
	});
});

// - __stream() cursor merge ---------------------------------------------------

describe('__stream() cursor merge', () => {
	it('update adds or replaces cursor entry', async () => {
		const store = __stream('doc/cursors', { merge: 'cursor' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [],
			topic: 'cursors-doc',
			merge: 'cursor'
		});

		simulateTopicMessage('cursors-doc', { event: 'update', data: { key: 'u1', x: 10, y: 20 } });
		expect(values[values.length - 1]).toEqual([{ key: 'u1', x: 10, y: 20 }]);

		simulateTopicMessage('cursors-doc', { event: 'update', data: { key: 'u1', x: 15, y: 25 } });
		expect(values[values.length - 1]).toEqual([{ key: 'u1', x: 15, y: 25 }]);

		unsub();
	});

	it('remove deletes cursor entry', async () => {
		const store = __stream('doc/rm', { merge: 'cursor' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ key: 'u1', x: 0, y: 0 }],
			topic: 'cursors-rm',
			merge: 'cursor'
		});

		simulateTopicMessage('cursors-rm', { event: 'remove', data: { key: 'u1' } });
		expect(values[values.length - 1]).toEqual([]);

		unsub();
	});

	it('set replaces all cursors', async () => {
		const store = __stream('doc/cset', { merge: 'cursor' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ key: 'old' }],
			topic: 'cursors-cset',
			merge: 'cursor'
		});

		simulateTopicMessage('cursors-cset', { event: 'set', data: [{ key: 'new1' }, { key: 'new2' }] });
		expect(values[values.length - 1]).toEqual([{ key: 'new1' }, { key: 'new2' }]);

		unsub();
	});
});

// - __stream() hydrate --------------------------------------------

describe('__stream() hydrate', () => {
	it('sets initial data from SSR before subscribing to live updates', () => {
		const store = __stream('ssr/items', { merge: 'crud', key: 'id' });
		store.hydrate([{ id: 1, name: 'SSR Item' }]);

		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		// First value should be the hydrated data, not undefined
		expect(values[0]).toEqual([{ id: 1, name: 'SSR Item' }]);

		unsub();
	});

	it('returns the same store for chaining', () => {
		const store = __stream('ssr/chain', { merge: 'set' });
		const result = store.hydrate({ count: 0 });
		expect(result).toBe(store);
	});

	describe('shape validation (dev-only)', () => {
		let warn;

		beforeEach(() => {
			warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		});

		afterEach(() => {
			warn.mockRestore();
		});

		it('warns when crud merge is hydrated with a non-array', () => {
			const store = __stream('shape/crud', { merge: 'crud', key: 'id' });
			store.hydrate({ id: 1, name: 'wrong' });
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn.mock.calls[0][0]).toMatch(/hydrate\('shape\/crud'\)/);
			expect(warn.mock.calls[0][0]).toMatch(/merge='crud'/);
			expect(warn.mock.calls[0][0]).toMatch(/expects an array/);
		});

		it('warns when latest merge is hydrated with a non-array', () => {
			const store = __stream('shape/latest', { merge: 'latest' });
			store.hydrate({ items: [] });
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn.mock.calls[0][0]).toMatch(/merge='latest'/);
		});

		it('warns when presence merge is hydrated with a non-array', () => {
			const store = __stream('shape/presence', { merge: 'presence' });
			store.hydrate({ alice: { online: true } });
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn.mock.calls[0][0]).toMatch(/merge='presence'/);
		});

		it('warns when cursor merge is hydrated with a non-array', () => {
			const store = __stream('shape/cursor', { merge: 'cursor' });
			store.hydrate({});
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn.mock.calls[0][0]).toMatch(/merge='cursor'/);
		});

		it('does not warn for set merge with arbitrary shapes', () => {
			const store = __stream('shape/set', { merge: 'set' });
			store.hydrate({ count: 0 });
			store.hydrate(42);
			store.hydrate('hello');
			store.hydrate([1, 2, 3]);
			expect(warn).not.toHaveBeenCalled();
		});

		it('does not warn when crud merge is hydrated with an array', () => {
			const store = __stream('shape/crudArray', { merge: 'crud', key: 'id' });
			store.hydrate([{ id: 1 }, { id: 2 }]);
			expect(warn).not.toHaveBeenCalled();
		});

		it('does not warn for null or undefined hydration', () => {
			const store = __stream('shape/nil', { merge: 'crud' });
			store.hydrate(null);
			store.hydrate(undefined);
			expect(warn).not.toHaveBeenCalled();
		});

		it('warning includes svti.me/merge shortlink', () => {
			const store = __stream('shape/link', { merge: 'crud' });
			store.hydrate({});
			expect(warn.mock.calls[0][0]).toMatch(/svti\.me\/merge/);
		});
	});
});

// - __stream() hydrate + reconnect ------------------------------------------

describe('__stream() hydrate reconnect', () => {
	it('channel keeps hydrated data instead of overwriting with empty placeholder', async () => {
		const store = __stream('hydrate/presence', { merge: 'presence' });
		store.hydrate([{ key: 'u1', name: 'Alice' }]);

		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];

		// Server responds with empty channel placeholder (channel: true)
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [],
			topic: 'hydrate-presence',
			merge: 'presence',
			channel: true
		});

		// Store should still have the hydrated data, not []
		const last = values[values.length - 1];
		expect(last).toEqual([{ key: 'u1', name: 'Alice' }]);

		unsub();
	});

	it('channel keeps hydrated data on WebSocket reconnect', async () => {
		const store = __stream('hydrate/cursors', { merge: 'cursor', key: 'key' });
		store.hydrate([{ key: 'u1', x: 10, y: 20 }]);

		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent1 = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent1.id, {
			ok: true,
			data: [],
			topic: 'hydrate-cursors',
			merge: 'cursor',
			key: 'key',
			channel: true
		});

		// Hydrated value should persist
		expect(values[values.length - 1]).toEqual([{ key: 'u1', x: 10, y: 20 }]);

		// Disconnect and reconnect
		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 250));

		const sent2 = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent2.id, {
			ok: true,
			data: [],
			topic: 'hydrate-cursors',
			merge: 'cursor',
			key: 'key',
			channel: true
		});

		// Still the hydrated data, not empty
		expect(values[values.length - 1]).toEqual([{ key: 'u1', x: 10, y: 20 }]);

		unsub();
	});

	it('keeps a fresh reconnect snapshot over the retained pre-outage event', async () => {
		// The adapter's topic store hands every new listener the last event it
		// dispatched. After a reconnect that event predates the new snapshot.
		retainedTopicValues = new Map();
		const store = __stream('retained/count', { merge: 'set' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: true, data: 0, topic: 'retained-count', merge: 'set' });
		simulateTopicMessage('retained-count', { event: 'set', data: 2 });
		expect(values[values.length - 1]).toBe(2);

		// The server restarts with fresh state while the client is away.
		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 250));
		const resent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(resent.id).not.toBe(sent.id);
		simulateRpcResponse(resent.id, { ok: true, data: 0, topic: 'retained-count', merge: 'set' });
		expect(values[values.length - 1]).toBe(0);

		// Live events after the snapshot still apply.
		simulateTopicMessage('retained-count', { event: 'set', data: 1 });
		expect(values[values.length - 1]).toBe(1);
		unsub();
	});

	it('keeps a cold snapshot over an event still retained by the adapter', async () => {
		configure({ resumeGraceMs: 0 });
		retainedTopicValues = new Map();
		const store = __stream('retained/cold', { merge: 'set' });
		let value;
		const stop = store.subscribe(next => { value = next; });
		await flush();
		const first = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(first.id, { ok: true, data: 0, topic: 'retained-cold', merge: 'set' });
		simulateTopicMessage('retained-cold', { event: 'set', data: 2 });
		expect(value).toBe(2);
		stop();
		await flush();
		const stopAgain = store.subscribe(next => { value = next; });
		await flush();
		const second = sendQueuedFn.mock.calls.map(call => call[0]).filter(frame => frame.rpc).at(-1);
		expect(second.id).not.toBe(first.id);
		simulateRpcResponse(second.id, { ok: true, data: 4, topic: 'retained-cold', merge: 'set' });
		expect(value).toBe(4);
		simulateTopicMessage('retained-cold', { event: 'set', data: 5 });
		expect(value).toBe(5);
		stopAgain();
	});


	it('keeps a cold snapshot over a retained event where WeakRef is missing', async () => {
		vi.stubGlobal('WeakRef', undefined);
		try {
			configure({ resumeGraceMs: 0 });
			retainedTopicValues = new Map();
			const store = __stream('retained/cold-noweak', { merge: 'set' });
			let value;
			const stop = store.subscribe(next => { value = next; });
			await flush();
			const first = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(first.id, { ok: true, data: 0, topic: 'retained-cold-noweak', merge: 'set' });
			simulateTopicMessage('retained-cold-noweak', { event: 'set', data: 2 });
			expect(value).toBe(2);
			stop();
			await flush();
			const stopAgain = store.subscribe(next => { value = next; });
			await flush();
			const second = sendQueuedFn.mock.calls.map(call => call[0]).filter(frame => frame.rpc).at(-1);
			expect(second.id).not.toBe(first.id);
			simulateRpcResponse(second.id, { ok: true, data: 4, topic: 'retained-cold-noweak', merge: 'set' });
			expect(value).toBe(4);
			simulateTopicMessage('retained-cold-noweak', { event: 'set', data: 5 });
			expect(value).toBe(5);
			stopAgain();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it.each([true, false])('sibling fresh stream skips retained prior frame and still buffers in-window live frames (earlyAttach: %s)', async (earlyAttach) => {
		retainedTopicValues = new Map();
		const wire = 'retained-sibling-' + earlyAttach;
		const first = __stream('retained/sibling-a-' + earlyAttach, { merge: 'crud', key: 'id' });
		const second = __stream('retained/sibling-b-' + earlyAttach, { merge: 'crud', key: 'id' });
		let firstVal, secondVal;
		const offFirst = first.subscribe((v) => { firstVal = v; });
		await flush();
		const reqA = sendQueuedFn.mock.calls.at(-1)[0];
		simulateRpcResponse(reqA.id, { ok: true, data: [{ id: 1, text: 'init' }], topic: wire, merge: 'crud', key: 'id', seq: 1 });
		simulateTopicMessage(wire, { event: 'created', data: { id: 99, text: 'stale-prior' }, seq: 50 });
		expect(firstVal).toEqual([{ id: 1, text: 'init' }, { id: 99, text: 'stale-prior' }]);

		// Fresh sibling stream attaches while the topic store still holds seq 50.
		const offSecond = second.subscribe((v) => { secondVal = v; });
		await flush();
		const reqB = sendQueuedFn.mock.calls.at(-1)[0];
		if (earlyAttach) {
			simulateRpcResponse(reqB.id, { attach: true, topic: wire });
			// A genuine live frame arriving during snapshot load must still buffer.
			simulateTopicMessage(wire, { event: 'created', data: { id: 2, text: 'live-in-window' }, seq: 51 });
		}
		simulateRpcResponse(reqB.id, { ok: true, data: [{ id: 1, text: 'fresh' }], topic: wire, merge: 'crud', key: 'id', seq: 50 });
		expect(secondVal).toEqual(
			earlyAttach
				? [{ id: 1, text: 'fresh' }, { id: 2, text: 'live-in-window' }]
				: [{ id: 1, text: 'fresh' }]
		);

		// Post-snapshot live frames continue to apply cleanly.
		simulateTopicMessage(wire, { event: 'created', data: { id: 3, text: 'after' }, seq: 52 });
		expect(secondVal.at(-1)).toEqual({ id: 3, text: 'after' });
		offSecond();
		offFirst();
	});

	it('dynamic-arg replacement ignores pre-restart retained frame on shared wire topic', async () => {
		retainedTopicValues = new Map();
		const notes = __stream('retained/notes', { merge: 'crud', key: 'id' }, true);
		const wire = 'notes:board-1';
		let val0, val1;

		const store0 = notes('board-1', 0);
		const off0 = store0.subscribe((v) => { val0 = v; });
		await flush();
		const req0 = sendQueuedFn.mock.calls.at(-1)[0];
		simulateRpcResponse(req0.id, { ok: true, data: [{ id: 'a', text: 'v1' }], topic: wire, merge: 'crud', key: 'id', seq: 10 });
		simulateTopicMessage(wire, { event: 'created', data: { id: 'stale', text: 'pre-restart' }, seq: 42 });
		expect(val0).toEqual([{ id: 'a', text: 'v1' }, { id: 'stale', text: 'pre-restart' }]);

		// Replace notes('board-1', 0) with notes('board-1', 1) after a server restart.
		// The topic store still retains the pre-restart seq 42 frame.
		const store1 = notes('board-1', 1);
		off0();
		const off1 = store1.subscribe((v) => { val1 = v; });
		await flush();
		const req1 = sendQueuedFn.mock.calls.at(-1)[0];
		simulateRpcResponse(req1.id, { attach: true, topic: wire });
		simulateRpcResponse(req1.id, { ok: true, data: [{ id: 'fresh', text: 'post-restart' }], topic: wire, merge: 'crud', key: 'id', seq: 1 });
		expect(val1).toEqual([{ id: 'fresh', text: 'post-restart' }]);

		// Subsequent post-restart live frames apply cleanly.
		simulateTopicMessage(wire, { event: 'created', data: { id: 'live', text: 'new' }, seq: 2 });
		expect(val1).toEqual([{ id: 'fresh', text: 'post-restart' }, { id: 'live', text: 'new' }]);
		off1();
	});

	it('re-subscribing the same stream skips retained frame while buffering genuine in-window live frames', async () => {
		vi.useFakeTimers();
		try {
			retainedTopicValues = new Map();
			const wire = 'retained-resub-window';
			const store = __stream('retained/resub-window', { merge: 'set' });
			let val;
			const off = store.subscribe((v) => { val = v; });
			await flush();
			const first = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(first.id, { ok: true, data: 'init', topic: wire, merge: 'set' });
			simulateTopicMessage(wire, { event: 'set', data: 'stale-before-drop' });
			expect(val).toBe('stale-before-drop');

			simulateStatus('disconnected');
			simulateStatus('open');
			await vi.advanceTimersByTimeAsync(250);
			const second = sendQueuedFn.mock.calls.at(-1)[0];
			expect(second.id).not.toBe(first.id);
			simulateRpcResponse(second.id, { attach: true, topic: wire });
			// Genuine live frame during subscribe window should buffer and apply over snapshot.
			simulateTopicMessage(wire, { event: 'set', data: 'live-in-window' });
			simulateRpcResponse(second.id, { ok: true, data: 'fresh-snapshot', topic: wire, merge: 'set' });
			expect(val).toBe('live-in-window');

			// Live frames after snapshot apply normally.
			simulateTopicMessage(wire, { event: 'set', data: 'after-snapshot' });
			expect(val).toBe('after-snapshot');
			off();
		} finally {
			vi.useRealTimers();
		}
	});

	it('incremental grace resume still reacts to an unseen cached sourceGap once without re-triggering after recovery', async () => {
		vi.useFakeTimers();
		try {
			retainedTopicValues = new Map();
			configure({ resumeGraceMs: 60000 });
			const wire = 'retained-gap-resume';
			const holder = __stream('retained/gap-holder', { merge: 'crud', key: 'id' });
			const offHolder = holder.subscribe(() => {});
			await flush();
			const reqH = sendQueuedFn.mock.calls.at(-1)[0];
			const target = __stream('retained/gap-target', { merge: 'crud', key: 'id' });
			let targetVal;
			const offTarget1 = target.subscribe((v) => { targetVal = v; });
			await flush();
			const reqT1 = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(reqH.id, { ok: true, data: [{ id: 1 }], topic: wire, merge: 'crud', key: 'id', seq: 7 });
			simulateRpcResponse(reqT1.id, { ok: true, data: [{ id: 1 }], topic: wire, merge: 'crud', key: 'id', seq: 7 });
			expect(targetVal).toEqual([{ id: 1 }]);

			// Target detaches into grace while holder keeps the wire topic store alive.
			offTarget1();
			await flush();
			const gapEnvelope = { topic: wire, event: '__realtime.gap', data: { source: 'pg' }, sourceGap: true };
			simulateTopicMessage(wire, gapEnvelope);

			// Target resumes from grace with seq 7: unseen cached sourceGap must trigger a fresh full snapshot.
			const offTarget2 = target.subscribe((v) => { targetVal = v; });
			await flush();
			const reqT2 = sendQueuedFn.mock.calls.map((c) => c[0]).filter((f) => f.rpc === 'retained/gap-target').at(-1);
			expect(reqT2.seq).toBe(7);
			simulateRpcResponse(reqT2.id, { attach: true, topic: wire });
			simulateRpcResponse(reqT2.id, { ok: true, unchanged: true, topic: wire, merge: 'crud', key: 'id', seq: 7 });
			await vi.advanceTimersByTimeAsync(10);
			const reqT3 = sendQueuedFn.mock.calls.map((c) => c[0]).filter((f) => f.rpc === 'retained/gap-target').at(-1);
			expect(reqT3.id).not.toBe(reqT2.id);
			expect(reqT3.seq).toBeUndefined();
			simulateRpcResponse(reqT3.id, { attach: true, topic: wire });
			simulateRpcResponse(reqT3.id, { ok: true, data: [{ id: 2 }], topic: wire, merge: 'crud', key: 'id', seq: 10 });
			expect(targetVal).toEqual([{ id: 2 }]);

			// Detach and resume again while the same gapEnvelope is still cached on the topicStore:
			// target already loaded past it, so it must not re-trigger another reload.
			offTarget2();
			await flush();
			const offTarget3 = target.subscribe((v) => { targetVal = v; });
			await flush();
			const reqT4 = sendQueuedFn.mock.calls.map((c) => c[0]).filter((f) => f.rpc === 'retained/gap-target').at(-1);
			expect(reqT4.seq).toBe(10);
			simulateRpcResponse(reqT4.id, { attach: true, topic: wire });
			simulateRpcResponse(reqT4.id, { ok: true, unchanged: true, topic: wire, merge: 'crud', key: 'id', seq: 10 });
			await vi.advanceTimersByTimeAsync(100);
			const allTargetReqs = sendQueuedFn.mock.calls.map((c) => c[0]).filter((f) => f.rpc === 'retained/gap-target');
			expect(allTargetReqs).toHaveLength(4);
			expect(targetVal).toEqual([{ id: 2 }]);

			offTarget3();
			offHolder();
		} finally {
			vi.useRealTimers();
		}
	});

	it('channel applies live events on top of hydrated data', async () => {
		const store = __stream('hydrate/live', { merge: 'presence' });
		store.hydrate([{ key: 'u1', name: 'Alice' }]);

		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [],
			topic: 'hydrate-live',
			merge: 'presence',
			channel: true
		});

		// Live event arrives on top of hydrated data
		simulateTopicMessage('hydrate-live', { event: 'join', data: { key: 'u2', name: 'Bob' } });

		const last = values[values.length - 1];
		expect(last).toEqual([{ key: 'u1', name: 'Alice' }, { key: 'u2', name: 'Bob' }]);

		unsub();
	});

	it('set-merge channel keeps hydrated value instead of null', async () => {
		const store = __stream('hydrate/status', { merge: 'set' });
		store.hydrate({ online: 5, queued: 12 });

		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: null,
			topic: 'hydrate-status',
			merge: 'set',
			channel: true
		});

		// Should keep hydrated data, not null
		expect(values[values.length - 1]).toEqual({ online: 5, queued: 12 });

		unsub();
	});

	it('non-channel stream still updates with fresh loader data on reconnect', async () => {
		const store = __stream('hydrate/stats', { merge: 'set' });
		store.hydrate({ count: 100 });

		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent1 = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent1.id, {
			ok: true,
			data: { count: 105 },
			topic: 'hydrate-stats',
			merge: 'set'
		});

		// Fresh loader data replaces hydrated data
		expect(values[values.length - 1]).toEqual({ count: 105 });

		// Disconnect and reconnect
		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 250));

		const sent2 = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent2.id, {
			ok: true,
			data: { count: 110 },
			topic: 'hydrate-stats',
			merge: 'set'
		});

		// Updated again with latest loader data
		expect(values[values.length - 1]).toEqual({ count: 110 });

		unsub();
	});

	it('non-hydrated channel still starts with empty data', async () => {
		const store = __stream('noh/presence', { merge: 'presence' });

		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [],
			topic: 'noh-presence',
			merge: 'presence',
			channel: true
		});

		// No hydration, so the empty placeholder is used
		expect(values[values.length - 1]).toEqual([]);

		unsub();
	});
});

// - __stream() hydrate derived -----------------------------------------------

// A derived subscribe response is a compute the server runs after it has
// subscribed the socket to the output topic. A recompute published before
// that subscribe reaches the client only through this response, so the
// client applies it even when the store already holds a value.

describe('__stream() hydrate derived', () => {
	it('takes a subscribe snapshot that differs from the hydrated value', async () => {
		const store = __stream('hydrate/derived-stats', { merge: 'set' });
		store.hydrate({ state: 1 });

		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];

		simulateRpcResponse(sent.id, {
			ok: true,
			data: { state: 2 },
			topic: 'derived-stats',
			merge: 'set',
			derived: true
		});

		expect(values[values.length - 1]).toEqual({ state: 2 });

		unsub();
	});

	it('takes a zeroed snapshot instead of guessing it is stale', async () => {
		const store = __stream('hydrate/derived-zero', { merge: 'set' });
		store.hydrate({ members: 42, audits: 566 });

		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];

		simulateRpcResponse(sent.id, {
			ok: true,
			data: { members: 0, audits: 0 },
			topic: 'derived-zero',
			merge: 'set',
			derived: true
		});

		expect(values[values.length - 1]).toEqual({ members: 0, audits: 0 });

		unsub();
	});

	it('takes a null snapshot, since null is a value a derived compute can return', async () => {
		const store = __stream('hydrate/derived-null', { merge: 'set' });
		store.hydrate({ incident: 'db-latency' });

		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];

		simulateRpcResponse(sent.id, {
			ok: true,
			data: null,
			topic: 'derived-null',
			merge: 'set',
			derived: true
		});

		expect(values[values.length - 1]).toBeNull();

		unsub();
	});

	it('applies live updates on top of the subscribe snapshot', async () => {
		const store = __stream('hydrate/derived-live', { merge: 'set' });
		store.hydrate({ count: 100 });

		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];

		simulateRpcResponse(sent.id, {
			ok: true,
			data: { count: 101 },
			topic: 'derived-live',
			merge: 'set',
			derived: true
		});

		expect(values[values.length - 1]).toEqual({ count: 101 });

		simulateTopicMessage('derived-live', { event: 'set', data: { count: 120 } });

		expect(values[values.length - 1]).toEqual({ count: 120 });

		unsub();
	});

	it('takes the resync snapshot after a reconnect', async () => {
		const store = __stream('hydrate/derived-reconn', { merge: 'set' });
		store.hydrate({ total: 50 });

		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent1 = sendQueuedFn.mock.calls[0][0];

		simulateRpcResponse(sent1.id, {
			ok: true,
			data: { total: 50 },
			topic: 'derived-reconn',
			merge: 'set',
			derived: true
		});

		simulateTopicMessage('derived-reconn', { event: 'set', data: { total: 75 } });
		expect(values[values.length - 1]).toEqual({ total: 75 });

		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 250));

		const sent2 = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(sent2.id).not.toBe(sent1.id);

		// The sources changed while the socket was down; the recompute was
		// published to nobody, and derived streams have no replay.
		simulateRpcResponse(sent2.id, {
			ok: true,
			data: { total: 90 },
			topic: 'derived-reconn',
			merge: 'set',
			derived: true
		});

		expect(values[values.length - 1]).toEqual({ total: 90 });

		unsub();
	});

	it('takes the snapshot when a subscriber resumes inside the grace window', async () => {
		const store = __stream('resume/derived', { merge: 'set' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const first = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(first.id, {
			ok: true, data: { total: 1 }, topic: 'resume-derived', merge: 'set', derived: true
		});
		expect(values[values.length - 1]).toEqual({ total: 1 });

		unsub();
		await flush();

		sendQueuedFn.mockClear();
		const values2 = [];
		const unsub2 = store.subscribe((v) => values2.push(v));
		// Resumed, not cold-started: the retained value is emitted first.
		expect(values2[0]).toEqual({ total: 1 });
		await flush();
		const second = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(second.id, {
			ok: true, data: { total: 2 }, topic: 'resume-derived', merge: 'set', derived: true
		});

		expect(values2[values2.length - 1]).toEqual({ total: 2 });

		unsub2();
	});

	it('crud-merge derived replaces the hydrated array with the snapshot', async () => {
		const store = __stream('hydrate/derived-crud', { merge: 'crud', key: 'id' });
		store.hydrate([{ id: 1, name: 'Alice' }, { id: 2, name: 'Bob' }]);

		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];

		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ id: 2, name: 'Bob' }],
			topic: 'derived-crud',
			merge: 'crud',
			key: 'id',
			derived: true
		});

		expect(values[values.length - 1]).toEqual([{ id: 2, name: 'Bob' }]);

		// The key index follows the snapshot: Bob moved from position 1 to 0,
		// so an update edits him in place instead of writing past the end.
		simulateTopicMessage('derived-crud', { event: 'updated', data: { id: 2, name: 'Robert' } });
		expect(values[values.length - 1]).toEqual([{ id: 2, name: 'Robert' }]);

		unsub();
	});

	it('non-hydrated derived stream still receives server data', async () => {
		const store = __stream('no-hydrate/derived', { merge: 'set' });

		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];

		simulateRpcResponse(sent.id, {
			ok: true,
			data: { count: 42 },
			topic: 'no-hydrate-derived',
			merge: 'set',
			derived: true
		});

		// No hydration: the first response sets the value
		expect(values[values.length - 1]).toEqual({ count: 42 });

		unsub();
	});
});

// - __stream() WS-status baseline (regression: spurious reconnect on first open) --

describe('__stream() initial-connect status handling', () => {
	it.each(['disconnected', 'connecting'])('reports a drop to %s until the resubscribe succeeds', async (down) => {
		vi.useFakeTimers();
		try {
			statusInitialValue = 'connecting';
			const store = __stream('ws-status/data', { merge: 'set' });
			const statuses = [];
			const stopStatus = store.status.subscribe(s => statuses.push(s));
			const stop = store.subscribe(() => {});
			await flush();
			simulateStatus('open');
			expect(statuses).toEqual(['loading']);
			simulateRpcResponse(sendQueuedFn.mock.calls[0][0].id, { ok: true, data: 1, topic: 'ws-status' });
			simulateStatus('suspended');
			expect(store.status.current).toBe('connected');
			simulateStatus('open');

			// The adapter can replace an open socket without reporting disconnected.
			simulateStatus(down);
			expect(store.status.current).toBe('reconnecting');
			expect(store.current).toBe(1);
			expect(store.error.current).toBeNull();
			simulateStatus('connecting');
			await vi.advanceTimersByTimeAsync(5000);
			expect(sendQueuedFn).toHaveBeenCalledTimes(1);
			simulateStatus('open');
			await vi.advanceTimersByTimeAsync(100);
			expect(sendQueuedFn).toHaveBeenCalledTimes(2);
			expect(statuses).toEqual(['loading', 'connected', 'reconnecting']);
			simulateRpcResponse(sendQueuedFn.mock.calls[1][0].id, { ok: true, data: 2, topic: 'ws-status' });
			expect(store.current).toBe(2);
			expect(statuses).toEqual(['loading', 'connected', 'reconnecting', 'connected']);
			stop();
			stopStatus();
			await flush();
		} finally {
			vi.useRealTimers();
		}
	});

	it('carries an outage across a synchronous subscriber handoff and a late answer', async () => {
		vi.useFakeTimers();
		try {
			const store = __stream('ws-status/handoff', { merge: 'set' });
			const stop = store.subscribe(() => {});
			await flush();
			simulateRpcResponse(sendQueuedFn.mock.calls[0][0].id, { ok: true, data: 1, topic: 'ws-status' });
			stop();
			simulateStatus('connecting');
			const stopNext = store.subscribe(() => {});
			expect(store.status.current).toBe('reconnecting');
			simulateStatus('open');
			await vi.advanceTimersByTimeAsync(100);
			// A replacement can leave the pending subscribe alive.
			simulateStatus('connecting');
			simulateRpcResponse(sendQueuedFn.mock.calls[1][0].id, { ok: true, data: 2, topic: 'ws-status' });
			expect(store.status.current).toBe('reconnecting');
			simulateStatus('open');
			await vi.advanceTimersByTimeAsync(100);
			// A server error with the same code as a transport drop is still an error.
			simulateRpcResponse(sendQueuedFn.mock.calls[2][0].id, { ok: false, code: 'DISCONNECTED', error: 'Rejected' });
			expect(store.status.current).toBe('error');
			stopNext();
			await flush();
		} finally {
			vi.useRealTimers();
		}
	});

	it('keeps recovering through another transport loss but reports terminal failure', async () => {
		vi.useFakeTimers();
		try {
			const store = __stream('ws-status/retry', { merge: 'set' });
			const statuses = [];
			const stopStatus = store.status.subscribe(s => statuses.push(s));
			const stop = store.subscribe(() => {});
			await flush();
			simulateRpcResponse(sendQueuedFn.mock.calls[0][0].id, { ok: true, data: 1, topic: 'ws-status' });
			await vi.advanceTimersByTimeAsync(1000);
			simulateStatus('disconnected');
			simulateStatus('open');
			await vi.advanceTimersByTimeAsync(100);
			expect(sendQueuedFn).toHaveBeenCalledTimes(2);
			simulateStatus('disconnected');
			expect(statuses).toEqual(['loading', 'connected', 'reconnecting']);
			expect(store.error.current?.code).toBe('DISCONNECTED');
			simulateStatus('failed');
			expect(store.status.current).toBe('error');
			expect(store.error.current?.code).toBe('CONNECTION_CLOSED');
			expect(store.current).toBe(1);
			stop();
			stopStatus();
			await flush();
		} finally {
			vi.useRealTimers();
		}
	});

	it('does not treat the first WS open as a reconnect when subscribed mid-connect', async () => {
		// Page-load case: WS is still 'connecting' when the stream's
		// internal status.subscribe runs synchronously. The previous
		// implementation flipped its `firstStatus` flag on the
		// 'connecting' callback, so the next 'open' (the actual first
		// connect) hit the reconnect branch and produced a spurious
		// unsubscribe + refetch round trip.
		statusInitialValue = 'connecting';

		const store = __stream('ws-baseline/data', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		expect(sendQueuedFn.mock.calls.length).toBe(1);
		const sent1 = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent1.id, {
			ok: true,
			data: [{ id: 1 }],
			topic: 'ws-baseline-topic',
			merge: 'crud',
			key: 'id'
		});

		// Now the WS finishes connecting - this is the FIRST 'open'
		// for this stream's lifetime. It must NOT be treated as a reconnect.
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 250));

		// Only the original subscribe should have been sent.
		expect(sendQueuedFn.mock.calls.length).toBe(1);

		// Subsequent 'disconnected' -> 'open' IS a real reconnect and
		// should fire the refetch path.
		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 250));
		expect(sendQueuedFn.mock.calls.length).toBe(2);

		unsub();
	});
});

// - __stream() seq tracking ---------------------------------------

describe('__stream() seq tracking', () => {
	it('sends seq on reconnect request', async () => {
		const store = __stream('seq/data', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent1 = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent1.id, {
			ok: true,
			data: [{ id: 1 }],
			topic: 'seq-topic',
			merge: 'crud',
			key: 'id',
			seq: 10
		});

		// Simulate seq from a pub/sub event
		simulateTopicMessage('seq-topic', { event: 'created', data: { id: 2 }, seq: 11 });

		// Disconnect and reconnect (debounced with jitter - wait for it)
		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 250));

		// Second request should include seq
		expect(sendQueuedFn.mock.calls.length).toBeGreaterThanOrEqual(2);
		const sent2 = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(sent2.seq).toBe(11);

		unsub();
	});

	it.each([undefined, true])('keeps inverted live events with an application marker of %s', async applicationSeq => {
		// A multi-node cluster can deliver two concurrently-published events with
		// inverted seqs (seq is minted atomically, fan-out order is PUBLISH
		// arrival). The events apply in arrival order (key-based merge absorbs
		// that). An application-numbered jump still needs a fresh snapshot.
		const store = __stream('seqmono/data', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent1 = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent1.id, {
			ok: true,
			data: [{ id: 1 }],
			topic: 'seqmono-topic',
			applicationSeq,
			merge: 'crud',
			key: 'id',
			seq: 10
		});

		// Inverted arrival: seq 13 lands before seq 12.
		simulateTopicMessage('seqmono-topic', { event: 'created', data: { id: 3 }, seq: 13 });
		simulateTopicMessage('seqmono-topic', { event: 'created', data: { id: 2 }, seq: 12 });

		// Both events applied regardless of order.
		expect(values[values.length - 1]).toEqual([{ id: 1 }, { id: 3 }, { id: 2 }]);

		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 250));

		// Only a legacy unmarked stream resumes from the high-water mark.
		expect(sendQueuedFn.mock.calls.length).toBeGreaterThanOrEqual(2);
		const sent2 = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(sent2.seq).toBe(applicationSeq ? undefined : 13);

		unsub();
	});
});

// - __stream() reconnect cursor time-check -----------------------------------

describe('__stream() reconnect cursor time-check', () => {
	it('drops the replay cursor and rehydrates fully when the outage exceeds resumeMaxCursorAgeMs', async () => {
		// A long background/blackout makes the retained seq untrustworthy: the
		// server may have pruned data by time while the seq is still in range,
		// so a gap-fill would silently miss it. The stream must rehydrate.
		configure({ resumeMaxCursorAgeMs: 1 });

		const store = __stream('stale/data', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent1 = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent1.id, {
			ok: true,
			data: [{ id: 1 }],
			topic: 'stale-topic',
			merge: 'crud',
			key: 'id',
			seq: 10
		});
		simulateTopicMessage('stale-topic', { event: 'created', data: { id: 2 }, seq: 11 });

		// The outage lasts longer than the 1ms trust bound.
		simulateStatus('disconnected');
		await new Promise((r) => setTimeout(r, 20));
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 250));

		// The reconnect subscribe omits seq: a full rehydrate, not a gap-fill.
		expect(sendQueuedFn.mock.calls.length).toBeGreaterThanOrEqual(2);
		const sent2 = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(sent2.seq).toBeUndefined();
		// The displayed data survived the reconnect - no blank flash before the
		// rehydrate lands (the cursor drop keeps currentValue).
		expect(values[values.length - 1]).toEqual([{ id: 1 }, { id: 2 }]);

		// The rehydrate replaces the view: row 2 was deleted while the socket
		// was down and is gone, not kept from the stale base.
		simulateRpcResponse(sent2.id, { ok: true, data: [{ id: 1 }, { id: 3 }], topic: 'stale-topic', merge: 'crud', key: 'id', seq: 40 });
		expect(values[values.length - 1]).toEqual([{ id: 1 }, { id: 3 }]);
		simulateTopicMessage('stale-topic', { event: 'updated', data: { id: 3, v: 1 }, seq: 41 });
		expect(values[values.length - 1]).toEqual([{ id: 1 }, { id: 3, v: 1 }]);

		unsub();
	});

	it('replaces the view when the server cannot fill the gap and answers a full snapshot', async () => {
		// The cursor is in range, but the server's replay buffer no longer
		// reaches back to it, so it answers with the loader's snapshot instead
		// of a replay. The client must not merge that onto the stale rows.
		configure({ resumeMaxCursorAgeMs: 60000 });

		const store = __stream('evicted/data', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent1 = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent1.id, { ok: true, data: [{ id: 1 }, { id: 2 }], topic: 'evicted-topic', merge: 'crud', key: 'id', seq: 10 });

		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 250));
		const sent2 = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(sent2.seq).toBe(10);

		simulateRpcResponse(sent2.id, { ok: true, data: [{ id: 2, v: 1 }, { id: 4 }], topic: 'evicted-topic', merge: 'crud', key: 'id', seq: 90, replay: false });
		expect(values[values.length - 1]).toEqual([{ id: 2, v: 1 }, { id: 4 }]);

		unsub();
	});

	it.each([
		['starts past the cursor', [{ seq: 13, event: 'deleted', data: { id: 1 } }], 13],
		['is empty while the sequence went back', [], 2]
	])('discards a replay that %s and subscribes again for a full snapshot', async (_, replayed, seq) => {
		// An older server answers whatever its buffer holds after the cursor:
		// a later suffix, or nothing once the buffer restarted. Applying that
		// would keep the rows the client held.
		configure({ resumeMaxCursorAgeMs: 60000 });

		const store = __stream('suffix/data', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent1 = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent1.id, { ok: true, data: [{ id: 1 }, { id: 2 }], topic: 'suffix-topic', merge: 'crud', key: 'id', seq: 10 });

		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 250));
		const sent2 = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(sent2.seq).toBe(10);

		simulateRpcResponse(sent2.id, { ok: true, data: replayed, topic: 'suffix-topic', merge: 'crud', key: 'id', seq, replay: true });
		await flush();
		const sent3 = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(sent3.id).not.toBe(sent2.id);
		expect(sent3.seq).toBeUndefined();
		expect(values[values.length - 1]).toEqual([{ id: 1 }, { id: 2 }]);

		simulateRpcResponse(sent3.id, { ok: true, data: [{ id: 2 }, { id: 3 }], topic: 'suffix-topic', merge: 'crud', key: 'id', seq });
		expect(values[values.length - 1]).toEqual([{ id: 2 }, { id: 3 }]);

		unsub();
	});

	it('reloads when an older server replies with a replay without an epoch', async () => {
		configure({ resumeMaxCursorAgeMs: 60000 });

		const store = __stream('ahead/data', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent1 = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent1.id, { ok: true, data: [{ id: 1 }], topic: 'ahead-topic', merge: 'crud', key: 'id', seq: 10 });

		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 250));
		const sent2 = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(sent2.seq).toBe(10);

		simulateRpcResponse(sent2.id, { ok: true, data: [{ seq: 11, event: 'created', data: { id: 2 } }], topic: 'ahead-topic', merge: 'crud', key: 'id', seq: 12, replay: true });
		await flush();
		const recovery = sendQueuedFn.mock.calls.at(-1)[0];
		expect(recovery.id).not.toBe(sent2.id);
		expect(recovery.seq).toBeUndefined();
		expect(recovery.epoch).toBeUndefined();
		simulateRpcResponse(recovery.id, { ok: true, data: [{ id: 1 }, { id: 2 }, { id: 3 }], topic: 'ahead-topic', merge: 'crud', key: 'id', seq: 12 });
		expect(values.at(-1)).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);

		unsub();
	});

	it('loads a fresh snapshot when the resolved replay topic changes', async () => {
		configure({ resumeMaxCursorAgeMs: 60000 });
		const store = __stream('moved/data', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const initial = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(initial.id, { ok: true, data: [{ id: 'previous' }], topic: 'previous', merge: 'crud', key: 'id', seq: 0, epoch: 81 });
		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((resolve) => setTimeout(resolve, 250));
		const resume = sendQueuedFn.mock.calls.at(-1)[0];
		expect(resume).toMatchObject({ seq: 0, epoch: 81 });

		// The replay buffer can use the same vacant generation for two topics.
		simulateRpcResponse(resume.id, {
			ok: true, data: [{ event: 'created', data: { id: 'current' }, seq: 1 }],
			topic: 'current', merge: 'crud', key: 'id', seq: 1, epoch: 81, replay: true
		});
		await flush();
		const snapshot = sendQueuedFn.mock.calls.at(-1)[0];
		expect(snapshot.id).not.toBe(resume.id);
		expect(snapshot.seq).toBeUndefined();
		expect(snapshot.epoch).toBeUndefined();
		simulateRpcResponse(snapshot.id, { ok: true, data: [{ id: 'current' }], topic: 'current', merge: 'crud', key: 'id', seq: 1, epoch: 81 });
		expect(values.at(-1)).toEqual([{ id: 'current' }]);
		unsub();
	});

	it('updates the replay cursor through a live-frame epoch transition before resuming', async () => {
		configure({ resumeMaxCursorAgeMs: 60000 });

		const store = __stream('shared/epoch-shift', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const initial = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(initial.id, {
			ok: true, data: [{ id: 'init' }], topic: '@s/gallery', merge: 'crud', key: 'id', seq: 0, epoch: 81
		});

		// A live frame arrives under a newer replay generation (epoch 82).
		simulateTopicMessage('@s/gallery', { event: 'created', data: { id: 'p1' }, seq: 1, epoch: 82 });
		await new Promise((resolve) => setTimeout(resolve, 200));
		const resync = sendQueuedFn.mock.calls.at(-1)[0];
		expect(resync.id).not.toBe(initial.id);
		expect(resync).toMatchObject({ seq: 0, epoch: 81 });
		simulateRpcResponse(resync.id, {
			ok: true, data: [{ id: 'init' }, { id: 'p1' }], topic: '@s/gallery', merge: 'crud', key: 'id', seq: 1, epoch: 82, replay: false
		});
		expect(values.at(-1)).toEqual([{ id: 'init' }, { id: 'p1' }]);

		// Reconnecting sends the paired newer cursor (seq: 1, epoch: 82), never the stale subscribe epoch.
		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((resolve) => setTimeout(resolve, 250));
		const resume = sendQueuedFn.mock.calls.at(-1)[0];
		expect(resume).toMatchObject({ seq: 1, epoch: 82 });
		simulateRpcResponse(resume.id, {
			ok: true,
			topic: '@s/gallery',
			merge: 'crud',
			key: 'id',
			seq: 2,
			epoch: 82,
			replay: true,
			data: [{ event: 'created', data: { id: 'p2' }, seq: 2, epoch: 82 }]
		});
		expect(values.at(-1)).toEqual([{ id: 'init' }, { id: 'p1' }, { id: 'p2' }]);
		unsub();
	});

	it('requests a snapshot when a numbered replay cannot cover the full range', async () => {
		configure({ resumeMaxCursorAgeMs: 60000 });

		const store = __stream('nullseq/data', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent1 = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent1.id, { ok: true, data: [{ id: 1 }], topic: 'nullseq-topic', merge: 'crud', key: 'id', seq: 10, epoch: 81 });

		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 250));
		const sent2 = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(sent2.seq).toBe(10);

		simulateRpcResponse(sent2.id, {
			ok: true, topic: 'nullseq-topic', merge: 'crud', key: 'id', seq: 12, epoch: 81, replay: true,
			data: [{ seq: 11, event: 'created', data: { id: 2 } }, { seq: null, event: 'created', data: { id: 3 } }, { seq: 12, event: 'created', data: { id: 4 } }]
		});
		await flush();
		expect(sendQueuedFn.mock.calls.at(-1)[0].id).not.toBe(sent2.id);
		expect(values.at(-1)).toEqual([{ id: 1 }]);

		unsub();
	});

	it('accepts a contiguous set replay in the held generation', async () => {
		configure({ resumeMaxCursorAgeMs: 60000 });

		const store = __stream('sethole/state', { merge: 'set' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent1 = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent1.id, { ok: true, data: 'a', topic: 'sethole-topic', merge: 'set', seq: 10, epoch: 81 });

		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 250));
		const sent2 = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(sent2.seq).toBe(10);
		expect(sent2.epoch).toBe(81);

		simulateRpcResponse(sent2.id, { ok: true, data: [{ seq: 11, event: 'set', data: 'b' }, { seq: 12, event: 'set', data: 'd' }], topic: 'sethole-topic', merge: 'set', seq: 12, epoch: 81, replay: true });
		await flush();
		expect(sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0].id).toBe(sent2.id);
		expect(values[values.length - 1]).toBe('d');

		unsub();
	});

	it('discards a latest replay with a hole even when it reaches the answer sequence', async () => {
		configure({ resumeMaxCursorAgeMs: 60000 });

		const store = __stream('latesthole/feed', { merge: 'latest', max: 10 });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent1 = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent1.id, { ok: true, data: [{ n: 1 }], topic: 'latesthole-topic', merge: 'latest', max: 10, seq: 10 });

		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 250));
		const sent2 = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(sent2.seq).toBe(10);

		simulateRpcResponse(sent2.id, { ok: true, data: [{ seq: 13, event: 'push', data: { n: 4 } }], topic: 'latesthole-topic', merge: 'latest', max: 10, seq: 13, replay: true });
		await flush();
		const sent3 = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(sent3.id).not.toBe(sent2.id);
		expect(sent3.seq).toBeUndefined();
		expect(values[values.length - 1]).toEqual([{ n: 1 }]);

		unsub();
	});

	it('keeps a live frame that arrived during a delta.fromSeq answer whatever the answer numbers its events', async () => {
		// The application numbers the bridged events; a live frame with the
		// same number is a different event and stays.
		configure({ resumeMaxCursorAgeMs: 60000 });

		const store = __stream('bridged/feed', { merge: 'latest', max: 10 });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent1 = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent1.id, { ok: true, data: [{ n: 1 }], topic: 'bridged-topic', merge: 'latest', max: 10, applicationSeq: true, seq: 10 });

		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 250));
		const sent2 = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(sent2.seq).toBe(10);

		simulateRpcResponse(sent2.id, { attach: true, topic: 'bridged-topic' });
		simulateTopicMessage('bridged-topic', { event: 'push', data: { n: 3 }, seq: 12 });
		simulateRpcResponse(sent2.id, { ok: true, data: [{ seq: 12, event: 'push', data: { n: 2 } }], topic: 'bridged-topic', merge: 'latest', max: 10, seq: 12, replay: true, fromSeq: true, applicationSeq: true });
		await flush();
		expect(sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0].id).toBe(sent2.id);
		expect(values[values.length - 1]).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);

		unsub();
	});

	it.each(['after', 'before'])('loads the stream again once an event without a number arrived %s the answer', async (when) => {
		// The event is not in front of the cursor, so an answer from there has it again.
		configure({ resumeMaxCursorAgeMs: 60000 });
		const topic = 'uncounted-' + when;
		const store = __stream(topic + '/feed', { merge: 'latest', max: 10 });
		let rows;
		const unsub = store.subscribe((v) => { rows = v; });
		const lastSent = () => sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		const answer = { ok: true, topic, merge: 'latest', max: 10, applicationSeq: true };
		const bounce = async () => {
			simulateStatus('disconnected');
			simulateStatus('open');
			await new Promise((r) => setTimeout(r, 250));
		};

		await flush();
		simulateRpcResponse(lastSent().id, { ...answer, data: [{ n: 1 }], seq: null });
		simulateTopicMessage(topic, { event: 'created', data: { n: 2 }, seq: 2 });
		await bounce();
		expect(lastSent()).toMatchObject({ seq: 2, applicationSeq: true });
		const uncounted = () => simulateTopicMessage(topic, { event: 'created', data: { n: 4 } });
		if (when === 'before') {
			simulateRpcResponse(lastSent().id, { attach: true, topic });
			uncounted();
		}
		simulateRpcResponse(lastSent().id, { ...answer, data: [{ event: 'created', data: { n: 3 }, seq: 3 }], seq: 3, replay: true, fromSeq: true });
		if (when === 'after') uncounted();
		await flush();
		expect(rows).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }]);

		await bounce();
		expect(lastSent().seq).toBeUndefined();
		simulateRpcResponse(lastSent().id, { ...answer, data: [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }], seq: null });
		await flush();
		expect(rows).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }]);
		unsub();
	});

	it('keeps the replay cursor for a brief bounce within resumeMaxCursorAgeMs', async () => {
		// An ordinary socket bounce still gap-fills from the retained seq - the
		// default 60s bound comfortably covers it.
		configure({ resumeMaxCursorAgeMs: 60000 });

		const store = __stream('fresh/data', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent1 = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent1.id, {
			ok: true,
			data: [{ id: 1 }],
			topic: 'fresh-topic',
			merge: 'crud',
			key: 'id',
			seq: 10
		});
		simulateTopicMessage('fresh-topic', { event: 'created', data: { id: 2 }, seq: 11 });

		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 250));

		const sent2 = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		expect(sent2.seq).toBe(11);

		unsub();
	});
});

// - __rpc() issues propagation -----------------------------------------------

describe('__rpc() issues', () => {
	it('propagates issues array on RpcError', async () => {
		const call = __rpc('val/check');
		const promise = call({ name: '' });

		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: false,
			code: 'VALIDATION',
			error: 'Validation failed',
			issues: [{ path: ['name'], message: 'Required' }]
		});

		try {
			await promise;
		} catch (err) {
			expect(err).toBeInstanceOf(RpcError);
			expect(err.code).toBe('VALIDATION');
			expect(err.issues).toEqual([{ path: ['name'], message: 'Required' }]);
		}
	});

	it('preserves issues array on RpcError returned inside batch()', async () => {
		const call = __rpc('val/batched');
		let p1, p2;
		const batchPromise = batch(() => {
			p1 = call({ name: '' });
			p2 = call({ name: 'ok' });
			return [p1, p2];
		});
		batchPromise.catch(() => {});

		const sent = sendQueuedFn.mock.calls[0][0];
		expect(sent.batch).toHaveLength(2);
		simulateRpcResponse('__batch', {
			batch: [
				{
					id: sent.batch[0].id,
					ok: false,
					code: 'VALIDATION',
					error: 'Validation failed',
					issues: [{ path: ['name'], message: 'Required' }]
				},
				{
					id: sent.batch[1].id,
					ok: true,
					data: { saved: true }
				}
			]
		});

		await expect(p2).resolves.toEqual({ saved: true });
		let caught;
		try {
			await p1;
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(RpcError);
		expect(caught.code).toBe('VALIDATION');
		expect(caught.issues).toEqual([{ path: ['name'], message: 'Required' }]);
	});

	it('forwards protocol metadata onto PROTOCOL_MISMATCH RpcError for single and batched calls', async () => {
		const call = __rpc('proto/check');
		const mismatch = {
			code: 'PROTOCOL_MISMATCH',
			reason: 'too-old',
			server: { current: 4, minimum: 3 },
			client: 2,
			action: 'reject'
		};

		const single = call();
		const sentSingle = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sentSingle.id, {
			ok: false,
			code: 'PROTOCOL_MISMATCH',
			error: 'Client protocol version is below the server minimum',
			protocol: mismatch
		});
		let singleErr;
		try {
			await single;
		} catch (err) {
			singleErr = err;
		}
		expect(singleErr).toBeInstanceOf(RpcError);
		expect(singleErr.code).toBe('PROTOCOL_MISMATCH');
		expect(singleErr.protocol).toEqual(mismatch);
		expect(Object.isFrozen(singleErr.protocol)).toBe(true);
		expect(Object.isFrozen(singleErr.protocol.server)).toBe(true);

		let b1, b2;
		const batchPromise = batch(() => {
			b1 = call();
			b2 = call();
			return [b1, b2];
		});
		batchPromise.catch(() => {});
		b2.catch(() => {});
		const sentBatch = sendQueuedFn.mock.calls[1][0];
		simulateRpcResponse('__batch', {
			batch: [
				{
					id: sentBatch.batch[0].id,
					ok: false,
					code: 'PROTOCOL_MISMATCH',
					error: 'Client protocol version is below the server minimum',
					protocol: mismatch
				},
				{
					id: sentBatch.batch[1].id,
					ok: false,
					code: 'PROTOCOL_MISMATCH',
					error: 'Client protocol version is below the server minimum',
					protocol: mismatch
				}
			]
		});
		let batchErr;
		try {
			await b1;
		} catch (err) {
			batchErr = err;
		}
		expect(batchErr).toBeInstanceOf(RpcError);
		expect(batchErr.code).toBe('PROTOCOL_MISMATCH');
		expect(batchErr.protocol).toEqual(mismatch);

		const pendingCall = call();
		simulateRpcResponse('__batch', {
			ok: false,
			batchRejected: true,
			code: 'PROTOCOL_MISMATCH',
			error: 'Client protocol version is below the server minimum',
			issues: [{ path: ['batch'], message: 'Unsupported batch version' }],
			protocol: mismatch
		});
		let rejectedErr;
		try {
			await pendingCall;
		} catch (err) {
			rejectedErr = err;
		}
		expect(rejectedErr).toBeInstanceOf(RpcError);
		expect(rejectedErr.code).toBe('PROTOCOL_MISMATCH');
		expect(rejectedErr.issues).toEqual([{ path: ['batch'], message: 'Unsupported batch version' }]);
		expect(rejectedErr.protocol).toEqual(mismatch);
	});
});

// - Dynamic stream subscribe wrapper stability -----------------------

describe('__stream() dynamic subscribe wrapper', () => {
	it('does not nest wrappers on repeated cache hits', () => {
		const factory = __stream('bug4/test', { merge: 'crud', key: 'id' }, true);

		// First access creates the store and wraps subscribe
		const store1 = factory('room-1');
		const unsub1 = store1.subscribe(() => {});

		// Second access returns the same cached store
		const store2 = factory('room-1');
		expect(store2).toBe(store1);

		// Subscribe again - should not create nested wrappers
		const unsub2 = store2.subscribe(() => {});

		unsub1();
		unsub2();
	});
});

// - batch() cleanup on throw ----------------------------------------

describe('batch() devtools instrumentation', () => {
	// The batch branch returns before the normal `_devtoolsStart`, so it must
	// record its calls itself: storing only the raw resolve/reject would keep
	// calls made inside `batch()` out of the pending map and the history ring -
	// a blind spot over exactly the path bulk traffic uses.
	it('records batched calls in the devtools pending map and history ring', async () => {
		expect(__devtools).not.toBeNull();
		// TWO calls deliberately: a batch of one is sent as a bare RPC frame rather
		// than a batch envelope, so a single-call batch would not exercise this path.
		const add = __rpc('batch/dt-add');
		const mul = __rpc('batch/dt-mul');
		const promise = batch(() => [add(2, 3), mul(4, 5)]);
		// Selected by shape, not by index: other frames can precede the batch.
		const sent = sendQueuedFn.mock.calls.map((c) => c[0]).find((m) => m && m.batch);
		expect(sent).toBeTruthy();
		// In flight: visible in pending, which it never was before.
		expect([...__devtools.pending.values()].some((e) => e.path === 'batch/dt-add')).toBe(true);

		simulateTopicMessage('__rpc', {
			event: '__batch',
			data: {
				batch: [
					{ id: sent.batch[0].id, ok: true, data: 5 },
					{ id: sent.batch[1].id, ok: true, data: 20 }
				]
			}
		});
		await promise;

		// Settled: off the pending map and onto the history ring, both of them.
		expect([...__devtools.pending.values()].some((e) => e.path === 'batch/dt-add')).toBe(false);
		const done = __devtools.history.filter(Boolean);
		expect(done.map((r) => r.path)).toEqual(expect.arrayContaining(['batch/dt-add', 'batch/dt-mul']));
		const rec = done.find((r) => r.path === 'batch/dt-add');
		expect(rec.ok).toBe(true);
		expect(rec.result).toEqual({
			dataClass: 'confidential',
			captured: false,
			type: 'number'
		});
	});
});

describe('batch() cleanup on throw', () => {
	it('cleans up if fn() throws synchronously', async () => {
		expect(() => {
			batch(() => { throw new Error('sync boom'); });
		}).toThrow('sync boom');

		// Subsequent batch should work fine (no leftover state)
		const fn = __rpc('batch/ok2');
		const promise = batch(() => [fn()]);
		const sent = sendQueuedFn.mock.lastCall[0];
		expect(sent.rpc).toBe('batch/ok2');
		simulateRpcResponse(sent.id, { ok: true, data: 'ok' });
		expect(await promise).toEqual(['ok']);
	});
});

// - Stream pagination (client) -------------------------------------

describe('__stream() pagination', () => {
	it('tracks hasMore and cursor from server response', async () => {
		const store = __stream('pag/data', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ id: 1 }],
			topic: 'pag-topic',
			merge: 'crud',
			key: 'id',
			hasMore: true,
			cursor: 'cur1'
		});

		expect(store.hasMore).toBe(true);
		expect(values[values.length - 1]).toEqual([{ id: 1 }]);

		unsub();
	});

	it('loadMore sends cursor and appends results', async () => {
		const store = __stream('pag/more', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ id: 1 }],
			topic: 'pag-more-topic',
			merge: 'crud',
			key: 'id',
			hasMore: true,
			cursor: 'cur1'
		});

		// Call loadMore
		const morePromise = store.loadMore();

		// Should send a new request with cursor
		const moreSent = sendQueuedFn.mock.calls[1][0];
		expect(moreSent.cursor).toBe('cur1');
		expect(moreSent.stream).toBe(true);

		// Simulate server response for loadMore
		simulateRpcResponse(moreSent.id, {
			ok: true,
			data: [{ id: 2 }, { id: 3 }],
			hasMore: false,
			cursor: null
		});

		const hasMore = await morePromise;
		expect(hasMore).toBe(false);

		const lastValue = values[values.length - 1];
		expect(lastValue).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);

		unsub();
	});

	it('removes top-level reserved keys from keyed snapshot and page rows without modifying the input', async () => {
		const store = __stream('pag/nested', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe(value => values.push(value));
		await flush();
		const tags = [{ name: 'first', prototype: 'kept' }];
		const first = JSON.parse('{"id":1,"prototype":"dropped","__proto__":{"polluted":1}}');
		first.tags = tags;
		simulateRpcResponse(sendQueuedFn.mock.calls[0][0].id, {
			ok: true, data: [first], topic: 'pag-nested', merge: 'crud', key: 'id', cursor: 'next', hasMore: true
		});
		expect(Object.keys(values.at(-1)[0])).toEqual(['id', 'tags']);
		expect(values.at(-1)[0].tags).toBe(tags);
		const more = store.loadMore();
		const second = JSON.parse('{"id":2,"constructor":{"prototype":{"polluted":1}}}');
		second.tags = tags;
		simulateRpcResponse(sendQueuedFn.mock.calls[1][0].id, { ok: true, data: [second], hasMore: false });
		await more;
		expect(Object.keys(values.at(-1)[1])).toEqual(['id', 'tags']);
		expect(Object.keys(first)).toEqual(['id', 'prototype', '__proto__', 'tags']);
		expect(Object.keys(second)).toEqual(['id', 'constructor', 'tags']);
		unsub();
	});

	it('removes top-level reserved keys on hydrate and live keyed updates and keeps clean rows by identity', async () => {
		const store = __stream('pag/hydrate-live', { merge: 'crud', key: 'id' });
		const cleanRows = [{ id: 1, geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] } }];
		store.hydrate(cleanRows);
		expect(store.current[0]).toBe(cleanRows[0]);

		const dirtyHydrate = JSON.parse('[{"id":1,"\\u005f_proto__":{"polluted":1},"meta":{"__proto__":{"kept":1}}}]');
		store.hydrate(dirtyHydrate);
		expect(Object.keys(store.current[0])).toEqual(['id', 'meta']);
		// Nested values stay as parsed: an own __proto__ there is ordinary data.
		expect(store.current[0].meta).toBe(dirtyHydrate[0].meta);

		const unsub = store.subscribe(() => {});
		await flush();
		simulateRpcResponse(sendQueuedFn.mock.calls[0][0].id, {
			ok: true, data: cleanRows, topic: 'pag-hydrate-live', merge: 'crud', key: 'id'
		});
		expect(store.current[0]).toBe(cleanRows[0]);

		const cleanLive = { id: 2, meta: { ok: true } };
		simulateTopicMessage('pag-hydrate-live', { event: 'created', data: cleanLive });
		expect(store.current[1]).toBe(cleanLive);

		const dirtyLive = JSON.parse('{"id":2,"constructor":"bad","nested":[{"constructor":"kept"}]}');
		simulateTopicMessage('pag-hydrate-live', { event: 'updated', data: dirtyLive });
		expect(Object.keys(store.current[1])).toEqual(['id', 'nested']);
		expect(store.current[1].nested).toBe(dirtyLive.nested);
		unsub();
	});

	it('never changes a prototype while merging keyed rows that carry reserved keys at any depth', async () => {
		const evil = (head) => JSON.parse('{' + head + ',"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":2}},"prototype":{"polluted":3},'
			+ '"meta":{"__proto__":{"polluted":4},"constructor":{"prototype":{"polluted":5}}},"list":[{"__proto__":{"polluted":6}}]}');
		const prototypes = (value, seen = new Set()) => {
			if (value === null || typeof value !== 'object' || seen.has(value)) return [];
			seen.add(value);
			const proto = Object.getPrototypeOf(value);
			const own = proto === Object.prototype || proto === Array.prototype || proto === null ? [] : [proto];
			return own.concat(...Object.keys(value).map(k => prototypes(value[k], seen)));
		};
		const cases = [
			['crud', 'id', i => evil('"id":' + i), [['created', 1], ['created', 2], ['updated', 1], ['deleted', 2]]],
			['presence', 'key', i => evil('"key":"k' + i + '"'), [['update', 1], ['join', 1], ['join', 2], ['update', 2], ['leave', 2]]],
			['cursor', 'key', i => evil('"key":"k' + i + '"'), [['update', 1], ['update', 2], ['update', 1]]]
		];
		for (const [merge, key, row, events] of cases) {
			const topic = 'proto-' + merge;
			const store = __stream('proto/' + merge, { merge, key });
			const unsub = store.subscribe(() => {});
			await flush();
			const seen = [];
			const check = label => { if (prototypes(store.current).length) seen.push(merge + ' ' + label); };
			const sent = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(sent.id, { ok: true, data: [row(9)], topic, merge, key, cursor: 'next', hasMore: true });
			check('snapshot');
			for (const [event, i] of events) {
				simulateTopicMessage(topic, { event, data: row(i) });
				check(event + ' ' + i);
			}
			simulateTopicMessage(topic, { event: merge === 'crud' ? 'refreshed' : 'set', data: [row(3), row(4)] });
			check('replace');
			simulateTopicMessage(topic, { event: merge === 'crud' ? 'created' : 'update', data: row(5) });
			check('after replace');
			if (merge === 'crud') {
				const more = store.loadMore();
				simulateRpcResponse(sendQueuedFn.mock.calls.at(-1)[0].id, { ok: true, data: [row(6)], hasMore: false });
				await more;
				check('page');
			}
			store.hydrate([row(7)]);
			check('hydrate');
			expect(seen).toEqual([]);
			unsub();
		}
		expect(Object.prototype).not.toHaveProperty('polluted');
		expect(Function.prototype).not.toHaveProperty('polluted');
	});

	it('loadMore returns false when no cursor or hasMore', async () => {
		const store = __stream('pag/nocur', { merge: 'crud', key: 'id' });
		const unsub = store.subscribe(() => {});

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ id: 1 }],
			topic: 'pag-nocur-topic',
			merge: 'crud',
			key: 'id'
			// No hasMore or cursor
		});

		const result = await store.loadMore();
		expect(result).toBe(false);

		unsub();
	});

	// A paginated crud stream can receive an entry as a live 'created' event
	// and later get the SAME entry re-served inside a loadMore page slice.
	// A blind concat duplicates the key, and a keyed {#each} then throws
	// each_key_duplicate and aborts the render pre-commit (list silently
	// freezes). loadMore must upsert page rows that carry the key.
	async function setupPaginated(path, topic, initial, responseExtra = {}) {
		const store = __stream(path, { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: initial,
			topic,
			merge: 'crud',
			key: 'id',
			hasMore: true,
			cursor: 'cur1',
			...responseExtra
		});
		return { store, values, unsub, last: () => values[values.length - 1] };
	}

	/** Fire loadMore and answer it with the given page slice. */
	async function loadPage(store, page) {
		const morePromise = store.loadMore();
		const moreSent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(moreSent.id, { ok: true, data: page, hasMore: false, cursor: null });
		return morePromise;
	}

	function ids(arr) {
		return arr.map((x) => x.id);
	}

	it('keyed pages and live events ignore keyless rows and report the stream key', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const ctx = await setupPaginated('page/keyless', 'page-keyless', [{ id: 1 }]);
			simulateTopicMessage('page-keyless', { event: 'created', data: { title: 'missing' } });
			await loadPage(ctx.store, [{ title: 'also missing' }, null, { id: 2 }]);
			expect(ctx.last()).toEqual([{ id: 1 }, { id: 2 }]);
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn.mock.calls[0][0]).toContain('page/keyless');
			expect(warn.mock.calls[0][0]).toContain('"id"');
			ctx.unsub();
		} finally { warn.mockRestore(); }
	});

	it.each([false, true])('pagination and live additions share the max cap (prepend: %s)', async (prepend) => {
		const ctx = await setupPaginated('page/capped/' + prepend, 'page-capped', [{ id: 1 }, { id: 2 }], { max: 2, prepend });
		await loadPage(ctx.store, [{ id: 3 }, { id: 4 }]);
		expect(ids(ctx.last())).toEqual(prepend ? [1, 2, 3, 4] : [3, 4]);
		simulateTopicMessage('page-capped', { event: 'created', data: { id: 5 } });
		expect(ids(ctx.last())).toEqual(prepend ? [5, 1, 2, 3] : [4, 5]);
		ctx.unsub();
	});

	it.each(['presence', 'cursor'])('%s ignores missing keys and caps snapshots, pages, and events', async (merge) => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const ctx = await setupPaginated('page/' + merge, 'page-keyed', [{ key: 1 }, { missing: true }], { merge, max: 2 });
			await loadPage(ctx.store, [{ key: 2 }, { key: null }, { missing: true }]);
			expect(ctx.last()).toEqual([{ key: 2 }, { key: null }]);
			simulateTopicMessage('page-keyed', { event: merge === 'presence' ? 'join' : 'update', data: { key: 3 } });
			expect(ctx.last()).toEqual([{ key: null }, { key: 3 }]);
			simulateTopicMessage('page-keyed', { event: 'update', data: { missing: true } });
			expect(ctx.last()).toEqual([{ key: null }, { key: 3 }]);
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn.mock.calls[0][0]).toContain('"key"');
			ctx.unsub();
		} finally { warn.mockRestore(); }
	});

	it('snapshots omit keyless rows and apply max without changing the supplied array', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const initial = [{ id: 1 }, { title: 'missing' }, { id: 2 }, { id: 3 }];
			const ctx = await setupPaginated('page/snapshot-cap', 'page-snapshot-cap', initial, { max: 2 });
			expect(ctx.last()).toEqual([{ id: 2 }, { id: 3 }]);
			expect(initial).toHaveLength(4);
			ctx.store.hydrate(initial);
			expect(ctx.last()).toEqual([{ id: 2 }, { id: 3 }]);
			ctx.unsub();
		} finally { warn.mockRestore(); }
	});

	it('loadMore dedupes a page entry already received as a live created event', async () => {
		const ctx = await setupPaginated('pag/dedupe', 'pag-dedupe-topic', [{ id: 1, name: 'first' }]);

		simulateTopicMessage('pag-dedupe-topic', { event: 'created', data: { id: 99, name: 'live' } });
		expect(ids(ctx.last())).toEqual([1, 99]);

		await loadPage(ctx.store, [{ id: 2, name: 'old' }, { id: 99, name: 'paged' }]);

		// No duplicate key, existing row upserted in place, fresh row appended
		expect(ids(ctx.last())).toEqual([1, 99, 2]);
		expect(ctx.last()[1]).toEqual({ id: 99, name: 'paged' });
		expect(new Set(ids(ctx.last())).size).toBe(ctx.last().length);

		ctx.unsub();
	});

	it('loadMore dedupes with prepend: true (older page appends at tail, matching newest-first live order)', async () => {
		const ctx = await setupPaginated('pag/dedupe-pre', 'pag-dedupe-pre-topic', [{ id: 1 }], { prepend: true });

		simulateTopicMessage('pag-dedupe-pre-topic', { event: 'created', data: { id: 99, name: 'live' } });
		expect(ids(ctx.last())).toEqual([99, 1]);

		await loadPage(ctx.store, [{ id: 99, name: 'paged' }, { id: 0, name: 'older' }]);

		expect(ids(ctx.last())).toEqual([99, 1, 0]);
		expect(ctx.last()[0]).toEqual({ id: 99, name: 'paged' });

		ctx.unsub();
	});

	it('loadMore page copy supersedes a plain optimistic row, same as a live event would', async () => {
		const ctx = await setupPaginated('pag/opt', 'pag-opt-topic', [{ id: 1, name: 'A' }]);

		ctx.store.optimistic('created', { id: 't1', name: 'Pending' });
		expect(ids(ctx.last())).toEqual([1, 't1']);

		await loadPage(ctx.store, [{ id: 't1', name: 'ServerCopy' }, { id: 2, name: 'B' }]);

		// Server-confirmed page data reconciles the optimistic row in place
		// (identical to the live-event reconcile semantics); no duplicate key
		expect(ids(ctx.last())).toEqual([1, 't1', 2]);
		expect(ctx.last()[1]).toEqual({ id: 't1', name: 'ServerCopy' });

		ctx.unsub();
	});

	it('rebuilds the visible window after a page evicts a row with an outstanding edit', async () => {
		const ctx = await setupPaginated('pag/manual-evict', 'pag-manual-evict', [{ id: 'a' }, { id: 'b' }], { max: 2 });
		try {
			const deleted = ctx.store.optimistic('deleted', { id: 'b' });
			const updated = ctx.store.optimistic('updated', { id: 'a', draft: true });
			await loadPage(ctx.store, [{ id: 'c' }]);
			expect(ctx.last()).toEqual([{ id: 'c' }]);
			updated();
			expect(ctx.last()).toEqual([{ id: 'c' }]);
			deleted();
			expect(ctx.last()).toEqual([{ id: 'b' }, { id: 'c' }]);
		} finally { ctx.unsub(); }
	});

	it('rebuilds a reordered successful mutator while retaining a separate optimistic row', async () => {
		const ctx = await setupPaginated('pag/mutate-reorder', 'pag-mutate-reorder', [{ id: 'a' }, { id: 'b' }]);
		try {
			const created = ctx.store.optimistic('created', { id: 'c' });
			await ctx.store.mutate(async () => {}, ([first, second, ...rest]) => [second, first, ...rest]);
			expect(ctx.last()).toEqual([{ id: 'b' }, { id: 'a' }, { id: 'c' }]);
			created();
			expect(ctx.last()).toEqual([{ id: 'b' }, { id: 'a' }]);
		} finally { ctx.unsub(); }
	});

	it('loadMore during an in-flight mutate applies the page to server state (survives queue drain)', async () => {
		const ctx = await setupPaginated('pag/queue', 'pag-queue-topic', [{ id: 1, name: 'A' }]);

		let resolveOp;
		const opPromise = ctx.store.mutate(
			() => new Promise((r) => { resolveOp = r; }),
			{ event: 'created', data: { id: 't1', name: 'Pending' } }
		);
		expect(ids(ctx.last())).toEqual([1, 't1']);

		await loadPage(ctx.store, [{ id: 2, name: 'B' }, { id: 1, name: 'A2' }]);

		// Page visible immediately, overlaid entry still present, no duplicate of id 1
		expect(ids(ctx.last())).toEqual([1, 2, 't1']);
		expect(ctx.last()[0]).toEqual({ id: 1, name: 'A2' });

		// The resolved value is not applied: settle graduates the optimistic
		// change itself, so the row keeps the 'Pending' body until a live event
		// supersedes it.
		resolveOp({ ok: true });
		await opPromise;

		// After the queue drains the page rows must survive (they were applied
		// to the un-overlaid server state, not the discarded display overlay)
		expect(ids(ctx.last())).toEqual([1, 2, 't1']);
		expect(ctx.last()[1]).toEqual({ id: 2, name: 'B' });
		expect(ctx.last()[2]).toEqual({ id: 't1', name: 'Pending' });
		expect(new Set(ids(ctx.last())).size).toBe(ctx.last().length);

		ctx.unsub();
	});

	it('loadMore page row does not confirm an in-flight mutate on the same key', async () => {
		const ctx = await setupPaginated('pag/collide', 'pag-collide-topic', [{ id: 5, name: 'Old' }]);

		let resolveOp;
		const opPromise = ctx.store.mutate(
			() => new Promise((r) => { resolveOp = r; }),
			{ event: 'updated', data: { id: 5, name: 'New' } }
		);
		expect(ctx.last()[0]).toEqual({ id: 5, name: 'New' });

		// The page re-serves row 5 as it looked at query time, i.e. BEFORE the
		// in-flight rename. It is not a confirmation of that rename.
		await loadPage(ctx.store, [{ id: 5, name: 'Old' }, { id: 6, name: 'F' }]);

		// Optimistic edit still overlays the older page copy, page row appended
		expect(ctx.last()[0]).toEqual({ id: 5, name: 'New' });
		expect(ids(ctx.last())).toEqual([5, 6]);

		resolveOp({ id: 5, name: 'New' });
		await opPromise;

		// The rename succeeded, so it must survive the drain (a page row that
		// absorbed the queue entry would drop it back to 'Old')
		expect(ctx.last()[0]).toEqual({ id: 5, name: 'New' });
		expect(new Set(ids(ctx.last())).size).toBe(ctx.last().length);

		ctx.unsub();
	});

	it('loadMore page row does not resurrect a row an in-flight mutate is deleting', async () => {
		const ctx = await setupPaginated('pag/del', 'pag-del-topic', [{ id: 1, name: 'A' }, { id: 2, name: 'B' }]);

		let resolveOp;
		const opPromise = ctx.store.mutate(
			() => new Promise((r) => { resolveOp = r; }),
			{ event: 'deleted', data: { id: 1 } }
		);
		expect(ids(ctx.last())).toEqual([2]);

		// The page still carries row 1 - it was queried before the delete.
		await loadPage(ctx.store, [{ id: 1, name: 'A' }, { id: 3, name: 'C' }]);
		expect(ids(ctx.last())).toEqual([2, 3]);

		resolveOp({ ok: true });
		await opPromise;

		// The delete succeeded, so row 1 must stay gone after the drain
		expect(ids(ctx.last())).toEqual([2, 3]);
		expect(ids(ctx.last())).not.toContain(1);

		ctx.unsub();
	});

	it('loadMore dedupes a presence page against a live join', async () => {
		const ctx = await setupPaginated('pag/pres', 'pag-pres-topic', [{ key: 'u1', name: 'One' }], {
			merge: 'presence'
		});

		simulateTopicMessage('pag-pres-topic', { event: 'join', data: { key: 'u9', name: 'Live' } });
		expect(ctx.last().map((x) => x.key)).toEqual(['u1', 'u9']);

		await loadPage(ctx.store, [{ key: 'u2', name: 'Two' }, { key: 'u9', name: 'Paged' }]);

		expect(ctx.last().map((x) => x.key)).toEqual(['u1', 'u9', 'u2']);
		expect(ctx.last()[1]).toEqual({ key: 'u9', name: 'Paged' });
		expect(new Set(ctx.last().map((x) => x.key)).size).toBe(ctx.last().length);

		ctx.unsub();
	});

	it('loadMore dedupes a cursor page against a live update', async () => {
		const ctx = await setupPaginated('pag/cur', 'pag-cur-topic', [{ key: 'c1', x: 1 }], {
			merge: 'cursor'
		});

		simulateTopicMessage('pag-cur-topic', { event: 'update', data: { key: 'c9', x: 9 } });
		expect(ctx.last().map((x) => x.key)).toEqual(['c1', 'c9']);

		await loadPage(ctx.store, [{ key: 'c2', x: 2 }, { key: 'c9', x: 99 }]);

		expect(ctx.last().map((x) => x.key)).toEqual(['c1', 'c9', 'c2']);
		expect(ctx.last()[1]).toEqual({ key: 'c9', x: 99 });
		expect(new Set(ctx.last().map((x) => x.key)).size).toBe(ctx.last().length);

		ctx.unsub();
	});

	it('loadMore does not mutate an array the store already emitted', async () => {
		const ctx = await setupPaginated('pag/emit', 'pag-emit-topic', [{ id: 1, name: 'A' }]);
		const alreadyEmitted = ctx.last();
		const before = JSON.parse(JSON.stringify(alreadyEmitted));

		// The page supersedes row 1, which is an in-place replace on the working
		// array. Every publish site in this file copies before emitting, and
		// hydrate() adopts the caller's array as-is, so a page must never write
		// through to an array a consumer is already holding.
		await loadPage(ctx.store, [{ id: 1, name: 'A2' }, { id: 2, name: 'B' }]);

		expect(alreadyEmitted).toEqual(before);
		expect(ctx.last()[0]).toEqual({ id: 1, name: 'A2' });

		ctx.unsub();
	});

	it('loadMore collapses duplicate keys inside a single page (last row wins)', async () => {
		const ctx = await setupPaginated('pag/inpage', 'pag-inpage-topic', [{ id: 1 }]);

		await loadPage(ctx.store, [{ id: 5, name: 'first' }, { id: 5, name: 'second' }]);

		expect(ids(ctx.last())).toEqual([1, 5]);
		expect(ctx.last()[1]).toEqual({ id: 5, name: 'second' });

		ctx.unsub();
	});

	// These pages must carry KEY-BEARING rows that repeat a key WITHIN the page.
	// rebuildIndex keeps no index for set/latest, so an existing-key replace can
	// never fire for them and could not tell the guarded path from the unguarded
	// one; the in-page collapse is the only behaviour the guard actually gates.
	it('loadMore keeps plain concat for merge: set (no key index to dedupe against)', async () => {
		const ctx = await setupPaginated('pag/set', 'pag-set-topic', [{ id: 1 }, { id: 2 }], {
			merge: 'set'
		});

		await loadPage(ctx.store, [{ id: 5, n: 'a' }, { id: 5, n: 'b' }]);

		// Both id 5 rows survive: set never dedupes, in-page or otherwise
		expect(ids(ctx.last())).toEqual([1, 2, 5, 5]);
		expect(ctx.last()[2]).toEqual({ id: 5, n: 'a' });

		ctx.unsub();
	});

	it('loadMore keeps plain concat for merge: latest (no key index to dedupe against)', async () => {
		const ctx = await setupPaginated('pag/latest', 'pag-latest-topic', [{ id: 1 }, { id: 2 }], {
			merge: 'latest'
		});

		await loadPage(ctx.store, [{ id: 5, n: 'a' }, { id: 5, n: 'b' }]);

		expect(ids(ctx.last())).toEqual([1, 2, 5, 5]);
		expect(ctx.last()[2]).toEqual({ id: 5, n: 'a' });

		ctx.unsub();
	});
});

// - Binary RPC (client) --------------------------------------------

describe('__binaryRpc()', () => {
	it('sends binary frame with header and payload', async () => {
		const upload = __binaryRpc('upload/avatar');
		const buffer = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0]).buffer;

		const promise = upload(buffer, 'photo.jpg');

		// Should have sent exactly one message
		expect(sendQueuedFn).toHaveBeenCalledTimes(1);

		// The frame should be an ArrayBuffer starting with 0x00
		const frame = sendQueuedFn.mock.calls[0][0];
		expect(frame).toBeInstanceOf(ArrayBuffer);
		const bytes = new Uint8Array(frame);
		expect(bytes[0]).toBe(0x00);
		const headerLength = new DataView(frame).getUint16(1);
		const header = JSON.parse(new TextDecoder().decode(bytes.subarray(3, 3 + headerLength)));
		expect(header).toMatchObject({ rpc: 'upload/avatar', args: ['photo.jpg'] });
		expect(bytes.subarray(3 + headerLength)).toEqual(new Uint8Array(buffer));
		simulateRpcResponse(header.id, { ok: true, data: 'received' });
		await expect(promise).resolves.toBe('received');
	});

	it('resolves when server responds', async () => {
		const upload = __binaryRpc('upload/test');
		const buffer = new Uint8Array([1, 2, 3]).buffer;

		const promise = upload(buffer);

		// Extract the correlation ID from the binary frame header
		const frame = sendQueuedFn.mock.calls[0][0];
		const bytes = new Uint8Array(frame);
		const headerLen = (bytes[1] << 8) | bytes[2];
		const headerJson = new TextDecoder().decode(frame.slice(3, 3 + headerLen));
		const header = JSON.parse(headerJson);

		simulateRpcResponse(header.id, { ok: true, data: { url: '/uploads/test.bin' } });

		const result = await promise;
		expect(result).toEqual({ url: '/uploads/test.bin' });
	});
});

// - __upload() streaming uploads --------------------------------------------

/** Drain enough microtasks for the upload pump to send all queued chunks. */
async function flushUpload(times = 12) {
	for (let i = 0; i < times; i++) {
		await new Promise((r) => setTimeout(r, 0));
	}
}

/**
 * Compute the `frameSize` value that produces a target per-chunk payload
 * size, accounting for the chunk-0 envelope overhead (12 bytes header +
 * argsLen). Used by tests that exercise multi-chunk behavior and want
 * deterministic payload sizes regardless of the path string length.
 *
 * Pre-rename, tests passed `chunkSize: <payloadBytes>` directly because
 * the old semantic was "payload bytes per chunk." Post-rename, frameSize
 * is wire frame bytes; payload per chunk is `frameSize - 12 - argsLen`.
 */
function frameSizeForPayload(path, args, payloadBytes) {
	const argsJson = JSON.stringify({ rpc: path, args: args.length > 0 ? args : undefined });
	const argsLen = new TextEncoder().encode(argsJson).length;
	return 12 + argsLen + payloadBytes;
}

function parseUploadChunk(buf) {
	const view = new DataView(buf);
	const u8 = new Uint8Array(buf);
	const frameType = view.getUint8(0);
	const flags = view.getUint8(1);
	const hasArgs = (flags & 0x01) !== 0;
	const isLast = (flags & 0x02) !== 0;
	const streamId = view.getUint32(2, false);
	const seq = view.getUint32(6, false);
	let payloadOffset = 10;
	let argsHeader = null;
	if (hasArgs) {
		const argsLen = view.getUint16(10, false);
		payloadOffset = 12 + argsLen;
		argsHeader = JSON.parse(new TextDecoder().decode(u8.subarray(12, 12 + argsLen)));
	}
	const payload = buf.byteLength > payloadOffset ? u8.subarray(payloadOffset).slice() : null;
	return { frameType, flags, hasArgs, isLast, streamId, seq, argsHeader, payload };
}

function parseUploadCancel(buf) {
	const view = new DataView(buf);
	return {
		frameType: view.getUint8(0),
		ctrlType: view.getUint8(1),
		streamId: view.getUint32(2, false)
	};
}

function simulateUploadResponse(streamId, data) {
	const hex = (streamId >>> 0).toString(16).padStart(8, '0');
	simulateTopicMessage('__upload', { event: hex, data });
}

describe('__upload()', () => {
	it('sends a single-chunk upload and resolves on server success', async () => {
		const avatar = __upload('uploads/single');
		const handle = avatar(new Uint8Array([1, 2, 3, 4]).buffer, 'cat.png');
		await flushUpload();

		expect(sendQueuedFn).toHaveBeenCalledTimes(1);
		const frame = parseUploadChunk(sendQueuedFn.mock.calls[0][0]);
		expect(frame.frameType).toBe(0x01);
		expect(frame.hasArgs).toBe(true);
		expect(frame.isLast).toBe(true);
		expect(frame.seq).toBe(0);
		expect(frame.argsHeader).toEqual({ rpc: 'uploads/single', args: ['cat.png'] });
		expect(Array.from(frame.payload)).toEqual([1, 2, 3, 4]);

		simulateUploadResponse(handle.streamId, { ok: true, data: { url: '/u/cat.png' } });
		await expect(handle).resolves.toEqual({ url: '/u/cat.png' });
	});

	it('preserves issues and protocol metadata on rejected upload RpcError', async () => {
		const upload = __upload('uploads/validated');
		const handle1 = upload(new Uint8Array([1, 2]).buffer);
		await flushUpload();
		simulateUploadResponse(handle1.streamId, {
			ok: false,
			code: 'VALIDATION',
			error: 'Upload invalid',
			issues: [{ path: ['file'], message: 'Too small' }]
		});
		let valErr;
		try {
			await handle1;
		} catch (err) {
			valErr = err;
		}
		expect(valErr).toBeInstanceOf(RpcError);
		expect(valErr.code).toBe('VALIDATION');
		expect(valErr.issues).toEqual([{ path: ['file'], message: 'Too small' }]);

		const handle2 = upload(new Uint8Array([3, 4]).buffer);
		await flushUpload();
		const mismatch = {
			code: 'PROTOCOL_MISMATCH',
			reason: 'too-old',
			server: { current: 3, minimum: 2 },
			client: 1,
			action: 'reject'
		};
		simulateUploadResponse(handle2.streamId, {
			ok: false,
			code: 'PROTOCOL_MISMATCH',
			error: 'Client protocol version is below the server minimum',
			protocol: mismatch
		});
		let protoErr;
		try {
			await handle2;
		} catch (err) {
			protoErr = err;
		}
		expect(protoErr).toBeInstanceOf(RpcError);
		expect(protoErr.code).toBe('PROTOCOL_MISMATCH');
		expect(protoErr.protocol).toEqual(mismatch);
	});

	it('streams a multi-chunk upload with sequential seq and isLast on the last frame', async () => {
		// Post-rename: `frameSize` is wire frame bytes; payload-per-chunk is
		// derived by subtracting envelope overhead (12 + argsLen). Compute the
		// frame size that yields 4-byte payloads regardless of path length.
		configure({ upload: { frameSize: frameSizeForPayload('uploads/multi', [], 4) } });
		const avatar = __upload('uploads/multi');
		const handle = avatar(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]).buffer);
		await flushUpload();

		// 9 bytes / 4 = 3 chunks (4, 4, 1)
		expect(sendQueuedFn).toHaveBeenCalledTimes(3);
		const frames = sendQueuedFn.mock.calls.map((c) => parseUploadChunk(c[0]));
		expect(frames[0].seq).toBe(0);
		expect(frames[0].hasArgs).toBe(true);
		expect(frames[0].isLast).toBe(false);
		expect(Array.from(frames[0].payload)).toEqual([1, 2, 3, 4]);

		expect(frames[1].seq).toBe(1);
		expect(frames[1].hasArgs).toBe(false);
		expect(frames[1].isLast).toBe(false);
		expect(Array.from(frames[1].payload)).toEqual([5, 6, 7, 8]);

		expect(frames[2].seq).toBe(2);
		expect(frames[2].hasArgs).toBe(false);
		expect(frames[2].isLast).toBe(true);
		expect(Array.from(frames[2].payload)).toEqual([9]);

		simulateUploadResponse(handle.streamId, { ok: true, data: 9 });
		await expect(handle).resolves.toBe(9);
	});

	it('sends a single chunk-0 frame with isLast and no payload for an empty source', async () => {
		const avatar = __upload('uploads/empty');
		const handle = avatar(new Uint8Array(0).buffer);
		await flushUpload();

		expect(sendQueuedFn).toHaveBeenCalledTimes(1);
		const frame = parseUploadChunk(sendQueuedFn.mock.calls[0][0]);
		expect(frame.hasArgs).toBe(true);
		expect(frame.isLast).toBe(true);
		expect(frame.payload).toBeNull();

		simulateUploadResponse(handle.streamId, { ok: true, data: { ok: true } });
		await expect(handle).resolves.toEqual({ ok: true });
	});

	it('accepts ArrayBufferView (Uint8Array slice) as a source', async () => {
		const avatar = __upload('uploads/view');
		const big = new Uint8Array([10, 20, 30, 40, 50]);
		const slice = big.subarray(1, 4); // [20, 30, 40]
		const handle = avatar(slice);
		await flushUpload();

		const frame = parseUploadChunk(sendQueuedFn.mock.calls[0][0]);
		expect(Array.from(frame.payload)).toEqual([20, 30, 40]);
		simulateUploadResponse(handle.streamId, { ok: true, data: 'ok' });
		await handle;
	});

	it('accepts a Blob source', async () => {
		if (typeof Blob === 'undefined') return;
		const avatar = __upload('uploads/blob');
		const blob = new Blob([new Uint8Array([100, 101, 102])]);
		const handle = avatar(blob, 'photo.jpg');
		await flushUpload();

		expect(sendQueuedFn).toHaveBeenCalledTimes(1);
		const frame = parseUploadChunk(sendQueuedFn.mock.calls[0][0]);
		expect(frame.argsHeader).toEqual({ rpc: 'uploads/blob', args: ['photo.jpg'] });
		expect(Array.from(frame.payload)).toEqual([100, 101, 102]);
		expect(handle.total).toBe(3);

		simulateUploadResponse(handle.streamId, { ok: true, data: 'ok' });
		await handle;
	});

	it('accepts a ReadableStream source and reports total as undefined', async () => {
		if (typeof ReadableStream === 'undefined') return;
		configure({ upload: { frameSize: frameSizeForPayload('uploads/stream', [], 4) } });
		const stream = new ReadableStream({
			start(ctrl) {
				ctrl.enqueue(new Uint8Array([1, 2, 3]));
				ctrl.enqueue(new Uint8Array([4, 5, 6, 7]));
				ctrl.enqueue(new Uint8Array([8]));
				ctrl.close();
			}
		});
		const avatar = __upload('uploads/stream');
		const handle = avatar(stream);
		expect(handle.total).toBeUndefined();
		expect(handle.progress).toBeUndefined();
		await flushUpload();

		// 3 + 4 + 1 = 8 bytes, chunkSize=4 -> 2 chunks
		const frames = sendQueuedFn.mock.calls.map((c) => parseUploadChunk(c[0]));
		const concat = [];
		for (const f of frames) if (f.payload) concat.push(...f.payload);
		expect(concat).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
		expect(frames[frames.length - 1].isLast).toBe(true);

		simulateUploadResponse(handle.streamId, { ok: true, data: concat.length });
		await expect(handle).resolves.toBe(8);
	});

	it('rejects with RpcError on server error response', async () => {
		const avatar = __upload('uploads/err');
		const handle = avatar(new Uint8Array([1]).buffer);
		await flushUpload();

		simulateUploadResponse(handle.streamId, { ok: false, code: 'PAYLOAD_TOO_LARGE', error: 'too big' });
		await expect(handle).rejects.toThrow('too big');
		await expect(handle).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
	});

	it('cancel() sends a 0x02 frame and rejects with CANCELLED', async () => {
		const avatar = __upload('uploads/cancel');
		const handle = avatar(new Uint8Array([1, 2, 3]).buffer);
		await flushUpload();

		const sentBefore = sendQueuedFn.mock.calls.length;
		handle.cancel('user clicked stop');

		// One more frame (the cancel)
		expect(sendQueuedFn.mock.calls.length).toBe(sentBefore + 1);
		const cancel = parseUploadCancel(sendQueuedFn.mock.calls[sentBefore][0]);
		expect(cancel.frameType).toBe(0x02);
		expect(cancel.ctrlType).toBe(0x10);
		expect(cancel.streamId).toBe(handle.streamId);

		await expect(handle).rejects.toMatchObject({ code: 'CANCELLED' });
	});

	it('rejects in-flight uploads with DISCONNECTED on status disconnected', async () => {
		const avatar = __upload('uploads/disc');
		const handle = avatar(new Uint8Array([1, 2, 3]).buffer);
		await flushUpload();

		simulateStatus('disconnected');
		await expect(handle).rejects.toMatchObject({ code: 'DISCONNECTED' });
	});

	it('rejects in-flight uploads with CONNECTION_CLOSED when the connection fails', async () => {
		const avatar = __upload('uploads/failed');
		const handle = avatar(new Uint8Array([1, 2, 3]).buffer);
		await flushUpload();

		simulateStatus('failed');
		await expect(handle).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
	});

	it('cancelling an upload after the connection failed sends no cancel frame', async () => {
		__rpc('warmup/upload-cancel')('x').catch(() => {});
		await flushUpload();
		simulateStatus('failed');
		const connects = connectFn.mock.calls.length;
		const sends = sendQueuedFn.mock.calls.length;

		const handle = __upload('uploads/late-cancel')(new Uint8Array([1, 2, 3]).buffer);
		handle.cancel('gone');
		await expect(handle).rejects.toMatchObject({ code: 'CANCELLED' });
		await flushUpload();
		expect(connectFn.mock.calls.length).toBe(connects);
		expect(sendQueuedFn.mock.calls.length).toBe(sends);
	});

	it('emits progress events with sent/total/percent/chunks', async () => {
		configure({ upload: { frameSize: frameSizeForPayload('uploads/progress', [], 4) } });
		const avatar = __upload('uploads/progress');
		const handle = avatar(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer);
		const events = [];
		handle.on('progress', (p) => events.push(p));
		await flushUpload();

		expect(events.length).toBe(2);
		expect(events[0]).toMatchObject({ sent: 4, total: 8, percent: 0.5, chunks: 1 });
		expect(events[1]).toMatchObject({ sent: 8, total: 8, percent: 1, chunks: 2 });

		simulateUploadResponse(handle.streamId, { ok: true, data: 8 });
		await handle;
	});

	it('emits complete with the server return value', async () => {
		const avatar = __upload('uploads/done');
		const handle = avatar(new Uint8Array([1]).buffer);
		let completed = null;
		handle.on('complete', (data) => { completed = data; });
		await flushUpload();

		simulateUploadResponse(handle.streamId, { ok: true, data: { url: '/x' } });
		await handle;
		expect(completed).toEqual({ url: '/x' });
	});

	it('emits cancel and error when cancelled', async () => {
		const avatar = __upload('uploads/cancel-evt');
		const handle = avatar(new Uint8Array([1, 2, 3]).buffer);
		const fired = [];
		handle.on('cancel', (r) => fired.push(['cancel', r]));
		handle.on('error', (e) => fired.push(['error', e.code]));
		await flushUpload();

		handle.cancel('stop');
		await expect(handle).rejects.toThrow();
		expect(fired).toEqual([['cancel', 'stop'], ['error', 'CANCELLED']]);
	});

	it('integrates with AbortController via cancel()', async () => {
		const avatar = __upload('uploads/abort');
		const handle = avatar(new Uint8Array([1, 2]).buffer);
		const ac = new AbortController();
		ac.signal.addEventListener('abort', () => handle.cancel('aborted'));
		await flushUpload();

		ac.abort();
		await expect(handle).rejects.toMatchObject({ code: 'CANCELLED' });
	});

	it('assigns unique streamIds across concurrent uploads', async () => {
		const avatar = __upload('uploads/many');
		const a = avatar(new Uint8Array([1]).buffer);
		const b = avatar(new Uint8Array([2]).buffer);
		const c = avatar(new Uint8Array([3]).buffer);
		expect(a.streamId).not.toBe(b.streamId);
		expect(b.streamId).not.toBe(c.streamId);
		expect(a.streamIdHex).toMatch(/^[0-9a-f]{8}$/);

		await flushUpload();
		simulateUploadResponse(a.streamId, { ok: true, data: 'a' });
		simulateUploadResponse(b.streamId, { ok: true, data: 'b' });
		simulateUploadResponse(c.streamId, { ok: true, data: 'c' });
		expect(await a).toBe('a');
		expect(await b).toBe('b');
		expect(await c).toBe('c');
	});

	it('ignores envelopes for unknown streamIds', async () => {
		const avatar = __upload('uploads/unknown');
		const handle = avatar(new Uint8Array([1]).buffer);
		await flushUpload();

		// Wrong streamId - should be silently ignored
		simulateUploadResponse(handle.streamId + 12345, { ok: true, data: 'no' });

		// Real response after a tick still resolves
		simulateUploadResponse(handle.streamId, { ok: true, data: 'yes' });
		await expect(handle).resolves.toBe('yes');
	});

	it('rejects with TypeError synchronously for unsupported source types', async () => {
		const avatar = __upload('uploads/bad');
		const handle = avatar(/** @type {any} */ ('not a buffer'));
		await flushUpload();
		await expect(handle).rejects.toMatchObject({ code: 'SOURCE_ERROR' });
	});

	it('uses the 12KB default frame size when nothing is discovered or configured', async () => {
		// Default frame size is 12288 bytes (wire frame, NOT payload). With
		// 12 + argsLen envelope overhead, payload-per-chunk is slightly under
		// 12288. A 13000-byte source still fits in 2 chunks.
		const avatar = __upload('uploads/default-chunk');
		const handle = avatar(new Uint8Array(13000).buffer);
		await flushUpload();

		const frames = sendQueuedFn.mock.calls.map((c) => parseUploadChunk(c[0]));
		expect(frames.length).toBe(2);
		// Hard invariant: every wire frame fits inside the 12KB default cap.
		expect(sendQueuedFn.mock.calls[0][0].byteLength).toBeLessThanOrEqual(12 * 1024);
		expect(sendQueuedFn.mock.calls[1][0].byteLength).toBeLessThanOrEqual(12 * 1024);
		expect(frames[1].isLast).toBe(true);
		// Total payload bytes round-trip exactly the source size.
		const totalPayload = frames.reduce((acc, f) => acc + (f.payload?.byteLength ?? 0), 0);
		expect(totalPayload).toBe(13000);

		simulateUploadResponse(handle.streamId, { ok: true, data: 13000 });
		await handle;
	});

	it('auto-discovers frame size from server __cap on the next upload', async () => {
		// First upload: default frame size (12288)
		const avatar = __upload('uploads/discover');
		const handle1 = avatar(new Uint8Array(8000).buffer);
		await flushUpload();
		expect(sendQueuedFn).toHaveBeenCalledTimes(1);

		// Server response carries __cap=1048576 (1MB adapter cap)
		simulateUploadResponse(handle1.streamId, { ok: true, data: 'first', __cap: 1024 * 1024 });
		await handle1;

		// Second upload: post-rename, the framework uses the FULL discovered
		// cap as the frame size (no 0.9 safety factor). Per-chunk payload is
		// 1MB minus envelope overhead, which still comfortably fits 800KB in
		// one chunk; the wire frame stays at or below 1MB.
		sendQueuedFn.mockClear();
		const handle2 = avatar(new Uint8Array(800 * 1024).buffer);
		await flushUpload();

		const frames2 = sendQueuedFn.mock.calls.map((c) => parseUploadChunk(c[0]));
		expect(frames2.length).toBe(1);
		expect(frames2[0].isLast).toBe(true);
		expect(frames2[0].payload.byteLength).toBe(800 * 1024);
		// Hard invariant: wire frame never exceeds the discovered adapter cap.
		expect(sendQueuedFn.mock.calls[0][0].byteLength).toBeLessThanOrEqual(1024 * 1024);

		simulateUploadResponse(handle2.streamId, { ok: true, data: 'second' });
		await handle2;
	});

	it('user-configured chunkSize wins over auto-discovered cap', async () => {
		const avatar = __upload('uploads/user-wins');

		// First upload primes the discovery cache to 1MB
		const h1 = avatar(new Uint8Array(100).buffer);
		await flushUpload();
		simulateUploadResponse(h1.streamId, { ok: true, data: 'ok', __cap: 1024 * 1024 });
		await h1;

		// User explicitly sets a smaller frame size (well under the 1MB cap).
		// Verifies that user override beats auto-discovery; the 4-byte payload
		// math accounts for the chunk-0 envelope overhead (12 + argsLen).
		configure({ upload: { frameSize: frameSizeForPayload('uploads/user-wins', [], 4) } });
		sendQueuedFn.mockClear();

		const h2 = avatar(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer);
		await flushUpload();

		// 8 bytes / 4 = 2 chunks (NOT 1, despite the discovered 1MB cap)
		expect(sendQueuedFn).toHaveBeenCalledTimes(2);
		simulateUploadResponse(h2.streamId, { ok: true, data: 'ok' });
		await h2;
	});

	it('updates discovery from a response even after the handle settled', async () => {
		const avatar = __upload('uploads/late-cap');

		// First upload. Cancel before response arrives.
		const h1 = avatar(new Uint8Array(8).buffer);
		await flushUpload();
		h1.cancel();
		await expect(h1).rejects.toMatchObject({ code: 'CANCELLED' });

		// A late server response still arrives (with __cap). Settled handle
		// should still update the discovery cache.
		simulateUploadResponse(h1.streamId, { ok: true, data: 'late', __cap: 1024 * 1024 });

		// Next upload picks up the discovered value
		sendQueuedFn.mockClear();
		const h2 = avatar(new Uint8Array(500 * 1024).buffer);
		await flushUpload();

		const frames = sendQueuedFn.mock.calls.map((c) => parseUploadChunk(c[0]));
		expect(frames.length).toBe(1);
		expect(frames[0].payload.byteLength).toBe(500 * 1024);
		simulateUploadResponse(h2.streamId, { ok: true, data: 'ok' });
		await h2;
	});

	it('paces sends when conn.bufferedAmount exceeds the high-water mark, resumes when it drops below low-water', async () => {
		// Tight watermarks so we can verify quickly
		configure({ upload: { frameSize: frameSizeForPayload('uploads/pace', [], 4), highWaterMark: 100, lowWaterMark: 30 } });
		const avatar = __upload('uploads/pace');
		// 12 bytes = 3 chunks at 4-byte payload per chunk
		const handle = avatar(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]).buffer);

		// Simulate a backed-up WS: bufferedAmount is high after the first chunk goes out
		mockBufferedAmount = 200;

		// Let the pump send chunk 0 then enter the pacing wait
		await new Promise((r) => setTimeout(r, 100));
		expect(sendQueuedFn).toHaveBeenCalledTimes(1);

		// Drop bufferedAmount below low-water; pump should resume and finish
		mockBufferedAmount = 10;
		// Pacing polls every 50ms; give it a couple of cycles
		await new Promise((r) => setTimeout(r, 200));

		expect(sendQueuedFn).toHaveBeenCalledTimes(3);
		simulateUploadResponse(handle.streamId, { ok: true, data: 12 });
		await handle;
	});

	it('does not pace when conn.bufferedAmount is undefined (older adapter)', async () => {
		// Override the connect mock to omit bufferedAmount entirely
		connectFn.mockImplementation(() => ({
			sendQueued: sendMockFrame,
		send: sendMockFrame,
			// no bufferedAmount
			...connShape
		}));
		configure({ upload: { frameSize: frameSizeForPayload('uploads/no-bp', [], 4), highWaterMark: 100, lowWaterMark: 30 } });
		const avatar = __upload('uploads/no-bp');
		const handle = avatar(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer);
		await flushUpload();

		// All chunks should send back-to-back without pacing
		expect(sendQueuedFn).toHaveBeenCalledTimes(2);
		simulateUploadResponse(handle.streamId, { ok: true, data: 8 });
		await handle;
	});

	it('pacing wait exits on cancel, rejecting with CANCELLED', async () => {
		configure({ upload: { frameSize: frameSizeForPayload('uploads/pace-cancel', [], 4), highWaterMark: 50, lowWaterMark: 10 } });
		const avatar = __upload('uploads/pace-cancel');
		const handle = avatar(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]).buffer);

		mockBufferedAmount = 100; // stuck above high-water

		// Let the pump enter the pacing wait
		await new Promise((r) => setTimeout(r, 80));

		// Cancel mid-pace; the wait loop should exit promptly
		handle.cancel('user stopped');
		await expect(handle).rejects.toMatchObject({ code: 'CANCELLED' });

		// We should have sent chunk 0 and the cancel control frame, no more
		const cancelFrames = sendQueuedFn.mock.calls
			.map((c) => new Uint8Array(c[0]))
			.filter((u8) => u8[0] === 0x02);
		expect(cancelFrames.length).toBe(1);
	});
});

// -- __upload() frameSize hard cap + chunkSize alias deprecation --------------
//
// Rationale: pre-rename, `chunkSize` was raw payload bytes per chunk, with
// no clamp and no warn. A user setting chunkSize == adapter.maxPayloadLength
// silently produced frames slightly over the cap (the envelope overhead
// added 12+argsLen bytes), and uWS closed the connection with code 1009.
// The fix renames the knob to `frameSize` (= max wire frame bytes), enforces
// a hard ceiling at the discovered adapter cap, and subtracts envelope
// overhead per chunk internally.

describe('__upload() receiver credits', () => {
	beforeEach(() => { uploadServerGrantsCredits = true; });

	function chunkFrames() {
		return sendQueuedFn.mock.calls.map((c) => c[0]).filter((f) => f instanceof ArrayBuffer && new Uint8Array(f)[0] === 0x01).map(parseUploadChunk);
	}

	it('sends chunk 0 with a path header, then only the granted sequence numbers', async () => {
		configure({ upload: { frameSize: 12 + JSON.stringify({ path: 'uploads/credit' }).length + 2 } });
		const handle = __upload('uploads/credit')(new Uint8Array(12).map((_, i) => i).buffer);
		const progress = [];
		handle.on('progress', (p) => progress.push(p.sent));
		await flushUpload();
		expect(chunkFrames().map((f) => f.seq)).toEqual([0]);
		expect(chunkFrames()[0].argsHeader).toEqual({ path: 'uploads/credit' });
		expect(progress).toEqual([]);

		simulateUploadResponse(handle.streamId, { flow: 1, creditEnd: 3 });
		await flushUpload();
		expect(chunkFrames().map((f) => f.seq)).toEqual([0, 1, 2]);
		expect(progress).toEqual([2, 4, 6]);

		// A stale or duplicate grant adds nothing.
		simulateUploadResponse(handle.streamId, { flow: 1, creditEnd: 2 });
		await flushUpload();
		expect(chunkFrames()).toHaveLength(3);

		simulateUploadResponse(handle.streamId, { flow: 1, creditEnd: 100 });
		await flushUpload();
		const frames = chunkFrames();
		expect(frames.map((f) => f.seq)).toEqual([0, 1, 2, 3, 4, 5]);
		expect(frames.at(-1).isLast).toBe(true);
		expect(frames.flatMap((f) => Array.from(f.payload))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

		simulateUploadResponse(handle.streamId, { ok: true, data: 'done' });
		await expect(handle).resolves.toBe('done');
	});

	it('reports chunk 0 progress before completion of a one-chunk upload', async () => {
		const handle = __upload('uploads/one')(new Uint8Array([1, 2, 3]).buffer);
		const events = [];
		handle.on('progress', (p) => events.push(['progress', p.sent]));
		handle.on('complete', () => events.push(['complete']));
		await flushUpload();
		expect(chunkFrames()).toHaveLength(1);
		expect(chunkFrames()[0].isLast).toBe(true);
		simulateUploadResponse(handle.streamId, { ok: true, data: 1 });
		await handle;
		expect(events).toEqual([['progress', 3], ['complete']]);
	});

	it.each([0, -1, 1.5, '9', null])('abandons the upload on a malformed grant (%s)', async (creditEnd) => {
		const handle = __upload('uploads/bad-grant')(new Uint8Array(100_000).buffer);
		await flushUpload();
		simulateUploadResponse(handle.streamId, { flow: 1, creditEnd });
		await expect(handle).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		const last = sendQueuedFn.mock.calls.at(-1)[0];
		expect(parseUploadCancel(last)).toEqual({ frameType: 0x02, ctrlType: 0x10, streamId: handle.streamId });
		expect(chunkFrames()).toHaveLength(1);
	});

	it('treats only the exact legacy rejection as a server without credits', async () => {
		const handle = __upload('uploads/strict')(new Uint8Array(100_000).buffer);
		await flushUpload();
		simulateUploadResponse(handle.streamId, { ok: false, code: 'INVALID_REQUEST', error: 'invalid upload header' });
		await expect(handle).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'invalid upload header' });
		expect(chunkFrames()).toHaveLength(1);
	});

	it('a terminal failure releases a sender waiting for credit', async () => {
		const handle = __upload('uploads/denied')(new Uint8Array(100_000).buffer);
		await flushUpload();
		simulateUploadResponse(handle.streamId, { ok: false, code: 'FORBIDDEN', error: 'no' });
		await expect(handle).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await flushUpload();
		expect(chunkFrames()).toHaveLength(1);
	});
});

describe('__upload() frameSize hard cap + chunkSize alias', () => {
	/** @type {ReturnType<typeof vi.spyOn>} */
	let warnSpy;
	beforeEach(() => {
		warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
	});
	afterEach(() => {
		warnSpy.mockRestore();
	});

	it('clamps frameSize down to the discovered adapter cap with a one-time warn', async () => {
		const avatar = __upload('uploads/clamp');
		// First upload primes discovery to a 1KB cap (small for test brevity).
		const h1 = avatar(new Uint8Array(100).buffer);
		await flushUpload();
		simulateUploadResponse(h1.streamId, { ok: true, data: 'ok', __cap: 1024 });
		await h1;

		// User sets frameSize 100 KB -- way above the discovered 1KB cap.
		configure({ upload: { frameSize: 100 * 1024 } });
		sendQueuedFn.mockClear();

		// One-time warn fires.
		const h2 = avatar(new Uint8Array(2000).buffer);
		await flushUpload();
		const clampWarns = warnSpy.mock.calls
			.map((c) => c[0])
			.filter((m) => typeof m === 'string' && m.includes('exceeds the adapter'));
		expect(clampWarns.length).toBe(1);
		expect(clampWarns[0]).toContain('clamping to the adapter cap');
		expect(clampWarns[0]).toContain('1024');

		// Hard invariant: every wire frame fits inside the discovered cap.
		for (const call of sendQueuedFn.mock.calls) {
			expect(call[0].byteLength).toBeLessThanOrEqual(1024);
		}

		simulateUploadResponse(h2.streamId, { ok: true, data: 'ok' });
		await h2;
	});

	it('does NOT warn a second time when the same clamp condition recurs', async () => {
		const avatar = __upload('uploads/clamp-once');
		const h1 = avatar(new Uint8Array(100).buffer);
		await flushUpload();
		simulateUploadResponse(h1.streamId, { ok: true, data: 'ok', __cap: 1024 });
		await h1;

		configure({ upload: { frameSize: 100 * 1024 } });
		sendQueuedFn.mockClear();

		// Two more uploads, both with frameSize over cap.
		const h2 = avatar(new Uint8Array(500).buffer);
		await flushUpload();
		simulateUploadResponse(h2.streamId, { ok: true, data: 'ok' });
		await h2;
		const h3 = avatar(new Uint8Array(500).buffer);
		await flushUpload();
		simulateUploadResponse(h3.streamId, { ok: true, data: 'ok' });
		await h3;

		const clampWarns = warnSpy.mock.calls
			.map((c) => c[0])
			.filter((m) => typeof m === 'string' && m.includes('exceeds the adapter'));
		expect(clampWarns.length).toBe(1);
	});

	it('treats the deprecated `chunkSize` field as an alias for frameSize and warns once', async () => {
		const avatar = __upload('uploads/alias');
		// Set via the deprecated alias.
		configure({ upload: { chunkSize: frameSizeForPayload('uploads/alias', [], 4) } });

		const h = avatar(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer);
		await flushUpload();

		const deprecationWarns = warnSpy.mock.calls
			.map((c) => c[0])
			.filter((m) => typeof m === 'string' && m.includes('is deprecated'));
		expect(deprecationWarns.length).toBe(1);
		expect(deprecationWarns[0]).toContain('chunkSize');
		expect(deprecationWarns[0]).toContain('frameSize');

		// Behavior: same as if user had set frameSize directly.
		expect(sendQueuedFn).toHaveBeenCalledTimes(2);

		simulateUploadResponse(h.streamId, { ok: true, data: 'ok' });
		await h;
	});

	it('frameSize takes precedence when both frameSize and chunkSize are set; no deprecation warn', async () => {
		const avatar = __upload('uploads/precedence');
		configure({
			upload: {
				frameSize: frameSizeForPayload('uploads/precedence', [], 4),
				chunkSize: 999999 // would overflow if used, but frameSize wins
			}
		});

		const h = avatar(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer);
		await flushUpload();

		// frameSize wins -> 4-byte payload chunks -> 2 chunks.
		expect(sendQueuedFn).toHaveBeenCalledTimes(2);

		// No deprecation warn because the user set frameSize too.
		const deprecationWarns = warnSpy.mock.calls
			.map((c) => c[0])
			.filter((m) => typeof m === 'string' && m.includes('is deprecated'));
		expect(deprecationWarns.length).toBe(0);

		simulateUploadResponse(h.streamId, { ok: true, data: 'ok' });
		await h;
	});

	it('per-chunk envelope overhead is computed correctly: chunk 0 has 12+argsLen, chunks 1+ have 10', async () => {
		// Cap at 64 bytes for clarity. argsLen for 'uploads/overhead' (no
		// extra args) is `{"rpc":"uploads/overhead"}`.length = 26 bytes.
		// Frame budget per chunk is 64 bytes.
		// Chunk-0 payload-per-chunk = 64 - 12 - 26 = 26 bytes.
		// All chunks use that payload size (one chunk size for the whole upload).
		// Chunk 0 frame = 26 + 12 + 26 = 64 bytes (exactly at cap).
		// Chunks 1+ frame = 26 + 10 = 36 bytes (under cap, room to spare).
		configure({ upload: { frameSize: 64 } });
		const avatar = __upload('uploads/overhead');
		const handle = avatar(new Uint8Array(60).buffer); // forces 3 chunks (26, 26, 8)
		await flushUpload();

		const wireFrames = sendQueuedFn.mock.calls.map((c) => c[0].byteLength);
		// Hard invariant: no wire frame exceeds the configured frameSize.
		for (const len of wireFrames) {
			expect(len).toBeLessThanOrEqual(64);
		}
		// Chunk 0 fills the frame budget (or near to it).
		expect(wireFrames[0]).toBe(64);
		// Chunks 1+ are smaller (no args overhead, just 10-byte header).
		expect(wireFrames[1]).toBe(36);

		simulateUploadResponse(handle.streamId, { ok: true, data: 'ok' });
		await handle;
	});

	it('a longer args payload reduces the per-chunk payload size correspondingly', async () => {
		// Chunk-0 envelope = 12 + argsLen. Same upload with vs. without big
		// args should produce different chunk counts on the same frameSize.
		const FRAME_SIZE = 100;
		const SOURCE_BYTES = 200;

		configure({ upload: { frameSize: FRAME_SIZE } });
		const noArgs = __upload('uploads/short');
		const h1 = noArgs(new Uint8Array(SOURCE_BYTES).buffer);
		await flushUpload();
		const noArgsChunks = sendQueuedFn.mock.calls.length;
		simulateUploadResponse(h1.streamId, { ok: true, data: 'ok' });
		await h1;

		// All wire frames stay under the cap regardless of args size.
		for (const c of sendQueuedFn.mock.calls) {
			expect(c[0].byteLength).toBeLessThanOrEqual(FRAME_SIZE);
		}

		sendQueuedFn.mockClear();

		const longArgsString = 'x'.repeat(40); // adds ~50 bytes to argsLen
		const withArgs = __upload('uploads/short');
		const h2 = withArgs(new Uint8Array(SOURCE_BYTES).buffer, longArgsString);
		await flushUpload();
		const withArgsChunks = sendQueuedFn.mock.calls.length;
		simulateUploadResponse(h2.streamId, { ok: true, data: 'ok' });
		await h2;

		// Bigger args -> smaller payload-per-chunk -> more chunks.
		expect(withArgsChunks).toBeGreaterThan(noArgsChunks);
		// Hard invariant still holds.
		for (const c of sendQueuedFn.mock.calls) {
			expect(c[0].byteLength).toBeLessThanOrEqual(FRAME_SIZE);
		}
	});

	it('cold start (no discovery, no config) uses the 12KB default and frames fit under it', async () => {
		const avatar = __upload('uploads/cold');
		const handle = avatar(new Uint8Array(50_000).buffer);
		await flushUpload();

		// All wire frames fit inside 12KB.
		for (const c of sendQueuedFn.mock.calls) {
			expect(c[0].byteLength).toBeLessThanOrEqual(12 * 1024);
		}
		simulateUploadResponse(handle.streamId, { ok: true, data: 'ok' });
		await handle;
	});

	it('post-discovery uses the FULL discovered cap as frameSize (no 0.9 safety factor)', async () => {
		const avatar = __upload('uploads/full-cap');
		const h1 = avatar(new Uint8Array(100).buffer);
		await flushUpload();
		simulateUploadResponse(h1.streamId, { ok: true, data: 'ok', __cap: 4096 });
		await h1;

		sendQueuedFn.mockClear();
		// Source size chosen to exercise 1 chunk that fills the budget.
		// Chunk-0 payload = 4096 - 12 - argsLen ~= 4060. So a 4000-byte
		// source fits in 1 chunk; the wire frame is at or just under 4096.
		const handle = avatar(new Uint8Array(4000).buffer);
		await flushUpload();
		expect(sendQueuedFn.mock.calls.length).toBe(1);
		expect(sendQueuedFn.mock.calls[0][0].byteLength).toBeLessThanOrEqual(4096);
		// And the frame is RIGHT around the cap, not 90% of it.
		expect(sendQueuedFn.mock.calls[0][0].byteLength).toBeGreaterThan(4000);

		simulateUploadResponse(handle.streamId, { ok: true, data: 'ok' });
		await handle;
	});
});

// - configure() ---------------------------------------------------

describe('configure()', () => {
	it('is a callable function', () => {
		expect(typeof configure).toBe('function');
	});

	it('onConnect fires on status open', () => {
		let connected = false;
		configure({ onConnect() { connected = true; } });

		// First status event is skipped (initial)
		// Second one should fire
		simulateStatus('open');

		expect(connected).toBe(true);
	});

	it('onDisconnect fires on status closed', () => {
		let disconnected = false;
		configure({ onDisconnect() { disconnected = true; } });

		simulateStatus('disconnected');

		expect(disconnected).toBe(true);
	});

	it('recovers from hidden disconnect -> suspended without latching offline or double-firing onConnect', async () => {
		let connects = 0;
		let disconnects = 0;
		configure({
			offline: { queue: true },
			onConnect() { connects++; },
			onDisconnect() { disconnects++; }
		});

		// Healthy tab hide/show: open -> suspended -> open must not fire onConnect or onDisconnect.
		simulateStatus('suspended');
		simulateStatus('open');
		expect(connects).toBe(0);
		expect(disconnects).toBe(0);

		// Hidden disconnect -> queue an offline mutation -> reconnect into suspended -> visible open:
		// fires onDisconnect once, recovers on suspended (clearing offline & draining queue), and does not double-fire on open.
		simulateStatus('disconnected');
		expect(disconnects).toBe(1);
		sendQueuedFn.mockClear();
		const pending = __rpc('hidden/save')('v1');
		expect(sendQueuedFn).not.toHaveBeenCalled();

		simulateStatus('suspended');
		expect(connects).toBe(1);
		await flush();
		expect(sendQueuedFn).toHaveBeenCalledTimes(1);
		simulateRpcResponse(sendQueuedFn.mock.calls[0][0].id, { ok: true, data: 'saved' });
		expect(await pending).toBe('saved');

		simulateStatus('open');
		expect(connects).toBe(1);
	});

	it('flushes first reconnect resubscribe in a microtask so multiple streams batch together at t+0ms', async () => {
		const a = __stream('batchrec/a', { merge: 'set' });
		const b = __stream('batchrec/b', { merge: 'set' });
		const u1 = a.subscribe(() => {});
		const u2 = b.subscribe(() => {});
		try {
			await flush();
			// Answer initial subscriptions (either batched or individual).
			for (const [frame] of sendQueuedFn.mock.calls) {
				if (Array.isArray(frame.batch)) {
					for (const item of frame.batch) {
						simulateRpcResponse(item.id, { ok: true, data: 1, topic: item.rpc, merge: 'set' });
					}
				} else if (frame.id) {
					simulateRpcResponse(frame.id, { ok: true, data: 1, topic: frame.rpc, merge: 'set' });
				}
			}
			sendQueuedFn.mockClear();

			// First reconnect opens: both streams flush in the next microtask without waiting 20-100ms,
			// coalescing into a single batched frame.
			simulateStatus('disconnected');
			simulateStatus('open');
			await flush();
			await flush();
			expect(sendQueuedFn.mock.calls).toHaveLength(1);
			const batchFrame = sendQueuedFn.mock.calls[0][0];
			expect(Array.isArray(batchFrame.batch)).toBe(true);
			expect(batchFrame.batch.map(item => item.rpc).sort()).toEqual(['batchrec/a', 'batchrec/b']);

			// Same-tick unsubscribe right after 'open' must suppress the queued microtask reconnect.
			for (const item of batchFrame.batch) {
				simulateRpcResponse(item.id, { ok: true, data: 2, topic: item.rpc, merge: 'set' });
			}
			sendQueuedFn.mockClear();
			simulateStatus('disconnected');
			simulateStatus('open');
			u1();
			u2();
			await flush();
			await flush();
			expect(sendQueuedFn).not.toHaveBeenCalled();
		} finally {
			u1();
			u2();
		}
	});

	it('passes url to connect() for cross-origin usage', () => {
		connectFn.mockClear();
		configure({ url: 'wss://api.example.com/ws' });

		expect(connectFn).toHaveBeenCalledWith({ url: 'wss://api.example.com/ws' });
	});

	it('does not call connect() with url when url is not set', () => {
		connectFn.mockClear();
		configure({ onConnect() {} });

		const urlCalls = connectFn.mock.calls.filter(c => c[0]?.url);
		expect(urlCalls).toHaveLength(0);
	});

	it('forwards auth: true to the adapter connect()', () => {
		connectFn.mockClear();
		configure({ auth: true });

		expect(connectFn).toHaveBeenCalledWith({ auth: true });
	});

	it('forwards a custom auth path string to the adapter connect()', () => {
		connectFn.mockClear();
		configure({ auth: '/custom/preflight' });

		expect(connectFn).toHaveBeenCalledWith({ auth: '/custom/preflight' });
	});

	it('forwards both url and auth together', () => {
		connectFn.mockClear();
		configure({ url: 'wss://api.example.com/ws', auth: true });

		expect(connectFn).toHaveBeenCalledWith({ url: 'wss://api.example.com/ws', auth: true });
	});

	it('omits the url key when only auth is configured', () => {
		connectFn.mockClear();
		configure({ auth: true });

		const withOptions = connectFn.mock.calls.filter((c) => c[0] && Object.keys(c[0]).length > 0);
		expect(withOptions).toHaveLength(1);
		expect(Object.prototype.hasOwnProperty.call(withOptions[0][0], 'url')).toBe(false);
	});

	it('does not forward auth when not provided', () => {
		connectFn.mockClear();
		configure({ url: 'wss://api.example.com/ws' });

		const arg = connectFn.mock.calls[0][0];
		expect(Object.prototype.hasOwnProperty.call(arg, 'auth')).toBe(false);
	});

	it('passes no connection options when neither url nor auth is set', () => {
		connectFn.mockClear();
		configure({ onConnect() {} });

		expect(connectFn.mock.calls.every((c) => c[0] === undefined || Object.keys(c[0]).length === 0)).toBe(true);
	});

	it('forwards auth: false explicitly when the user opts out', () => {
		connectFn.mockClear();
		configure({ auth: false });

		expect(connectFn).toHaveBeenCalledWith({ auth: false });
	});
});

// - Cloudflare Tunnel symptom detector ---------------------------------------

describe('CF Tunnel symptom detector', () => {
	it('warns after two consecutive fast open->close cycles', async () => {
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

		// Trigger ensureDisconnectListener via an RPC call. The status mock
		// fires 'open' synchronously on subscribe, so lastOpenAt is seeded.
		__rpc('cf/ping')().catch(() => {});

		simulateStatus('disconnected'); // first fast close
		simulateStatus('open');
		simulateStatus('disconnected'); // second fast close -> warn

		expect(warnSpy).toHaveBeenCalledTimes(1);
		const msg = warnSpy.mock.calls[0][0];
		expect(msg).toContain('Cloudflare-Tunnel');
		expect(msg).toContain('configure({ auth: true })');
		expect(msg).toContain('https://svti.me/cf-cookies');

		warnSpy.mockRestore();
	});

	it.each([1001, 1012])('does not count fast closes with code %i from a restarting server', (code) => {
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			__rpc('cf/ping')().catch(() => {});
			// A preceding abnormal close must not carry across the restart.
			simulateFailure({ kind: 'ws-close', class: 'RETRY', code: 1006 });
			simulateStatus('disconnected');
			simulateStatus('open');
			// A dev server reload or restart closes sockets right after they open.
			for (let i = 0; i < 3; i++) {
				simulateFailure({ kind: 'ws-close', class: 'RETRY', code });
				simulateStatus('disconnected');
				simulateFailure(null);
				simulateStatus('open');
			}

			expect(warnSpy).not.toHaveBeenCalled();
			// Closes without a restart code still count afterwards.
			simulateFailure({ kind: 'ws-close', class: 'RETRY', code: 1006 });
			simulateStatus('disconnected');
			expect(warnSpy).not.toHaveBeenCalled();
			simulateStatus('open');
			simulateStatus('disconnected');
			expect(warnSpy).toHaveBeenCalledTimes(1);
		} finally {
			warnSpy.mockRestore();
		}
	});

	it('does not warn after a single fast cycle', () => {
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

		__rpc('cf/ping')().catch(() => {});
		simulateStatus('disconnected');

		expect(warnSpy).not.toHaveBeenCalled();
		warnSpy.mockRestore();
	});

	it('does not warn when configure({ auth: true }) is set', () => {
		configure({ auth: true });
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

		__rpc('cf/ping')().catch(() => {});
		simulateStatus('disconnected');
		simulateStatus('open');
		simulateStatus('disconnected');
		simulateStatus('open');
		simulateStatus('disconnected');

		expect(warnSpy).not.toHaveBeenCalled();
		warnSpy.mockRestore();
	});

	it('only warns once even after many cycles', () => {
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

		__rpc('cf/ping')().catch(() => {});
		for (let i = 0; i < 10; i++) {
			simulateStatus('disconnected');
			simulateStatus('open');
		}

		expect(warnSpy).toHaveBeenCalledTimes(1);
		warnSpy.mockRestore();
	});

	it('resets the counter when an open lasts longer than 1s', () => {
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

		const realNow = Date.now;
		let now = 1_000_000;
		Date.now = () => now;

		try {
			__rpc('cf/ping')().catch(() => {});
			// Initial 'open' captured at now=1_000_000
			simulateStatus('disconnected');                  // count=1
			now += 5_000;                              // 5s gap
			simulateStatus('open');
			now += 2_000;                              // open lasted 2s
			simulateStatus('disconnected');                  // slow close -> reset
			now += 100;
			simulateStatus('open');
			simulateStatus('disconnected');                  // count=1 again, no warn

			expect(warnSpy).not.toHaveBeenCalled();
		} finally {
			Date.now = realNow;
			warnSpy.mockRestore();
		}
	});

	/** Bind a connection whose pause behaves like the adapter's, or does nothing. */
	async function bindPausable(pauses) {
		const pause = vi.fn(() => { if (pauses) simulateStatus('disconnected'); });
		connectFn.mockImplementationOnce(() => ({
			sendQueued: sendMockFrame, send: sendMockFrame, bufferedAmount: 0, ...connShape,
			simulateOffline: pause, resumeOnline: vi.fn()
		}));
		const mod = await import('../src/client.js');
		__rpc('cf/ping')().catch(() => {});
		return { mod, pause };
	}

	it('counts fast closes after a simulateOffline() the connection ignored', async () => {
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const { mod, pause } = await bindPausable(false);
			mod.simulateOffline();
			expect(pause).toHaveBeenCalledTimes(1);
			simulateStatus('disconnected');
			simulateStatus('open');
			simulateStatus('disconnected');
			expect(warnSpy).toHaveBeenCalledTimes(1);
			expect(warnSpy.mock.calls[0][0]).toContain('Cloudflare-Tunnel');
		} finally {
			warnSpy.mockRestore();
		}
	});

	it('ignores the close a pause causes, and counts closes once a connection opens again', async () => {
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const { mod } = await bindPausable(true);
			mod.simulateOffline();
			simulateStatus('open');
			mod.simulateOffline();
			expect(warnSpy).not.toHaveBeenCalled();
			// A replacement connection that opens without resumeOnline().
			simulateStatus('connecting');
			simulateStatus('open');
			simulateStatus('disconnected');
			simulateStatus('open');
			simulateStatus('disconnected');
			expect(warnSpy).toHaveBeenCalledTimes(1);
		} finally {
			warnSpy.mockRestore();
		}
	});
});

// - combine() ----------------------------------------------------------------

describe('combine()', () => {
	function makeStore(initial) {
		let value = initial;
		const subs = new Set();
		return {
			set(v) { value = v; for (const fn of subs) fn(v); },
			subscribe(fn) { subs.add(fn); fn(value); return () => subs.delete(fn); }
		};
	}

	it('combines two stores into one', () => {
		const a = makeStore(1);
		const b = makeStore(2);
		const combined = combine(a, b, (x, y) => x + y);
		let value;
		const unsub = combined.subscribe(v => { value = v; });
		expect(value).toBe(3);
		unsub();
	});

	it('updates when any source changes', () => {
		const a = makeStore(1);
		const b = makeStore(10);
		const combined = combine(a, b, (x, y) => x + y);
		let value;
		const unsub = combined.subscribe(v => { value = v; });
		expect(value).toBe(11);

		a.set(5);
		expect(value).toBe(15);

		b.set(20);
		expect(value).toBe(25);
		unsub();
	});

	it('handles undefined (loading) sources gracefully', () => {
		const a = makeStore(undefined);
		const b = makeStore(42);
		const combined = combine(a, b, (x, y) => ({ a: x, b: y }));
		let value;
		const unsub = combined.subscribe(v => { value = v; });
		expect(value).toEqual({ a: undefined, b: 42 });

		a.set([1, 2, 3]);
		expect(value).toEqual({ a: [1, 2, 3], b: 42 });
		unsub();
	});

	it('unsubscribes from all sources when last subscriber leaves', () => {
		const a = makeStore(1);
		const b = makeStore(2);
		const combined = combine(a, b, (x, y) => x + y);

		const unsub1 = combined.subscribe(() => {});
		const unsub2 = combined.subscribe(() => {});

		// Still subscribed, changes should propagate
		let value;
		unsub1();
		const unsub3 = combined.subscribe(v => { value = v; });
		a.set(10);
		expect(value).toBe(12);

		// Unsubscribe all
		unsub2();
		unsub3();

		// Sources should be cleaned up - set should not throw
		a.set(100);
	});

	it('combines three or more stores', () => {
		const a = makeStore('hello');
		const b = makeStore(' ');
		const c = makeStore('world');
		const combined = combine(a, b, c, (x, y, z) => x + y + z);
		let value;
		const unsub = combined.subscribe(v => { value = v; });
		expect(value).toBe('hello world');
		unsub();
	});

	it('throws if fewer than 2 source stores', () => {
		const a = makeStore(1);
		expect(() => combine(a, (x) => x)).toThrow('at least 2 source stores');
	});

	it('throws if no combining function', () => {
		const a = makeStore(1);
		const b = makeStore(2);
		expect(() => combine(a, b)).toThrow('combining function');
	});

	it('resubscribing after full unsubscribe works', () => {
		const a = makeStore(1);
		const b = makeStore(2);
		const combined = combine(a, b, (x, y) => x * y);

		let value;
		const unsub = combined.subscribe(v => { value = v; });
		expect(value).toBe(2);
		unsub();

		// Re-subscribe should work with fresh state
		a.set(3);
		b.set(4);
		const unsub2 = combined.subscribe(v => { value = v; });
		expect(value).toBe(12);
		unsub2();
	});
});

// - Undo/Redo ----------------------------------------------------

describe('stream undo/redo', () => {
	it('canUndo is false before enableHistory', () => {
		const store = __stream('undo/test', { merge: 'crud', key: 'id' });
		expect(store.canUndo).toBe(false);
		expect(store.canRedo).toBe(false);
	});

	it('undo restores previous value after optimistic update', async () => {
		const store = __stream('undo/test2', { merge: 'crud', key: 'id' });
		let value;
		const unsub = store.subscribe(v => { value = v; });

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true, data: [{ id: 1, text: 'a' }], topic: 'undo2', merge: 'crud', key: 'id'
		});

		store.enableHistory();
		expect(value).toEqual([{ id: 1, text: 'a' }]);

		store.optimistic('created', { id: 2, text: 'b' });
		expect(value).toEqual([{ id: 1, text: 'a' }, { id: 2, text: 'b' }]);
		expect(store.canUndo).toBe(true);

		store.undo();
		expect(value).toEqual([{ id: 1, text: 'a' }]);
		expect(store.canUndo).toBe(false);
		expect(store.canRedo).toBe(true);

		unsub();
	});

	it('redo re-applies after undo', async () => {
		const store = __stream('undo/test3', { merge: 'crud', key: 'id' });
		let value;
		const unsub = store.subscribe(v => { value = v; });

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true, data: [{ id: 1 }], topic: 'undo3', merge: 'crud', key: 'id'
		});

		store.enableHistory();
		store.optimistic('created', { id: 2 });
		expect(value).toEqual([{ id: 1 }, { id: 2 }]);

		store.undo();
		expect(value).toEqual([{ id: 1 }]);

		store.redo();
		expect(value).toEqual([{ id: 1 }, { id: 2 }]);
		expect(store.canRedo).toBe(false);

		unsub();
	});

	it('new change after undo discards redo stack', async () => {
		const store = __stream('undo/test4', { merge: 'crud', key: 'id' });
		let value;
		const unsub = store.subscribe(v => { value = v; });

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true, data: [], topic: 'undo4', merge: 'crud', key: 'id'
		});

		store.enableHistory();
		store.optimistic('created', { id: 1 });
		store.optimistic('created', { id: 2 });
		store.undo();
		expect(value).toEqual([{ id: 1 }]);

		// New change should discard the redo entry
		store.optimistic('created', { id: 3 });
		expect(store.canRedo).toBe(false);
		expect(value).toEqual([{ id: 1 }, { id: 3 }]);

		unsub();
	});

	it('history cap is enforced', async () => {
		const store = __stream('undo/test5', { merge: 'set' });
		let value;
		const unsub = store.subscribe(v => { value = v; });

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true, data: 0, topic: 'undo5', merge: 'set'
		});

		store.enableHistory(3);

		// Push 5 changes, but cap is 3
		simulateTopicMessage('undo5', { event: 'set', data: 1 });
		simulateTopicMessage('undo5', { event: 'set', data: 2 });
		simulateTopicMessage('undo5', { event: 'set', data: 3 });
		simulateTopicMessage('undo5', { event: 'set', data: 4 });
		simulateTopicMessage('undo5', { event: 'set', data: 5 });

		expect(value).toBe(5);

		// Can undo at most cap-1 times (cap entries = cap-1 undos)
		store.undo(); expect(value).toBe(4);
		store.undo(); expect(value).toBe(3);
		expect(store.canUndo).toBe(false); // at the beginning of capped history

		unsub();
	});

	it('history is cleared once the resume-grace window expires after unsubscribe', async () => {
		vi.useFakeTimers();
		try {
			const store = __stream('undo/test6', { merge: 'set' });
			let value;
			const unsub = store.subscribe(v => { value = v; });

			await flush();
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, {
				ok: true, data: 'init', topic: 'undo6', merge: 'set'
			});

			store.enableHistory();
			simulateTopicMessage('undo6', { event: 'set', data: 'changed' });
			expect(store.canUndo).toBe(true);

			unsub();
			await flush();
			// History persists during grace (state retained for resume)
			expect(store.canUndo).toBe(true);

			await vi.advanceTimersByTimeAsync(60_001);
			expect(store.canUndo).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});
});

// - pauseHistory / resumeHistory ----------------------------------

describe('stream pauseHistory / resumeHistory', () => {
	it('pauseHistory suppresses undo snapshots while events still apply', async () => {
		const store = __stream('pause/test1', { merge: 'crud', key: 'id' });
		let value;
		const unsub = store.subscribe(v => { value = v; });

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true, data: [{ id: 1, text: 'a' }], topic: 'pause1', merge: 'crud', key: 'id'
		});

		store.enableHistory();
		store.pauseHistory();

		// Events still apply to the store value
		simulateTopicMessage('pause1', { event: 'created', data: { id: 2, text: 'b' } });
		expect(value).toEqual([{ id: 1, text: 'a' }, { id: 2, text: 'b' }]);

		// But undo should not be available (no snapshots recorded)
		expect(store.canUndo).toBe(false);

		unsub();
	});

	it('resumeHistory records a snapshot so undo goes back to resume-time state', async () => {
		const store = __stream('pause/test2', { merge: 'set' });
		let value;
		const unsub = store.subscribe(v => { value = v; });

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true, data: 0, topic: 'pause2', merge: 'set'
		});

		store.enableHistory();

		// Record one change before pausing
		simulateTopicMessage('pause2', { event: 'set', data: 1 });
		expect(store.canUndo).toBe(true);

		store.pauseHistory();

		// Several changes while paused - no snapshots
		simulateTopicMessage('pause2', { event: 'set', data: 2 });
		simulateTopicMessage('pause2', { event: 'set', data: 3 });
		expect(value).toBe(3);

		store.resumeHistory();

		// One more change after resume
		simulateTopicMessage('pause2', { event: 'set', data: 4 });
		expect(value).toBe(4);

		// Undo should go back to the resume-time snapshot (3), not 2 or 1
		store.undo();
		expect(value).toBe(3);

		unsub();
	});

	it('resumeHistory is a no-op when not paused', async () => {
		const store = __stream('pause/test3', { merge: 'set' });
		let value;
		const unsub = store.subscribe(v => { value = v; });

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true, data: 'init', topic: 'pause3', merge: 'set'
		});

		store.enableHistory();
		simulateTopicMessage('pause3', { event: 'set', data: 'changed' });

		// Resume without pause should not create an extra snapshot
		store.resumeHistory();

		store.undo();
		expect(value).toBe('init');
		// No further undo available
		expect(store.canUndo).toBe(false);

		unsub();
	});

	it('optimistic updates during pause do not create undo entries', async () => {
		const store = __stream('pause/test4', { merge: 'crud', key: 'id' });
		let value;
		const unsub = store.subscribe(v => { value = v; });

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true, data: [{ id: 1 }], topic: 'pause4', merge: 'crud', key: 'id'
		});

		store.enableHistory();
		store.pauseHistory();

		store.optimistic('created', { id: 2 });
		expect(value).toEqual([{ id: 1 }, { id: 2 }]);
		expect(store.canUndo).toBe(false);

		store.resumeHistory();

		// After resume, new changes should record history again
		store.optimistic('created', { id: 3 });
		expect(store.canUndo).toBe(true);

		store.undo();
		expect(value).toEqual([{ id: 1 }, { id: 2 }]);

		unsub();
	});
});

// - onSignal() ----------------------------------------------------

describe('onSignal()', () => {
	it('fires callback when a signal is received', () => {
		const calls = [];
		const unsub = onSignal((event, data) => {
			calls.push({ event, data });
		});

		simulateTopicMessage('__signal', { event: 'call:offer', data: { from: 'alice' } });

		expect(calls.length).toBe(1);
		expect(calls[0].event).toBe('call:offer');
		expect(calls[0].data).toEqual({ from: 'alice' });

		unsub();
	});

	it('receives multiple signals sequentially', () => {
		const calls = [];
		const unsub = onSignal((event, data) => calls.push(event));

		simulateTopicMessage('__signal', { event: 'ping', data: {} });
		simulateTopicMessage('__signal', { event: 'pong', data: {} });

		expect(calls).toEqual(['ping', 'pong']);

		unsub();
	});

	it('unsubscribe removes the handler', () => {
		const calls = [];
		const unsub = onSignal((event, data) => calls.push(event));
		unsub();

		simulateTopicMessage('__signal', { event: 'after-unsub', data: {} });
		expect(calls.length).toBe(0);
	});

	it('listens on the channel of user 0', () => {
		const calls = [];
		const unsub = onSignal(0, (event, data) => calls.push([event, data]));
		simulateTopicMessage('__signal', { event: 'generic', data: 1 });
		simulateTopicMessage('__signal:0', { event: 'ping', data: 2 });
		expect(calls).toEqual([['ping', 2]]);
		unsub();
	});

	it('subscribes to user-specific signal topic when userId is provided', () => {
		const calls = [];
		const unsub = onSignal('user42', (event, data) => {
			calls.push({ event, data });
		});

		// Should NOT respond to generic signal
		simulateTopicMessage('__signal', { event: 'generic', data: {} });
		expect(calls.length).toBe(0);

		// Should respond to user-specific signal
		simulateTopicMessage('__signal:user42', { event: 'call:offer', data: { from: 'bob' } });
		expect(calls.length).toBe(1);
		expect(calls[0].event).toBe('call:offer');
		expect(calls[0].data).toEqual({ from: 'bob' });

		unsub();
	});

	it('legacy overload (callback only) still works', () => {
		const calls = [];
		const unsub = onSignal((event, data) => calls.push(event));

		simulateTopicMessage('__signal', { event: 'test', data: {} });
		expect(calls).toEqual(['test']);

		unsub();
	});

	it('ignores a retained prior signal when a new listener attaches to the same topic', () => {
		retainedTopicValues = new Map();
		const firstCalls = [];
		const secondCalls = [];
		const offFirst = onSignal('user42', (event, data) => firstCalls.push({ event, data }));

		simulateTopicMessage('__signal:user42', { event: 'call:offer', data: { from: 'alice' } });
		expect(firstCalls).toEqual([{ event: 'call:offer', data: { from: 'alice' } }]);

		const offSecond = onSignal('user42', (event, data) => secondCalls.push({ event, data }));
		expect(secondCalls).toEqual([]);

		simulateTopicMessage('__signal:user42', { event: 'call:answer', data: { from: 'bob' } });
		expect(firstCalls).toHaveLength(2);
		expect(secondCalls).toEqual([{ event: 'call:answer', data: { from: 'bob' } }]);

		offSecond();
		offFirst();
	});
});

// - .when() (gate) -------------------------------------------------

describe('.when(condition)', () => {
	it('.when(false) keeps store as undefined and makes no RPC call', () => {
		const store = __stream('gate/dormant', { merge: 'set' });
		const gated = store.when(false);
		const values = [];
		const unsub = gated.subscribe((v) => values.push(v));

		// No RPC should have been sent
		expect(sendQueuedFn).not.toHaveBeenCalled();
		expect(values).toEqual([undefined]);

		unsub();
	});

	it('.when(true) activates the stream normally', async () => {
		const store = __stream('gate/active', { merge: 'set' });
		const gated = store.when(true);
		const values = [];
		const unsub = gated.subscribe((v) => values.push(v));

		// Should have sent the stream RPC
		await flush();
		expect(sendQueuedFn).toHaveBeenCalled();
		const sent = sendQueuedFn.mock.calls[0][0];
		expect(sent.rpc).toBe('gate/active');
		expect(sent.stream).toBe(true);

		// Simulate response
		simulateRpcResponse(sent.id, {
			ok: true, data: 'hello', topic: 'gate-t', merge: 'set'
		});

		expect(values[values.length - 1]).toBe('hello');

		unsub();
	});

	it('.when() with a store-like object reacts to changes', async () => {
		let storeValue = false;
		const subscribers = new Set();
		const conditionStore = {
			subscribe(fn) {
				subscribers.add(fn);
				fn(storeValue);
				return () => subscribers.delete(fn);
			}
		};

		const store = __stream('gate/store', { merge: 'set' });
		const gated = store.when(conditionStore);
		const values = [];
		const unsub = gated.subscribe((v) => values.push(v));

		// Condition is false, stream should not activate
		expect(sendQueuedFn).not.toHaveBeenCalled();
		expect(values).toEqual([undefined]);

		// Set condition to true
		storeValue = true;
		for (const fn of subscribers) fn(true);

		// Now the stream should activate
		await flush();
		expect(sendQueuedFn).toHaveBeenCalled();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true, data: 'activated', topic: 'gate-store-t', merge: 'set'
		});

		expect(values[values.length - 1]).toBe('activated');

		// Set condition back to false
		storeValue = false;
		for (const fn of subscribers) fn(false);

		// Should deactivate (value becomes undefined)
		expect(values[values.length - 1]).toBeUndefined();

		unsub();
	});

	it('.when() with a function evaluates on subscribe', async () => {
		const store = __stream('gate/fn', { merge: 'set' });
		const gated = store.when(() => true);
		const values = [];
		const unsub = gated.subscribe((v) => values.push(v));

		// Function returned true, should activate
		await flush();
		expect(sendQueuedFn).toHaveBeenCalled();

		unsub();
	});

	it('unsubscribing from gated store cleans up underlying stream once resume-grace expires', async () => {
		vi.useFakeTimers();
		try {
			const store = __stream('gate/cleanup', { merge: 'set' });
			const gated = store.when(true);
			const values = [];
			const unsub = gated.subscribe((v) => values.push(v));

			await flush();
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, {
				ok: true, data: 'data', topic: 'gate-cleanup-t', merge: 'set'
			});

			expect(values[values.length - 1]).toBe('data');
			unsub();
			await flush();
			await vi.advanceTimersByTimeAsync(60_001);

			// Resubscribe after grace expiry - cold start: undefined first, new RPC sent
			const values2 = [];
			const unsub2 = gated.subscribe((v) => values2.push(v));
			expect(values2[0]).toBeUndefined();
			unsub2();
		} finally {
			vi.useRealTimers();
		}
	});
});

// - stream resume-grace window (pause/resume gap-fill) ---------------------
//
// Default behavior: when the last subscriber unsubs, the stream releases
// its WS subscription immediately but keeps the in-memory data model
// (currentValue, _lastSeq, _lastVersion, _cursor, _schemaVersion) for
// resumeGraceMs (default 60000). A new subscribe within the window resumes
// from the retained cursor so the server can fill the gap from its replay
// buffer. After the grace timer fires, the next subscribe is a cold start.
// `configure({ resumeGraceMs: 0 })` disables the grace window entirely.

describe('stream resume-grace window', () => {
	it('sends retained seq on resume within grace window', async () => {
		const store = __stream('resume/seq', { merge: 'crud', key: 'id', replay: true });
		const unsub = store.subscribe(() => {});

		await flush();
		const first = sendQueuedFn.mock.calls[0][0];
		expect(first.seq).toBeUndefined();
		simulateRpcResponse(first.id, {
			ok: true, data: [{ id: 1 }], topic: 'resume-seq', merge: 'crud', key: 'id', seq: 42
		});

		unsub();
		await flush();

		sendQueuedFn.mockClear();
		const unsub2 = store.subscribe(() => {});
		await flush();
		const second = sendQueuedFn.mock.calls[0][0];
		expect(second.seq).toBe(42);
		unsub2();
	});

	it('keeps the cursor on an incremental answer numbered lower and follows a loader answer', async () => {
		const store = __stream('resume/guard', { merge: 'crud', key: 'id' });
		const resumeOnce = async () => {
			sendQueuedFn.mockClear();
			const unsub = store.subscribe(() => {});
			await flush();
			return { request: sendQueuedFn.mock.calls[0][0], unsub };
		};
		let { request, unsub } = await resumeOnce();
		simulateRpcResponse(request.id, { ok: true, data: [{ id: 1 }], topic: 'resume-guard', merge: 'crud', key: 'id', seq: 42 });
		unsub(); await flush();
		({ request, unsub } = await resumeOnce());
		expect(request.seq).toBe(42);
		// A delta.fromSeq answer numbered below the cursor leaves it where it was.
		simulateRpcResponse(request.id, { ok: true, data: [{ seq: 3, event: 'created', data: { id: 2 } }], topic: 'resume-guard', merge: 'crud', key: 'id', seq: 3, replay: true, fromSeq: true });
		unsub(); await flush();
		({ request, unsub } = await resumeOnce());
		expect(request.seq).toBe(42);
		// A loader answer to a resume sets the new baseline, even a lower one.
		simulateRpcResponse(request.id, { ok: true, data: [{ id: 1 }], topic: 'resume-guard', merge: 'crud', key: 'id', seq: 5, replay: false });
		unsub(); await flush();
		({ request, unsub } = await resumeOnce());
		expect(request.seq).toBe(5);
		unsub();
	});

	it.each([false, true])('replaces prior-schema resume cursors (supplied: %s)', async (supplied) => {
		const store = __stream('resume/migration', { merge: 'crud', key: 'id' });
		const resume = async () => {
			sendQueuedFn.mockClear();
			const off = store.subscribe(() => {});
			await flush();
			return { request: sendQueuedFn.mock.calls[0][0], off };
		};
		const snapshot = { ok: true, topic: 'resume-migration', data: [{ id: 1 }] };
		const first = await resume();
		simulateRpcResponse(first.request.id, { ...snapshot, seq: 42, version: 7, schemaVersion: 0 });
		first.off(); await flush();
		const second = await resume();
		expect(second.request).toMatchObject({ seq: 42, version: 7, schemaVersion: 0 });
		const cursors = supplied ? { seq: 5, epoch: 8, version: 2 } : {};
		simulateRpcResponse(second.request.id, { ...snapshot, ...cursors, replay: false, schemaVersion: 1 });
		second.off(); await flush();
		const third = await resume();
		expect(third.request.schemaVersion).toBe(1);
		expect(third.request.seq).toBe(cursors.seq);
		expect(third.request.epoch).toBe(cursors.epoch);
		expect(third.request.version).toBe(cursors.version);
		third.off();
	});

	it('drops the cursor on a grace resume once the retained cursor exceeds resumeMaxCursorAgeMs', async () => {
		// The grace window stays open (60s) but the cursor-age bound is tiny: a
		// resume landing past the bound must rehydrate, not gap-fill a stale seq.
		// Covers the asymmetric resumeGraceMs > resumeMaxCursorAgeMs config (and,
		// by aging from the earlier stamp, a socket that dropped before unsub).
		configure({ resumeGraceMs: 60000, resumeMaxCursorAgeMs: 1 });

		const store = __stream('grace-stale/seq', { merge: 'crud', key: 'id', replay: true });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const first = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(first.id, {
			ok: true, data: [{ id: 1 }], topic: 'grace-stale', merge: 'crud', key: 'id', seq: 42
		});

		unsub();
		await flush(); // grace window opens; _graceStartAt stamped
		await new Promise((r) => setTimeout(r, 20)); // age past the 1ms bound

		sendQueuedFn.mockClear();
		const unsub2 = store.subscribe((v) => values.push(v));
		await flush();
		const second = sendQueuedFn.mock.calls[0][0];
		// Resume within grace but past the age bound -> full rehydrate, no seq.
		expect(second.seq).toBeUndefined();
		// The retained value still survives the grace resume (no blank flash).
		expect(values[values.length - 1]).toEqual([{ id: 1 }]);
		unsub2();
	});

	it('sends retained version on resume within grace window', async () => {
		const store = __stream('resume/version', { merge: 'set' });
		const unsub = store.subscribe(() => {});

		await flush();
		const first = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(first.id, {
			ok: true, data: { hello: 'world' }, topic: 'resume-version', merge: 'set', version: 'v1'
		});

		unsub();
		await flush();

		sendQueuedFn.mockClear();
		const unsub2 = store.subscribe(() => {});
		await flush();
		const second = sendQueuedFn.mock.calls[0][0];
		expect(second.version).toBe('v1');
		unsub2();
	});

	it('sends retained schemaVersion on resume within grace window', async () => {
		const store = __stream('resume/schema', { merge: 'crud', key: 'id' });
		const unsub = store.subscribe(() => {});

		await flush();
		const first = sendQueuedFn.mock.calls[0][0];
		expect(first.schemaVersion).toBeUndefined();
		simulateRpcResponse(first.id, {
			ok: true, data: [{ id: 1 }], topic: 'resume-schema', merge: 'crud', key: 'id', schemaVersion: 3
		});

		unsub();
		await flush();

		sendQueuedFn.mockClear();
		const unsub2 = store.subscribe(() => {});
		await flush();
		const second = sendQueuedFn.mock.calls[0][0];
		expect(second.schemaVersion).toBe(3);
		unsub2();
	});

	it('preserves currentValue across pause+resume within grace', async () => {
		const store = __stream('resume/preserve', { merge: 'crud', key: 'id', replay: true });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const first = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(first.id, {
			ok: true, data: [{ id: 1, text: 'a' }], topic: 'resume-preserve', merge: 'crud', key: 'id', seq: 5
		});
		expect(values[values.length - 1]).toEqual([{ id: 1, text: 'a' }]);

		unsub();
		await flush();

		// Resume within grace: the first emission should be the preserved
		// state, NOT undefined (no spinner-hang, no cold start).
		sendQueuedFn.mockClear();
		const values2 = [];
		const unsub2 = store.subscribe((v) => values2.push(v));
		await flush();

		expect(values2[0]).toEqual([{ id: 1, text: 'a' }]);
		const second = sendQueuedFn.mock.calls[0][0];
		expect(second.seq).toBe(5);

		// Server gap-fills with one new event; merged into preserved state.
		simulateRpcResponse(second.id, {
			ok: true, data: [{ id: 1, text: 'a' }, { id: 2, text: 'b' }], topic: 'resume-preserve', merge: 'crud', key: 'id', seq: 7
		});
		expect(values2[values2.length - 1]).toEqual([{ id: 1, text: 'a' }, { id: 2, text: 'b' }]);

		unsub2();
	});

	it('reattaches topic listener on resume so live events apply to preserved state', async () => {
		const store = __stream('resume/livefill', { merge: 'crud', key: 'id', replay: true });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const first = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(first.id, {
			ok: true, data: [{ id: 1, text: 'a' }], topic: 'resume-livefill', merge: 'crud', key: 'id', seq: 5
		});

		unsub();
		await flush();

		// Topic listener was released on unsub (subCount -> 0).
		expect(topicCallbacks.has('resume-livefill')).toBe(false);

		// Resume: server replies with same baseline (replay-buffer covered gap).
		const values2 = [];
		const unsub2 = store.subscribe((v) => values2.push(v));
		await flush();
		const second = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(second.id, {
			ok: true, data: [{ id: 1, text: 'a' }], topic: 'resume-livefill', merge: 'crud', key: 'id', seq: 5
		});

		// Topic listener back in place; live events apply.
		expect(topicCallbacks.has('resume-livefill')).toBe(true);
		simulateTopicMessage('resume-livefill', { event: 'created', data: { id: 2, text: 'b' }, seq: 6 });
		expect(values2[values2.length - 1]).toEqual([{ id: 1, text: 'a' }, { id: 2, text: 'b' }]);

		unsub2();
	});

	it('resets session state (seq, currentValue) after grace window expires', async () => {
		vi.useFakeTimers();
		try {
			const store = __stream('resume/expire', { merge: 'crud', key: 'id', replay: true });
			const unsub = store.subscribe(() => {});

			await flush();
			const first = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(first.id, {
				ok: true, data: [{ id: 1 }], topic: 'resume-expire', merge: 'crud', key: 'id', seq: 9
			});

			unsub();
			await flush();
			// Advance past the 60s default grace
			await vi.advanceTimersByTimeAsync(60_001);

			sendQueuedFn.mockClear();
			const values2 = [];
			const unsub2 = store.subscribe((v) => values2.push(v));
			await flush();

			// First emission after grace expiry is undefined (cold start).
			expect(values2[0]).toBeUndefined();
			const second = sendQueuedFn.mock.calls[0][0];
			expect(second.seq).toBeUndefined();
			unsub2();
		} finally {
			vi.useRealTimers();
		}
	});

	it('configure({ resumeGraceMs: 0 }) performs immediate full cleanup', async () => {
		configure({ resumeGraceMs: 0 });

		const store = __stream('resume/disabled', { merge: 'crud', key: 'id', replay: true });
		const unsub = store.subscribe(() => {});

		await flush();
		const first = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(first.id, {
			ok: true, data: [{ id: 1 }], topic: 'resume-disabled', merge: 'crud', key: 'id', seq: 12
		});

		unsub();
		await flush();

		sendQueuedFn.mockClear();
		const values2 = [];
		const unsub2 = store.subscribe((v) => values2.push(v));
		await flush();

		// With grace disabled, resume is a cold start: no seq, undefined first emission.
		expect(values2[0]).toBeUndefined();
		const second = sendQueuedFn.mock.calls[0][0];
		expect(second.seq).toBeUndefined();
		unsub2();
	});

	it('custom resumeGraceMs is honored', async () => {
		vi.useFakeTimers();
		try {
			configure({ resumeGraceMs: 5_000 });

			const store = __stream('resume/custom', { merge: 'crud', key: 'id', replay: true });
			const unsub = store.subscribe(() => {});

			await flush();
			const first = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(first.id, {
				ok: true, data: [{ id: 1 }], topic: 'resume-custom', merge: 'crud', key: 'id', seq: 3
			});

			unsub();
			await flush();

			// 4s in: still within custom grace, seq retained.
			await vi.advanceTimersByTimeAsync(4_000);
			sendQueuedFn.mockClear();
			const unsub2 = store.subscribe(() => {});
			await flush();
			expect(sendQueuedFn.mock.calls[0][0].seq).toBe(3);
			unsub2();
			await flush();

			// Another 6s: grace fired, next subscribe is cold.
			await vi.advanceTimersByTimeAsync(6_000);
			sendQueuedFn.mockClear();
			const unsub3 = store.subscribe(() => {});
			await flush();
			expect(sendQueuedFn.mock.calls[0][0].seq).toBeUndefined();
			unsub3();
		} finally {
			vi.useRealTimers();
		}
	});

	it('synchronous unsub+resub still skips the round-trip (microtask grace short-circuit)', async () => {
		const store = __stream('resume/sync', { merge: 'crud', key: 'id' });
		const unsub = store.subscribe(() => {});

		await flush();
		const first = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(first.id, {
			ok: true, data: [{ id: 1 }], topic: 'resume-sync', merge: 'crud', key: 'id', seq: 1
		});

		// Synchronous unsub+resub within the same microtask: no new envelope,
		// topic subscription stays attached.
		sendQueuedFn.mockClear();
		unsub();
		const unsub2 = store.subscribe(() => {});
		await flush();
		expect(sendQueuedFn).not.toHaveBeenCalled();
		expect(topicCallbacks.has('resume-sync')).toBe(true);
		unsub2();
	});
});

// - dedup key collision (null vs 'null') -------------------------------------

describe('__rpc() dedup key collision', () => {
	it('null and string "null" are separate calls', async () => {
		const call = __rpc('dedup/test');

		const p1 = call(null);
		const p2 = call('null');

		// Should send two separate messages (not deduped)
		expect(sendQueuedFn).toHaveBeenCalledTimes(2);

		const sent1 = sendQueuedFn.mock.calls[0][0];
		const sent2 = sendQueuedFn.mock.calls[1][0];
		expect(sent1.id).not.toBe(sent2.id);

		simulateRpcResponse(sent1.id, { ok: true, data: 'from-null' });
		simulateRpcResponse(sent2.id, { ok: true, data: 'from-string' });

		expect(await p1).toBe('from-null');
		expect(await p2).toBe('from-string');
	});

	it('number 0 and string "0" are separate calls', async () => {
		const call = __rpc('dedup/types');

		const p1 = call(0);
		const p2 = call('0');

		expect(sendQueuedFn).toHaveBeenCalledTimes(2);

		const sent1 = sendQueuedFn.mock.calls[0][0];
		const sent2 = sendQueuedFn.mock.calls[1][0];

		simulateRpcResponse(sent1.id, { ok: true, data: 'number' });
		simulateRpcResponse(sent2.id, { ok: true, data: 'string' });

		expect(await p1).toBe('number');
		expect(await p2).toBe('string');
	});

	it('identical calls within microtask still dedup', async () => {
		const call = __rpc('dedup/same');

		const p1 = call('hello');
		const p2 = call('hello');

		// Should send only one message
		expect(sendQueuedFn).toHaveBeenCalledTimes(1);
		expect(p1).toBe(p2);

		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: true, data: 'result' });
		expect(await p1).toBe('result');
	});
});

// - __rpc() dedup-coalesce dev-warn ------------------------------------------

describe('__rpc() dedup-coalesce dev-warn', () => {
	/** @type {ReturnType<typeof vi.spyOn>} */
	let warnSpy;
	beforeEach(() => {
		warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
	});
	afterEach(() => {
		warnSpy.mockRestore();
	});

	it('warns once on first coalesce, with the path and a pointer to .fresh', async () => {
		const buy = __rpc('shop/buy');
		const p1 = buy('phone');
		const p2 = buy('phone');
		expect(p1).toBe(p2); // dedup happened
		expect(warnSpy).toHaveBeenCalledTimes(1);
		const msg = warnSpy.mock.calls[0][0];
		expect(msg).toContain("'shop/buy'");
		expect(msg).toContain('.fresh');
		expect(msg).toContain('once per path per session');

		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: true, data: 'ok' });
		await p1;
	});

	it('does NOT warn a second time on the same path within the session', async () => {
		const buy = __rpc('shop/buy');
		buy('phone');
		buy('phone'); // first coalesce -> warn
		expect(warnSpy).toHaveBeenCalledTimes(1);

		await flush(); // dedup map clears across microtasks
		const sent1 = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent1.id, { ok: true, data: 'ok' });

		// Second microtask: another coalesce on the same path. Silent.
		buy('phone');
		buy('phone');
		expect(warnSpy).toHaveBeenCalledTimes(1);

		const sent2 = sendQueuedFn.mock.calls[1][0];
		simulateRpcResponse(sent2.id, { ok: true, data: 'ok' });
	});

	it('does NOT warn when args differ (no coalesce)', async () => {
		const buy = __rpc('shop/buy');
		buy('phone');
		buy('laptop'); // different args -> different dedup key, no coalesce
		expect(warnSpy).not.toHaveBeenCalled();

		// Two separate wire requests went out.
		expect(sendQueuedFn).toHaveBeenCalledTimes(2);
		simulateRpcResponse(sendQueuedFn.mock.calls[0][0].id, { ok: true, data: 'ok' });
		simulateRpcResponse(sendQueuedFn.mock.calls[1][0].id, { ok: true, data: 'ok' });
	});

	it('warns separately per path (one warn for path A, one for path B)', async () => {
		const buy = __rpc('shop/buy');
		const claim = __rpc('promo/claim');
		buy('phone');
		buy('phone'); // -> warn for shop/buy
		claim('SAVE20');
		claim('SAVE20'); // -> warn for promo/claim
		expect(warnSpy).toHaveBeenCalledTimes(2);
		expect(warnSpy.mock.calls[0][0]).toContain("'shop/buy'");
		expect(warnSpy.mock.calls[1][0]).toContain("'promo/claim'");

		simulateRpcResponse(sendQueuedFn.mock.calls[0][0].id, { ok: true, data: 'ok' });
		simulateRpcResponse(sendQueuedFn.mock.calls[1][0].id, { ok: true, data: 'ok' });
	});

	it.each([
		['one string', ['a'], ['b']], ['one number', [10], [25]], ['an object', [{ amount: 10 }], [{ amount: 25 }]],
		['more arguments', ['a', 1], ['a', 2]], ['no argument', [], [null]], ['a type', ['1'], [1]]
	])('sends keyed calls with other arguments apart and does not warn: %s', (_name, first, second) => {
		const bound = __rpc('promo/apart').with({ idempotencyKey: 'k-1' });
		const calls = [bound(...first), bound(...second)];
		expect(calls[0]).not.toBe(calls[1]);
		expect(bound(...first)).toBe(calls[0]);
		expect(sendQueuedFn.mock.calls.map(([frame]) => [frame.idempotencyKey, frame.args])).toEqual([['k-1', first], ['k-1', second]]);
		expect(warnSpy).toHaveBeenCalledTimes(1); // for the repeated first call
		for (const [frame] of sendQueuedFn.mock.calls) simulateRpcResponse(frame.id, { ok: true, data: 'ok' });
	});

	it('also warns on .with({ idempotencyKey }) coalesce on the same path', async () => {
		const claim = __rpc('promo/claim');
		const bound = claim.with({ idempotencyKey: 'k-1' });
		bound('SAVE20');
		bound('SAVE20'); // coalesce via idempotency-key dedup
		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect(warnSpy.mock.calls[0][0]).toContain("'promo/claim'");

		simulateRpcResponse(sendQueuedFn.mock.calls[0][0].id, { ok: true, data: 'ok' });
	});

	it('does NOT warn when production (NODE_ENV=production)', async () => {
		// Reload module under production env so the dev-gate caches false.
		const prevEnv = process.env.NODE_ENV;
		process.env.NODE_ENV = 'production';
		try {
			vi.resetModules();
			const mod = await import('../src/client.js');
			const buyProd = mod.__rpc('shop/buy');
			const localWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			try {
				const first = buyProd('phone');
				const second = buyProd('phone');
				expect(localWarn).not.toHaveBeenCalled();
				expect(sendQueuedFn).toHaveBeenCalledTimes(1);
				const sent = sendQueuedFn.mock.calls[0][0];
				expect(sent.rpc).toBe('shop/buy');
				simulateRpcResponse(sent.id, { ok: true, data: 'ordered' });
				expect(await Promise.all([first, second])).toEqual(['ordered', 'ordered']);
			} finally {
				localWarn.mockRestore();
			}
		} finally {
			process.env.NODE_ENV = prevEnv;
		}
	});

	it('rpc.fresh() bypasses dedup AND does not warn (the documented escape hatch)', async () => {
		const buy = __rpc('shop/buy');
		buy.fresh('phone');
		buy.fresh('phone');
		// Two wire requests went out (no dedup), so no coalesce, so no warn.
		expect(sendQueuedFn).toHaveBeenCalledTimes(2);
		expect(warnSpy).not.toHaveBeenCalled();

		simulateRpcResponse(sendQueuedFn.mock.calls[0][0].id, { ok: true, data: 'ok' });
		simulateRpcResponse(sendQueuedFn.mock.calls[1][0].id, { ok: true, data: 'ok' });
	});
});

// - client publish-rate dev hint ---------------------------------------------

describe('client publish-rate dev hint', () => {
	/** @type {ReturnType<typeof vi.spyOn>} */
	let warnSpy;

	beforeEach(() => {
		warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		vi.useFakeTimers();
		vi.setSystemTime(0);
	});

	afterEach(() => {
		vi.useRealTimers();
		warnSpy.mockRestore();
		if (_resetClientPublishRateWarning) _resetClientPublishRateWarning();
	});

	// Subscribe a stream and resolve its initial load so its topic is wired
	// to applyEvent. Returns the wire topic so the test can feed frames.
	async function subscribeStream(path, options, topic) {
		const store = __stream(path, options);
		const unsub = store.subscribe(() => {});
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: [], topic, merge: options.merge, key: options.key });
		return { topic, unsub };
	}

	// Drive `n` live frames onto a topic at the current fake-clock time.
	function feed(topic, n) {
		for (let i = 0; i < n; i++) {
			simulateTopicMessage(topic, { event: 'update', data: { id: i % 50, key: i % 50, x: i } });
		}
	}

	it('warns once when an inbound stream crosses the high-frequency threshold', async () => {
		const { topic } = await subscribeStream('hot/cursors', { merge: 'cursor' }, 'hot');
		feed(topic, 250);          // open + fill the window at t=0
		vi.setSystemTime(1000);    // window is now a full second old
		feed(topic, 1);            // this frame closes the window -> rate ~251/s

		expect(warnSpy).toHaveBeenCalledTimes(1);
		const msg = warnSpy.mock.calls[0][0];
		expect(msg).toContain("Topic 'hot/cursors'");
		expect(msg).toContain('events/sec');
		expect(msg).toContain('coalesceBy');
		expect(msg).toContain('volatile: true');
		expect(msg).toContain('https://svti.me/highfreq');
	});

	it('does NOT warn when the inbound rate stays below threshold', async () => {
		const { topic } = await subscribeStream('cool/chat', { merge: 'crud', key: 'id' }, 'cool');
		feed(topic, 30);
		vi.setSystemTime(1000);
		feed(topic, 1);

		expect(warnSpy).not.toHaveBeenCalled();
	});

	it('warns at most once per topic even when later windows stay over threshold', async () => {
		const { topic } = await subscribeStream('hot/again', { merge: 'cursor' }, 'hot2');
		feed(topic, 250);
		vi.setSystemTime(1000);
		feed(topic, 1);            // first window closes -> warn
		feed(topic, 250);
		vi.setSystemTime(2000);
		feed(topic, 1);            // second window closes -> still over, but deduped

		expect(warnSpy).toHaveBeenCalledTimes(1);
	});

	it('suppresses the hint when the stream was declared with coalesceBy', async () => {
		const { topic } = await subscribeStream(
			'hot/coalesced',
			{ merge: 'cursor', coalesceBy: (d) => d.id },
			'hot3'
		);
		feed(topic, 250);
		vi.setSystemTime(1000);
		feed(topic, 1);

		expect(warnSpy).not.toHaveBeenCalled();
	});

	it('opt-out via configure({ publishRateHint: false }) silences the hint', async () => {
		configure({ publishRateHint: false });
		const { topic } = await subscribeStream('hot/optout', { merge: 'cursor' }, 'hot4');
		feed(topic, 250);
		vi.setSystemTime(1000);
		feed(topic, 1);

		expect(warnSpy).not.toHaveBeenCalled();
		configure({});
	});

	it('warns separately per topic for two distinct over-threshold streams', async () => {
		const a = await subscribeStream('hot/a', { merge: 'cursor' }, 'topic-a');
		const b = await subscribeStream('hot/b', { merge: 'cursor' }, 'topic-b');
		feed(a.topic, 250);
		feed(b.topic, 250);
		vi.setSystemTime(1000);
		feed(a.topic, 1);
		feed(b.topic, 1);

		expect(warnSpy).toHaveBeenCalledTimes(2);
		const all = warnSpy.mock.calls.map((c) => c[0]).join('\n');
		expect(all).toContain("'hot/a'");
		expect(all).toContain("'hot/b'");
	});

	it('reset clears the warned set so a previously seen topic warns again', async () => {
		const { topic } = await subscribeStream('hot/reset', { merge: 'cursor' }, 'reset-topic');
		feed(topic, 250);
		vi.setSystemTime(1000);
		feed(topic, 1);
		expect(warnSpy).toHaveBeenCalledTimes(1);

		_resetClientPublishRateWarning();
		feed(topic, 250);
		vi.setSystemTime(2000);
		feed(topic, 1);
		expect(warnSpy).toHaveBeenCalledTimes(2);
	});

	it('does not warn before a window has closed even on a heavy burst', async () => {
		const { topic } = await subscribeStream('hot/inflight', { merge: 'cursor' }, 'inflight-topic');
		// A burst of 1000 frames all within the same sub-window tick. No frame
		// has yet crossed the window boundary, so no rate is computed and no
		// warning fires until a later frame closes the window.
		feed(topic, 1000);
		expect(warnSpy).not.toHaveBeenCalled();

		vi.setSystemTime(1000);
		feed(topic, 1); // closes the window -> 1001/sec -> warns now
		expect(warnSpy).toHaveBeenCalledTimes(1);
	});
});

// - __rpc() .with({ idempotencyKey }) ----------------------------------------

describe('__rpc().with({ idempotencyKey })', () => {
	it('forwards idempotencyKey on the wire envelope', async () => {
		const call = __rpc('orders/create');
		const promise = call.with({ idempotencyKey: 'ord-1' })({ qty: 2 });

		expect(sendQueuedFn).toHaveBeenCalledTimes(1);
		const sent = sendQueuedFn.mock.calls[0][0];
		expect(sent.rpc).toBe('orders/create');
		expect(sent.idempotencyKey).toBe('ord-1');
		expect(sent.args).toEqual([{ qty: 2 }]);

		simulateRpcResponse(sent.id, { ok: true, data: { id: 7 } });
		expect(await promise).toEqual({ id: 7 });
	});

	it('does not include idempotencyKey on plain calls', async () => {
		const call = __rpc('plain/call');
		const pending = call('x');

		const sent = sendQueuedFn.mock.calls[0][0];
		expect('idempotencyKey' in sent).toBe(false);
		simulateRpcResponse(sent.id, { ok: true, data: 'received' });
		expect(await pending).toBe('received');
	});

	it('returns the base callable when no key is provided (.with({}) is a no-op)', () => {
		const call = __rpc('noop/call');
		expect(call.with({})).toBe(call);
		expect(call.with(undefined)).toBe(call);
	});

	it('same key + same microtask -> coalesces into one envelope', async () => {
		const call = __rpc('coalesce/test');
		const bound = call.with({ idempotencyKey: 'shared' });

		const p1 = bound('a');
		const p2 = bound('a');

		expect(sendQueuedFn).toHaveBeenCalledTimes(1);
		expect(p1).toBe(p2);

		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: true, data: 'shared-result' });
		expect(await p1).toBe('shared-result');
	});

	it('different keys -> separate envelopes', async () => {
		const call = __rpc('distinct/test');

		const p1 = call.with({ idempotencyKey: 'k1' })('x');
		const p2 = call.with({ idempotencyKey: 'k2' })('x');

		expect(sendQueuedFn).toHaveBeenCalledTimes(2);
		const s1 = sendQueuedFn.mock.calls[0][0];
		const s2 = sendQueuedFn.mock.calls[1][0];
		expect(s1.idempotencyKey).toBe('k1');
		expect(s2.idempotencyKey).toBe('k2');

		simulateRpcResponse(s1.id, { ok: true, data: 'r1' });
		simulateRpcResponse(s2.id, { ok: true, data: 'r2' });
		expect(await p1).toBe('r1');
		expect(await p2).toBe('r2');
	});

	it('keyed and unkeyed calls dedup independently within a microtask', async () => {
		const call = __rpc('mixed/test');

		const plain = call('x');
		const keyed = call.with({ idempotencyKey: 'k' })('x');

		expect(sendQueuedFn).toHaveBeenCalledTimes(2);
		const s1 = sendQueuedFn.mock.calls[0][0];
		const s2 = sendQueuedFn.mock.calls[1][0];
		expect(s1.idempotencyKey).toBeUndefined();
		expect(s2.idempotencyKey).toBe('k');

		simulateRpcResponse(s1.id, { ok: true, data: 'plain' });
		simulateRpcResponse(s2.id, { ok: true, data: 'keyed' });
		expect(await plain).toBe('plain');
		expect(await keyed).toBe('keyed');
	});

	it('forwards idempotencyKey inside batch()', async () => {
		const a = __rpc('b/a');
		const b = __rpc('b/b');

		const result = batch(() => [
			a.with({ idempotencyKey: 'ka' })('x'),
			b('y')
		]);

		// One framed batch envelope
		expect(sendQueuedFn).toHaveBeenCalledTimes(1);
		const sent = sendQueuedFn.mock.calls[0][0];
		expect(Array.isArray(sent.batch)).toBe(true);
		expect(sent.batch[0].idempotencyKey).toBe('ka');
		expect('idempotencyKey' in sent.batch[1]).toBe(false);

		simulateRpcResponse(sent.batch[0].id, { ok: true, data: 'A' });
		simulateRpcResponse(sent.batch[1].id, { ok: true, data: 'B' });
		expect(await result).toEqual(['A', 'B']);
	});
});

// - CRUD deletion ------------------------------------------------------------

describe('__stream() CRUD deletion', () => {
	async function open(ids, options = {}) {
		const store = __stream('todos/items', { merge: 'crud', key: 'id', ...options });
		let rows;
		const unsub = store.subscribe(value => { rows = value; });
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: ids.map(id => ({ id })),
			topic: 'todos-items',
			merge: 'crud',
			key: 'id'
		});
		const send = (event, data) => simulateTopicMessage('todos-items', { event, data });
		return { store, send, rows: () => rows, ids: () => rows.map(row => row.id), unsub };
	}

	it('keeps middle and tail rows in order and updates their shifted indices', async () => {
		const { send, rows, ids, unsub } = await open([1, 2, 3, 4]);
		send('deleted', { id: 2 });
		expect(ids()).toEqual([1, 3, 4]);
		send('updated', { id: 3, n: 'C2' });
		send('updated', { id: 4, n: 'D2' });
		expect(rows()).toEqual([{ id: 1 }, { id: 3, n: 'C2' }, { id: 4, n: 'D2' }]);
		send('deleted', { id: 4 });
		expect(ids()).toEqual([1, 3]);
		unsub();
	});

	it('appends a recreated key after the surviving rows', async () => {
		const { send, ids, unsub } = await open([1, 2, 3]);
		send('deleted', { id: 1 });
		send('created', { id: 1 });
		expect(ids()).toEqual([2, 3, 1]);
		unsub();
	});

	it.each([
		{ prepend: false, initial: [1, 2, 3, 4], expected: [3, 4, 5, 6] },
		{ prepend: true, initial: [4, 3, 2, 1], expected: [6, 5, 3, 2] }
	])('evicts the oldest remaining row at max with prepend=$prepend', async ({ prepend, initial, expected }) => {
		const { send, ids, unsub } = await open(initial, { prepend, max: 4 });
		send('deleted', { id: initial[0] });
		send('created', { id: 5 });
		send('created', { id: 6 });
		expect(ids()).toEqual(expected);
		unsub();
	});

	it('keeps the order when rolling back a different edit after a live delete', async () => {
		const { store, send, ids, unsub } = await open([1, 2, 3, 4]);
		const undo = store.optimistic('updated', { id: 3, n: 'local' });
		const undoCreate = store.optimistic('created', { id: 5 });
		send('deleted', { id: 1 });
		undo();
		expect(ids()).toEqual([2, 3, 4, 5]);
		undoCreate();
		expect(ids()).toEqual([2, 3, 4]);
		unsub();
	});

	it('keeps surviving duplicate-key row indexed after max eviction in both append and prepend directions', async () => {
		// Direction 1 (append / head eviction): hydrate duplicate-key rows via set->crud override
		// so both duplicates actually enter CrudIndex and trigger real head eviction.
		const sAppend = __stream('todos/dup-cap-append', { merge: 'set' });
		let rowsA;
		const unsubA = sAppend.subscribe(v => { rowsA = v; });
		sAppend.hydrate([{ id: 'a', v: 1 }, { id: 'b', v: 1 }, { id: 'a', v: 2 }]);
		await flush();
		const sentA = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sentA.id, {
			ok: true,
			topic: 'todos-dup-cap-append',
			merge: 'crud',
			key: 'id',
			max: 3,
			unchanged: true
		});
		simulateTopicMessage('todos-dup-cap-append', { event: 'created', data: { id: 'c', v: 1 } });
		expect(rowsA).toEqual([{ id: 'b', v: 1 }, { id: 'a', v: 2 }, { id: 'c', v: 1 }]);
		simulateTopicMessage('todos-dup-cap-append', { event: 'updated', data: { id: 'a', v: 99 } });
		expect(rowsA).toEqual([{ id: 'b', v: 1 }, { id: 'a', v: 99 }, { id: 'c', v: 1 }]);
		simulateTopicMessage('todos-dup-cap-append', { event: 'deleted', data: { id: 'a' } });
		expect(rowsA).toEqual([{ id: 'b', v: 1 }, { id: 'c', v: 1 }]);
		unsubA();

		// Direction 2 (prepend / tail eviction): evicting tail duplicate a2 must keep earlier a1 indexed.
		const sPrepend = __stream('todos/dup-cap-prepend', { merge: 'set' });
		let rowsP;
		const unsubP = sPrepend.subscribe(v => { rowsP = v; });
		sPrepend.hydrate([{ id: 'a', v: 1 }, { id: 'b', v: 1 }, { id: 'a', v: 2 }]);
		await flush();
		const sentP = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sentP.id, {
			ok: true,
			topic: 'todos-dup-cap-prepend',
			merge: 'crud',
			key: 'id',
			prepend: true,
			max: 3,
			unchanged: true
		});
		simulateTopicMessage('todos-dup-cap-prepend', { event: 'created', data: { id: 'c', v: 1 } });
		expect(rowsP).toEqual([{ id: 'c', v: 1 }, { id: 'a', v: 1 }, { id: 'b', v: 1 }]);
		simulateTopicMessage('todos-dup-cap-prepend', { event: 'updated', data: { id: 'a', v: 77 } });
		expect(rowsP).toEqual([{ id: 'c', v: 1 }, { id: 'a', v: 77 }, { id: 'b', v: 1 }]);
		simulateTopicMessage('todos-dup-cap-prepend', { event: 'deleted', data: { id: 'a' } });
		expect(rowsP).toEqual([{ id: 'c', v: 1 }, { id: 'b', v: 1 }]);
		unsubP();
	});

	it('rebuilds index cleanly when server overrides merge and key on an unchanged answer or during mutate()', async () => {
		// Case 1: hydrate with default merge/key, then server answers unchanged with crud + key:'uid'.
		const s1 = __stream('todos/override-key', { merge: 'set' });
		let rows1;
		const unsub1 = s1.subscribe(v => { rows1 = v; });
		s1.hydrate([{ id: 1, uid: 'u1' }, { id: 2, uid: 'u2' }]);
		await flush();
		const sent1 = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent1.id, {
			ok: true,
			topic: 'todos-override-key',
			merge: 'crud',
			key: 'uid',
			max: 2,
			unchanged: true
		});
		simulateTopicMessage('todos-override-key', { event: 'created', data: { id: 3, uid: 'u3' } });
		expect(rows1).toEqual([{ id: 2, uid: 'u2' }, { id: 3, uid: 'u3' }]);
		simulateTopicMessage('todos-override-key', { event: 'deleted', data: { uid: 'u2' } });
		expect(rows1).toEqual([{ id: 3, uid: 'u3' }]);
		unsub1();

		// Case 2: re-entrant server response switches merge from crud to presence inside mutate()'s asyncOp.
		const s2 = __stream('todos/override-mutate');
		let rows2;
		const unsub2 = s2.subscribe(v => { rows2 = v; });
		await flush();
		const sent2 = sendQueuedFn.mock.calls[1][0];
		await s2.mutate(() => {
			simulateRpcResponse(sent2.id, {
				ok: true,
				topic: 'todos-override-mutate',
				merge: 'presence',
				data: [{ key: 'alice', name: 'Alice' }]
			});
			return Promise.resolve();
		}, { event: 'join', data: { key: 'bob', name: 'Bob' } });
		expect(rows2.map(r => r.key)).toEqual(['alice', 'bob']);
		unsub2();
	});
});

// - Binary RPC oversized header ----------------------------------------------

describe('binary RPC oversized header', () => {
	// The bail-out rejects through the RAW executor reject, not the instrumented
	// wrapper stored on the pending entry, and the `pending.delete(id)` beside it
	// clears the RPC map rather than `__devtools.pending`. So the devtools ring
	// never learned the call had settled and kept the entry - with its args - for
	// the life of the page. Every other settle on this path goes through the
	// wrapper; this was the only one that did not.
	it('clears the devtools pending entry when the header bails out', async () => {
		expect(__devtools).not.toBeNull();
		const before = __devtools.pending.size;
		const call = __binaryRpc('upload/oversized-header');
		// Args are serialized into the header verbatim, so this pushes it past 65535.
		await expect(call(new ArrayBuffer(4), 'x'.repeat(70000))).rejects.toMatchObject({
			code: 'PAYLOAD_TOO_LARGE'
		});
		expect(__devtools.pending.size).toBe(before);
		expect([...__devtools.pending.values()].some((e) => e.path === 'upload/oversized-header')).toBe(false);
		// Removal alone is not the point - the call must be RECORDED as settled, or
		// a fix that merely deleted the pending entry would pass while the panel
		// still lost the call. Pin the history record too.
		const rec = __devtools.history.filter(Boolean).sort((a, b) => a.seq - b.seq).at(-1);
		expect(rec.path).toBe('upload/oversized-header');
		expect(rec.ok).toBe(false);
		expect(rec.result.code).toBe('PAYLOAD_TOO_LARGE');
	});

	// Same input class as the server-side detached-id fix, and likelier here: hash
	// a File in a worker via transfer, then try to upload it. Unguarded, building
	// the view throws a bare TypeError with no `code` - breaking the binary-RPC
	// error contract - and strands the pending entry with its 30s timer still
	// armed, so the sweeper later writes a FABRICATED TIMEOUT for a call that was
	// never sent.
	it('rejects a detached (transferred) payload with a code, not a bare TypeError', async () => {
		expect(__devtools).not.toBeNull();
		const ab = new ArrayBuffer(8);
		structuredClone(ab, { transfer: [ab] });
		expect(ab.detached).toBe(true);
		const call = __binaryRpc('upload/detached');
		await expect(call(ab)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		expect([...__devtools.pending.values()].some((e) => e.path === 'upload/detached')).toBe(false);
	});

	it('binds the connection on a later call after a connect() that threw', async () => {
		connectFn.mockImplementationOnce(() => { throw new Error('not ready'); });
		expect(() => __rpc('bind/retry')('a')).toThrow('not ready');

		const call = __rpc('bind/retry')('b');
		await flush();
		const sent = sendQueuedFn.mock.calls.map((c) => c[0]).find((f) => f.rpc === 'bind/retry');
		simulateRpcResponse(sent.id, { ok: true, data: 'bound' });
		await expect(call).resolves.toBe('bound');
	});

	// A connection that cannot be bound (a connect() that throws) must not
	// leave a devtools pending entry, with its captured args, that nothing
	// could ever sweep. The throw still reaches the caller; it just must not
	// leave a ghost entry behind.
	it('does not strand a devtools pending entry when _connect() throws', async () => {
		expect(__devtools).not.toBeNull();
		const before = __devtools.pending.size;
		// `connectFn` is rebuilt in beforeEach, so this cannot leak into another test.
		connectFn.mockImplementation(() => { throw new Error('not callable yet (SSR)'); });
		const fn = __rpc('probe/connect-throws');
		try {
			const p = fn('x');
			// NOT awaited: with the connection dead this promise never settles, which
			// is the caller's problem, not this test's. Only attach a sink so the
			// rejection (if any) is not unhandled.
			if (p && typeof p.catch === 'function') p.catch(() => {});
		} catch { /* a synchronous throw is expected; the ghost entry is the point */ }
		await flush();
		expect(__devtools.pending.size).toBe(before);
		expect([...__devtools.pending.values()].some((e) => e.path === 'probe/connect-throws')).toBe(false);
	});
});

// - Terminated preflight on binary/batch/stream ------------------------------

describe('terminated preflight', () => {
	it('a failed connection rejects the RPC in flight with CONNECTION_CLOSED', async () => {
		const warmup = __rpc('warmup/inflight');
		const inFlight = warmup('test');
		await flush();

		simulateStatus('failed');
		await expect(inFlight).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
	});

	it('a disconnect still rejects the RPC in flight with DISCONNECTED', async () => {
		const warmup = __rpc('warmup/dropped');
		const inFlight = warmup('test');
		await flush();

		simulateStatus('disconnected');
		await expect(inFlight).rejects.toMatchObject({ code: 'DISCONNECTED' });
	});

	it('every call after a failed connection rejects or drops without reaching the adapter', async () => {
		const warmup = __rpc('warmup/path');
		warmup('test').catch(() => {});
		await flush();
		simulateStatus('failed');
		const connects = connectFn.mock.calls.length;
		const sends = sendQueuedFn.mock.calls.length;
		const dropped = __devtools.volatileDropped || 0;

		const rpc = __rpc('test/fn');
		await expect(rpc('a')).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
		await expect(__binaryRpc('upload/file')(new ArrayBuffer(4))).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
		await expect(batch(() => [rpc('b')])).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
		rpc.fireAndForget('c');
		rpc.send('d');

		expect(connectFn.mock.calls.length).toBe(connects);
		expect(sendQueuedFn.mock.calls.length).toBe(sends);
		// A dropped volatile send is counted like any other drop.
		expect(__devtools.volatileDropped).toBe(dropped + 1);
	});

	// Each entry point as the client's very first call, on a connection that
	// failed before the client looked at it.
	it.each([
		['an RPC', () => expect(__rpc('first/rpc')('a')).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' })],
		['a binary RPC', () => expect(__binaryRpc('first/bin')(new ArrayBuffer(4))).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' })],
		['a batch', () => expect(batch(() => [__rpc('first/batch')('a')])).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' })],
		['a volatile send', async () => { __rpc('first/volatile').fireAndForget('a'); }],
		['a reliable one-way send', async () => { __rpc('first/oneway').send('a'); }],
		['an upload', () => expect(__upload('first/upload')(new ArrayBuffer(4))).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' })],
		['a stream', async () => {
			const store = __stream('first/stream', { merge: 'crud', key: 'id' });
			let error = null;
			store.error.subscribe((e) => { error = e; });
			const unsub = store.subscribe(() => {});
			await flush();
			expect(error?.code).toBe('CONNECTION_CLOSED');
			unsub();
		}]
	])('%s as the first call on a connection that already failed sends nothing', async (_name, call) => {
		statusInitialValue = 'failed';
		await call();
		await flush();
		expect(sendQueuedFn).not.toHaveBeenCalled();
	});
});

// - Multi-listener topic delivery --------------------------------------------

describe('multi-listener topic delivery', () => {
	it('delivers events to two independent subscribers on the same topic', async () => {
		const store1 = __stream('multi/a', { merge: 'set' });
		const store2 = __stream('multi/b', { merge: 'set' });
		const values1 = [];
		const values2 = [];
		const unsub1 = store1.subscribe((v) => values1.push(v));
		const unsub2 = store2.subscribe((v) => values2.push(v));

		await flush();

		// Both streams subscribe via batched RPCs; respond to each
		const calls = sendQueuedFn.mock.calls;
		for (const call of calls) {
			const msg = call[0];
			if (msg.rpc === 'multi/a') {
				simulateRpcResponse(msg.id, {
					ok: true, data: 'init-a', topic: 'shared-topic', merge: 'set'
				});
			}
			if (msg.rpc === 'multi/b') {
				simulateRpcResponse(msg.id, {
					ok: true, data: 'init-b', topic: 'shared-topic', merge: 'set'
				});
			}
			// Handle batch frames
			if (msg.batch) {
				for (const item of msg.batch) {
					if (item.rpc === 'multi/a') {
						simulateRpcResponse(item.id, {
							ok: true, data: 'init-a', topic: 'shared-topic', merge: 'set'
						});
					}
					if (item.rpc === 'multi/b') {
						simulateRpcResponse(item.id, {
							ok: true, data: 'init-b', topic: 'shared-topic', merge: 'set'
						});
					}
				}
			}
		}

		// Publish on the shared topic - both listeners should receive it
		simulateTopicMessage('shared-topic', { event: 'set', data: 'broadcast' });

		const last1 = values1[values1.length - 1];
		const last2 = values2[values2.length - 1];
		expect(last1).toBe('broadcast');
		expect(last2).toBe('broadcast');

		unsub1();
		unsub2();
	});
});

// - Batch response for stream subscribes (regression test) -------------------

describe('batched stream subscribe responses', () => {
	it('delivers initial data and events when streams are batched (set + latest)', async () => {
		const settingsStore = __stream('board/settings', { merge: 'set' });
		const activityStore = __stream('board/activity', { merge: 'latest', max: 30 });
		const settingsValues = [];
		const activityValues = [];
		const unsub1 = settingsStore.subscribe((v) => settingsValues.push(v));
		const unsub2 = activityStore.subscribe((v) => activityValues.push(v));

		await flush();

		// Both streams are sent as a single batch frame
		const sent = sendQueuedFn.mock.calls[0][0];
		expect(sent.batch).toHaveLength(2);

		// Server responds with a batch response (the __batch path)
		simulateTopicMessage('__rpc', {
			event: '__batch',
			data: {
				batch: [
					{ id: sent.batch[0].id, ok: true, data: { title: 'My Board' }, topic: 'settings:123', merge: 'set' },
					{ id: sent.batch[1].id, ok: true, data: [], topic: 'activity:123', merge: 'latest', max: 30 }
				]
			}
		});

		// Initial data should be delivered
		expect(settingsValues[settingsValues.length - 1]).toEqual({ title: 'My Board' });
		expect(activityValues[activityValues.length - 1]).toEqual([]);

		// Published events should be received
		simulateTopicMessage('settings:123', { event: 'set', data: { title: 'Renamed' } });
		expect(settingsValues[settingsValues.length - 1]).toEqual({ title: 'Renamed' });

		simulateTopicMessage('activity:123', { event: 'action', data: { type: 'renamed', user: 'Alice' } });
		expect(activityValues[activityValues.length - 1]).toEqual([{ type: 'renamed', user: 'Alice' }]);

		unsub1();
		unsub2();
	});
});

// - early attach: the wire topic arrives before the subscribe response --------

describe('__stream() early attach frame', () => {
	// The server subscribes the socket before its loader runs and answers a
	// batch only after every sibling resolved. A live frame delivered in that
	// window reaches a client with no store for the topic yet, and is dropped.
	// The attach frame names the topic first, so the listener exists and the
	// frame buffers until the snapshot lands.
	it('requests attach and applies a frame that arrived between attach and the snapshot', async () => {
		const store = __stream('board/presence', { merge: 'presence' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		expect(sent.attach).toBe(true);

		// The attach frame: a single __rpc frame on the request id, not a response.
		simulateRpcResponse(sent.id, { attach: true, topic: 'board:presence' });
		expect(topicCallbacks.has('board:presence')).toBe(true);
		// The subscribe is still pending: nothing delivered yet.
		expect(values[values.length - 1]).toBeUndefined();

		// A peer joins into the window, before the snapshot response.
		simulateTopicMessage('board:presence', { event: 'join', data: { key: 'bob', data: { name: 'Bob' } } });
		expect(values[values.length - 1]).toBeUndefined();

		// The snapshot read before the peer joined lands (via the batch path).
		simulateTopicMessage('__rpc', {
			event: '__batch',
			data: { batch: [{ id: sent.id, ok: true, data: [{ key: 'alice', data: { name: 'Alice' } }], topic: 'board:presence', merge: 'presence' }] }
		});
		expect(values[values.length - 1].map((p) => p.key).sort()).toEqual(['alice', 'bob']);
		unsub();
	});

	it.each(['crud', 'presence', 'cursor'])('recovers %s from a full snapshot after pre-answer count overflow', async merge => {
		const path = 'early/overflow';
		const wire = 'early:overflow';
		const stream = __stream(path, { merge, key: 'id' });
		const values = [];
		const off = stream.subscribe(value => values.push(value));
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, { attach: true, topic: wire });
			for (let i = 0; i < 1025; i++) simulateTopicMessage(wire, { event: 'created', data: { id: i }, seq: i });
			expect(sendQueuedFn).toHaveBeenCalledTimes(1);
			simulateRpcResponse(sent.id, { ok: true, topic: wire, merge, data: 'incomplete', seq: 9, version: 3 });
			await flush();
			expect(values).toEqual([undefined]);
			const retry = sendQueuedFn.mock.calls.at(-1)[0];
			expect(retry.id).not.toBe(sent.id);
			expect(retry.seq).toBeUndefined();
			expect(retry.version).toBeUndefined();
			const fresh = merge === 'set' ? 'fresh' : [{ id: 'fresh', key: 'fresh' }];
			simulateRpcResponse(retry.id, { ok: true, topic: wire, merge, data: fresh, seq: 1026 });
			expect(stream.current).toEqual(fresh);
		} finally { off(); }
	});

	it('keeps pre-answer arrival order when reading a payload delivers the next frame', async () => {
		const wire = 'early:reentrant';
		const stream = __stream('early/reentrant', { merge: 'set' });
		const off = stream.subscribe(() => {});
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, { attach: true, topic: wire });
			const earlier = { get item() { simulateTopicMessage(wire, { event: 'set', data: 'later' }); return 'earlier'; } };
			simulateTopicMessage(wire, { event: 'set', data: earlier });
			simulateRpcResponse(sent.id, { ok: true, topic: wire, merge: 'set', data: 'initial' });
			expect(stream.current).toBe('later');
			expect(sendQueuedFn).toHaveBeenCalledTimes(1);
		} finally { off(); }
	});

	it('publishes the accepted baseline before notifying status and phase observers', async () => {
		const wire = 'early:observer';
		const stream = __stream('early/observer', { merge: 'set' });
		const attaching = stream.attach();
		const observed = [];
		const offStatus = stream.status.subscribe(status => {
			if (status !== 'connected') return;
			observed.push(stream.current);
			simulateTopicMessage(wire, { event: 'set', data: 'after status' });
		});
		const offPhase = stream.phase.subscribe(phase => {
			if (phase !== 'attached') return;
			observed.push(stream.current);
			for (let i = 0; i < 1025; i++) simulateTopicMessage(wire, { event: 'set', data: i });
		});
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, { attach: true, topic: wire });
			simulateTopicMessage(wire, { event: 'set', data: 'before answer' });
			simulateRpcResponse(sent.id, { ok: true, topic: wire, merge: 'set', data: 'snapshot' });
			await attaching;
			await flush();
			expect(observed).toEqual(['before answer', 'after status']);
			expect(stream.current).toBe(1024);
			expect(sendQueuedFn).toHaveBeenCalledTimes(1);
		} finally { offStatus(); offPhase(); stream.detach(); }
	});

	it.each(['no source gap', 'answer before gap timer', 'answer after gap timer'])('backs off and settles attach after repeated pre-answer overflow (%s)', async order => {
		vi.useFakeTimers();
		const path = 'early/busy';
		const wire = 'early:busy';
		const stream = __stream(path, { merge: 'crud', key: 'id' });
		const failure = stream.attach().catch(error => error);
		const calls = () => sendQueuedFn.mock.calls.map(([frame]) => frame).filter(frame => frame.rpc === path);
		const gap = () => simulateTopicMessage('__replay:' + wire, { event: 'gap', data: { lost: 1 } });
		async function overflow() {
			const attempts = calls().length;
			const sent = calls().at(-1);
			expect(sent.seq).toBeUndefined();
			expect(sent.version).toBeUndefined();
			simulateRpcResponse(sent.id, { attach: true, topic: wire });
			for (let i = 0; i < 1025; i++) simulateTopicMessage(wire, { event: 'created', data: { id: i } });
			if (order !== 'no source gap') gap();
			if (order === 'answer after gap timer') {
				await vi.advanceTimersByTimeAsync(0);
				expect(calls()).toHaveLength(attempts);
			}
			simulateRpcResponse(sent.id, { ok: true, topic: wire, data: [{ id: 'incomplete' }] });
			if (order === 'answer before gap timer') await vi.advanceTimersByTimeAsync(0);
		}
		try {
			await flush();
			simulateStatus('open');
			await overflow();
			await flush();
			expect(calls()).toHaveLength(2);
			await overflow();
			if (order !== 'no source gap') gap();
			await vi.advanceTimersByTimeAsync(99);
			expect(calls()).toHaveLength(2);
			expect(stream.phase.current).toBe('attaching');
			expect(quiescent.current).toBe(false);

			await vi.advanceTimersByTimeAsync(101);
			expect(calls()).toHaveLength(3);
			await overflow();
			await vi.advanceTimersByTimeAsync(199);
			expect(calls()).toHaveLength(3);
			await vi.advanceTimersByTimeAsync(201);
			expect(calls()).toHaveLength(4);
			await overflow();
			await expect(failure).resolves.toMatchObject({ code: 'OVERLOADED' });
			expect(stream.current).toBeUndefined();
			expect(stream.status.current).toBe('error');
			expect(stream.phase.current).toBe('failed');
			expect(quiescent.current).toBe(true);
			expect(topicCallbacks.has(wire)).toBe(false);

			// From here on it asks slowly, and at once after a reconnect.
			await vi.advanceTimersByTimeAsync(3999);
			expect(calls()).toHaveLength(4);
			await vi.advanceTimersByTimeAsync(4001);
			expect(calls()).toHaveLength(5);

			simulateStatus('disconnected');
			simulateStatus('open');
			await vi.advanceTimersByTimeAsync(100);
			expect(calls()).toHaveLength(6);
			const resumed = calls().at(-1);
			expect(resumed).not.toHaveProperty('seq');
			simulateRpcResponse(resumed.id, { ok: true, topic: wire, data: [{ id: 'recovered' }] });
			expect(stream.current).toEqual([{ id: 'recovered' }]);
			expect(stream.phase.current).toBe('attached');
			expect(stream.error.current).toBeNull();
		} finally { stream.detach(); await flush(); vi.useRealTimers(); }
	});

	it('cancels the overflow backoff when the last subscriber leaves', async () => {
		vi.useFakeTimers();
		const path = 'early/detach-retry';
		const wire = 'early:detach-retry';
		const stream = __stream(path, { merge: 'crud', key: 'id' });
		const off = stream.subscribe(() => {});
		const calls = () => sendQueuedFn.mock.calls.map(([frame]) => frame).filter(frame => frame.rpc === path);
		try {
			await flush();
			for (let attempt = 0; attempt < 2; attempt++) {
				const sent = calls().at(-1);
				simulateRpcResponse(sent.id, { attach: true, topic: wire });
				for (let i = 0; i < 1025; i++) simulateTopicMessage(wire, { event: 'created', data: { id: i } });
				simulateRpcResponse(sent.id, { ok: true, topic: wire, data: [] });
				await flush();
			}
			expect(calls()).toHaveLength(2);
			off();
			await vi.advanceTimersByTimeAsync(450);
			expect(calls()).toHaveLength(2);
			expect(topicCallbacks.has(wire)).toBe(false);
		} finally { off(); await flush(); vi.useRealTimers(); }
	});

	it('does not apply a synchronous store-subscriber frame across an overflowed incremental gap', async () => {
		vi.useFakeTimers();
		const path = 'early/delta-store-reentry';
		const wire = 'early:delta-store-reentry';
		const stream = __stream(path, { merge: 'crud', key: 'id' });
		let injectedPostGap = false;
		const off = stream.subscribe(rows => {
			if (!injectedPostGap && Array.isArray(rows) && rows.some(r => r.id === 'confirmed')) {
				injectedPostGap = true;
				simulateTopicMessage(wire, { event: 'created', data: { id: 'post-gap' } });
			}
		});
		try {
			await flush();
			const first = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(first.id, { ok: true, topic: wire, merge: 'crud', key: 'id', data: [{ id: 'a' }], version: 1 });
			let reject, burst = true;
			const operation = stream.mutate(() => new Promise((_, no) => { reject = no; }), rows => {
				if (burst && rows.some(r => r.id === 'confirmed')) {
					burst = false;
					for (let i = 0; i < 1025; i++) simulateTopicMessage(wire, { event: 'created', data: { id: i } });
				}
				return [...rows, { id: 'local' }];
			});
			simulateStatus('open');
			simulateStatus('disconnected');
			simulateStatus('open');
			await vi.advanceTimersByTimeAsync(250);
			const pending = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(pending.id, { attach: true, topic: wire });
			simulateRpcResponse(pending.id, { ok: true, topic: wire, delta: true, data: [{ id: 'confirmed' }], version: 2 });
			await flush();
			expect(injectedPostGap).toBe(true);
			expect(stream.current.map(r => r.id)).toEqual(['a', 'confirmed', 'local']);
			const refused = expect(operation).rejects.toThrow('refused');
			reject(Error('refused'));
			await refused;
			expect(stream.current.map(r => r.id)).toEqual(['a', 'confirmed']);
			const retry = sendQueuedFn.mock.calls.at(-1)[0];
			expect(retry.id).not.toBe(pending.id);
			expect(retry.version).toBeUndefined();
			simulateRpcResponse(retry.id, { ok: true, topic: wire, data: [{ id: 'recovered' }], version: 3 });
			expect(stream.current).toEqual([{ id: 'recovered' }]);
		} finally { off(); vi.useRealTimers(); }
	});

	it('keeps the previous model when an optimistic callback fills the pre-answer buffer', async () => {
		vi.useFakeTimers();
		const wire = 'early:mutation';
		const stream = __stream('early/mutation', { merge: 'set' });
		const off = stream.subscribe(() => {});
		try {
			await flush();
			const first = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(first.id, { ok: true, topic: wire, merge: 'set', data: 'old' });
			const undo = stream.optimistic('set', 'manual');
			let reject;
			const operation = stream.mutate(() => new Promise((_, no) => { reject = no; }), value => {
				if (value === 'incomplete') for (let i = 0; i < 1025; i++) simulateTopicMessage(wire, { event: 'set', data: i });
				return value + ' edited';
			});
			simulateStatus('open');
			simulateStatus('disconnected');
			simulateStatus('open');
			await vi.advanceTimersByTimeAsync(250);
			const pending = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(pending.id, { attach: true, topic: wire });
			simulateRpcResponse(pending.id, { ok: true, topic: wire, merge: 'set', data: 'incomplete' });
			await flush();
			const retry = sendQueuedFn.mock.calls.at(-1)[0];
			expect(retry.id).not.toBe(pending.id);
			expect(stream.current).toBe('manual edited');
			const refused = expect(operation).rejects.toThrow('refused');
			reject(Error('refused'));
			await refused;
			expect(stream.current).toBe('manual');
			undo();
			expect(stream.current).toBe('old');
			simulateRpcResponse(retry.id, { ok: true, topic: wire, merge: 'set', data: 'fresh' });
			expect(stream.current).toBe('fresh');
		} finally { off(); vi.useRealTimers(); }
	});

	it.each([false, true])('keeps accepted delta writes when a later replay callback overflows (overflow: %s)', async overflow => {
		vi.useFakeTimers();
		const path = 'early/delta-handles';
		const wire = 'early:delta-handles';
		const stream = __stream(path, { merge: 'crud', key: 'id' });
		const off = stream.subscribe(() => {});
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, { ok: true, topic: wire, merge: 'crud', key: 'id', data: [{ id: 'a', v: 1 }], version: 1 });
			const undo = stream.optimistic('updated', { id: 'a', v: 'manual' });
			let reject, burst = overflow;
			const operation = stream.mutate(() => new Promise((_, no) => { reject = no; }), rows => {
				if (burst && rows.some(row => row.id === 'confirmed')) {
					burst = false;
					for (let i = 0; i < 1025; i++) simulateTopicMessage(wire, { event: 'created', data: { id: i } });
				}
				return [...rows, { id: 'local' }];
			});
			simulateStatus('open');
			simulateStatus('disconnected');
			simulateStatus('open');
			await vi.advanceTimersByTimeAsync(250);
			const pending = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(pending.id, { attach: true, topic: wire });
			const accepted = [{ id: 'a', v: 2 }, { id: 'confirmed' }];
			simulateRpcResponse(pending.id, { ok: true, topic: wire, delta: true, data: accepted, version: 2 });
			await flush();
			expect(stream.current).toEqual([...accepted, { id: 'local' }]);
			undo();
			expect(stream.current).toEqual([...accepted, { id: 'local' }]);
			const refused = expect(operation).rejects.toThrow('refused');
			reject(Error('refused'));
			await refused;
			expect(stream.current).toEqual(accepted);
			const requests = sendQueuedFn.mock.calls.map(([frame]) => frame).filter(frame => frame.rpc === path);
			expect(requests).toHaveLength(overflow ? 3 : 2);
			if (overflow) {
				expect(requests[2].version).toBeUndefined();
				expect(requests[2].seq).toBeUndefined();
				simulateRpcResponse(requests[2].id, { ok: true, topic: wire, data: [{ id: 'recovered' }], version: 3 });
				expect(stream.current).toEqual([{ id: 'recovered' }]);
			}
		} finally { off(); vi.useRealTimers(); }
	});

	it('an ephemeral channel resumes live delivery after pre-answer overflow', async () => {
		const wire = 'early:channel';
		const stream = __stream('early/channel', { merge: 'set' });
		const off = stream.subscribe(() => {});
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, { attach: true, topic: wire });
			simulateTopicMessage(wire, { event: 'set', data: 'x'.repeat(5 * 1024 * 1024) });
			simulateRpcResponse(sent.id, { ok: true, topic: wire, merge: 'set', channel: true, data: null });
			await flush();
			const retry = sendQueuedFn.mock.calls.at(-1)[0];
			expect(retry.id).not.toBe(sent.id);
			simulateRpcResponse(retry.id, { ok: true, topic: wire, merge: 'set', channel: true, data: null });
			expect(stream.current).toBe(null);
			simulateTopicMessage(wire, { event: 'set', data: 'new live value' });
			expect(stream.current).toBe('new live value');
		} finally { off(); }
	});

	it.each([
		['set', (i) => ({ event: 'set', data: i }), 'old', (current) => expect(current).toBe(1499)],
		['latest', (i) => ({ event: 'created', data: { id: i } }), [], (current) => expect(current).toEqual(Array.from({ length: 50 }, (_, j) => ({ id: 1450 + j })))],
		['cursor', (i) => ({ event: 'update', data: { key: 'k' + (i % 3), x: i } }), [], (current) => expect(current).toEqual([{ key: 'k0', x: 1497 }, { key: 'k1', x: 1498 }, { key: 'k2', x: 1499 }])]
	])('keeps the newest %s frames when the pre-answer buffer fills', async (merge, frame, snapshot, check) => {
		const wire = 'early:newest-' + merge;
		const stream = __stream('early/newest-' + merge, { merge, key: 'id' });
		const off = stream.subscribe(() => {});
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, { attach: true, topic: wire });
			for (let i = 0; i < 1500; i++) simulateTopicMessage(wire, frame(i));
			simulateRpcResponse(sent.id, { ok: true, topic: wire, merge, data: snapshot });
			await flush();
			expect(sendQueuedFn).toHaveBeenCalledTimes(1);
			check(stream.current);
		} finally { off(); }
	});

	it.each([700, 1024])('retains the newest %i entries of sustained latest traffic', async max => {
		const wire = 'early:latest-limit';
		const stream = __stream('early/latest-limit', { merge: 'latest', max });
		const off = stream.subscribe(() => {});
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, { attach: true, topic: wire });
			for (let i = 0; i < 20_000; i++) simulateTopicMessage(wire, { event: 'item', data: i });
			simulateRpcResponse(sent.id, { ok: true, topic: wire, data: [] });
			await flush();
			expect(sendQueuedFn).toHaveBeenCalledTimes(1);
			expect(stream.current).toEqual(Array.from({ length: max }, (_, i) => 20_000 - max + i));
		} finally { off(); }
	});

	it('drops superseded latest payloads when just the newest entries fit the byte budget', async () => {
		const wire = 'early:latest-bytes';
		const stream = __stream('early/latest-bytes', { merge: 'latest', max: 3 });
		const off = stream.subscribe(() => {});
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, { attach: true, topic: wire });
			for (let i = 0; i < 15; i++) {
				const bytes = new Uint8Array(new ArrayBuffer(900 * 1024), 0, 1);
				simulateTopicMessage(wire, { event: 'item', data: { i, bytes } });
			}
			simulateRpcResponse(sent.id, { ok: true, topic: wire, data: [] });
			await flush();
			expect(sendQueuedFn).toHaveBeenCalledTimes(1);
			expect(stream.current.map(item => item.i)).toEqual([12, 13, 14]);
		} finally { off(); }
	});

	it.each(['set', 'latest', 'cursor'])('resumes after coalescing a contiguous %s backlog that overlaps replay', async merge => {
		vi.useFakeTimers();
		const wire = 'early:coalesced-replay';
		const stream = __stream('early/coalesced-replay', { merge, ...(merge === 'latest' && { max: 3 }) });
		const off = stream.subscribe(() => {});
		const frame = seq => merge === 'cursor'
			? { event: 'update', data: { key: 'p' + (seq % 2), x: seq, _p: 'user', _n: seq }, seq }
			: { event: 'set', data: seq, seq };
		try {
			await flush();
			const initial = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(initial.id, { ok: true, topic: wire, data: merge === 'set' ? 0 : [], seq: 0, epoch: 81 });
			simulateStatus('open');
			simulateStatus('disconnected');
			simulateStatus('open');
			await vi.advanceTimersByTimeAsync(250);
			const sent = sendQueuedFn.mock.calls.at(-1)[0];
			expect(sent).toMatchObject({ seq: 0, epoch: 81 });
			simulateRpcResponse(sent.id, { attach: true, topic: wire });
			for (let i = 1; i <= 5000; i++) simulateTopicMessage(wire, frame(i));
			simulateRpcResponse(sent.id, { ok: true, topic: wire, replay: true, data: [frame(1), frame(2)], seq: 2, epoch: 81 });
			expect(stream.current).toEqual(merge === 'set' ? 5000 : merge === 'latest'
				? [4998, 4999, 5000] : [frame(4999).data, frame(5000).data]);
			simulateStatus('disconnected');
			simulateStatus('open');
			await vi.advanceTimersByTimeAsync(250);
			expect(sendQueuedFn.mock.calls.at(-1)[0]).toMatchObject({ seq: 5000, epoch: 81 });
		} finally { off(); vi.useRealTimers(); }
	});

	it('does not mistake a restarted live sequence for a prefix of the replay', async () => {
		vi.useFakeTimers();
		const wire = 'early:restart';
		const stream = __stream('early/restart', { merge: 'latest', max: 3 });
		const off = stream.subscribe(() => {});
		try {
			await flush();
			const initial = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(initial.id, { ok: true, topic: wire, data: ['previous'], seq: 5000, epoch: 81 });
			simulateStatus('disconnected');
			simulateStatus('open');
			await vi.advanceTimersByTimeAsync(250);
			const sent = sendQueuedFn.mock.calls.at(-1)[0];
			expect(sent).toMatchObject({ seq: 5000, epoch: 81 });
			simulateRpcResponse(sent.id, { attach: true, topic: wire });
			for (let seq = 1; seq <= 1200; seq++) simulateTopicMessage(wire, { event: 'item', data: seq, seq });
			simulateRpcResponse(sent.id, {
				ok: true, topic: wire, replay: true, seq: 5001, epoch: 81,
				data: [{ event: 'item', data: 'old generation', seq: 5001 }]
			});
			await flush();
			const retry = sendQueuedFn.mock.calls.at(-1)[0];
			expect(retry.id).not.toBe(sent.id);
			expect(retry.seq).toBeUndefined();
			expect(stream.current).toEqual(['previous']);
			simulateRpcResponse(retry.id, { ok: true, topic: wire, data: ['fresh'], seq: 1200, epoch: 82 });
			expect(stream.current).toEqual(['fresh']);
		} finally { off(); vi.useRealTimers(); }
	});

	it.each(['merge', 'sequence', 'missing prefix'])('resnapshots rather than applying a fold made unsafe by the %s', async reason => {
		const wire = 'early:unsafe';
		const stream = __stream('early/unsafe', { merge: 'set' });
		const off = stream.subscribe(() => {});
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, { attach: true, topic: wire });
			for (let i = reason === 'missing prefix' ? 2 : 1; i <= 1100; i++) {
				const seq = reason === 'sequence' && i === 1050 ? 1 : i;
				simulateTopicMessage(wire, { event: 'created', data: { id: i }, seq });
			}
			const merge = reason === 'merge' ? 'crud' : 'set';
			simulateRpcResponse(sent.id, { ok: true, topic: wire, merge, data: [], seq: 0, epoch: 81 });
			await flush();
			const retry = sendQueuedFn.mock.calls.at(-1)[0];
			expect(retry.id).not.toBe(sent.id);
			expect(retry.seq).toBeUndefined();
			expect(stream.current).toBeUndefined();
			simulateRpcResponse(retry.id, { ok: true, topic: wire, merge, data: [{ id: 'fresh' }] });
			expect(stream.current).toEqual([{ id: 'fresh' }]);
		} finally { off(); }
	});

	it('waits out a source gap delay received during overflow backoff', async () => {
		vi.useFakeTimers();
		const runtime = await import('../src/client-runtime.js');
		runtime.setRuntimeEnv({ rng: { float: () => 0.5 } }, { force: true });
		const wire = 'early:gap-backoff';
		const stream = __stream('early/gap-backoff', { merge: 'crud', key: 'id' });
		const off = stream.subscribe(() => {});
		try {
			await flush();
			simulateStatus('open');
			for (let i = 0; i < 2; i++) {
				const sent = sendQueuedFn.mock.calls.at(-1)[0];
				simulateRpcResponse(sent.id, { attach: true, topic: wire });
				for (let j = 0; j < 1025; j++) simulateTopicMessage(wire, { event: 'created', data: { id: j } });
				simulateRpcResponse(sent.id, { ok: true, topic: wire, data: [] });
				await flush();
			}
			simulateTopicMessage('__replay:' + wire, { event: 'gap', data: { lost: 1 }, j: 1000 });
			await vi.advanceTimersByTimeAsync(499);
			expect(sendQueuedFn).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(1);
			expect(sendQueuedFn).toHaveBeenCalledTimes(3);
		} finally { off(); await flush(); runtime.resetRuntimeEnv(); vi.useRealTimers(); }
	});

	it('keeps the newest ordered sample for each of 1024 active cursor keys', async () => {
		const wire = 'early:full-cursor';
		const stream = __stream('early/full-cursor', { merge: 'cursor' });
		const off = stream.subscribe(() => {});
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, { attach: true, topic: wire });
			for (let i = 0; i < 8192; i++) {
				simulateTopicMessage(wire, { event: 'update', data: { key: i % 1024, x: i, _p: 'p', _n: i } });
			}
			simulateRpcResponse(sent.id, { ok: true, topic: wire, data: [] });
			await flush();
			expect(sendQueuedFn).toHaveBeenCalledTimes(1);
			expect(stream.current.map(item => item.x)).toEqual(Array.from({ length: 1024 }, (_, i) => 7168 + i));
		} finally { off(); }
	});

	it('preserves intervening evictions when folding a limited cursor stream', async () => {
		const wire = 'early:limited-cursor';
		const stream = __stream('early/limited-cursor', { merge: 'cursor', max: 2 });
		const off = stream.subscribe(() => {});
		const update = (key, x) => simulateTopicMessage(wire, { event: 'update', data: { key, x } });
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, { attach: true, topic: wire });
			update('a', 1);
			update('c', 2); // evicts a, so the next a must reinsert it
			for (let i = 3; i <= 5000; i++) update('a', i);
			simulateRpcResponse(sent.id, { ok: true, topic: wire, data: [{ key: 'a' }, { key: 'b' }] });
			await flush();
			expect(sendQueuedFn).toHaveBeenCalledTimes(1);
			expect(stream.current).toEqual([{ key: 'c', x: 2 }, { key: 'a', x: 5000 }]);
		} finally { off(); }
	});

	it('keeps every cursor sample when publishers alternate on a key and recovers from a snapshot', async () => {
		const wire = 'early:cursor-takeover';
		const stream = __stream('early/cursor-takeover', { merge: 'cursor' });
		const off = stream.subscribe(() => {});
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, { attach: true, topic: wire });
			// Another publisher between two samples decides the takeover order, so nothing folds.
			for (let i = 0; i < 1100; i++) simulateTopicMessage(wire, { event: 'update', data: { key: 'a', _p: i % 2 ? 'p2' : 'p1', _n: i, x: i } });
			simulateRpcResponse(sent.id, { ok: true, topic: wire, merge: 'cursor', data: [] });
			await flush();
			const retry = sendQueuedFn.mock.calls.at(-1)[0];
			expect(retry.id).not.toBe(sent.id);
			simulateRpcResponse(retry.id, { ok: true, topic: wire, merge: 'cursor', data: [{ key: 'a', x: 'fresh' }] });
			expect(stream.current).toEqual([{ key: 'a', x: 'fresh' }]);
		} finally { off(); }
	});

	it('keeps exactly 1024 small frames that fit the pre-answer budget', async () => {
		const stream = __stream('early/boundary', { merge: 'set' });
		const off = stream.subscribe(() => {});
		try {
			await flush();
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, { attach: true, topic: 'early:boundary' });
			for (let i = 0; i < 1024; i++) simulateTopicMessage('early:boundary', { event: 'set', data: i });
			simulateRpcResponse(sent.id, { ok: true, topic: 'early:boundary', merge: 'set', data: 'snapshot' });
			expect(stream.current).toBe(1023);
			expect(sendQueuedFn).toHaveBeenCalledTimes(1);
		} finally { off(); }
	});

	it.each(['unchanged', 'delta', 'replay', 'fromSeq', 'source gap'])('drops an oversized pre-answer backlog during %s recovery', async kind => {
		vi.useFakeTimers();
		const wire = 'early:resume';
		const stream = __stream('early/resume', { merge: 'crud', key: 'id' });
		const off = stream.subscribe(() => {});
		try {
			await flush();
			const original = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(original.id, { ok: true, topic: wire, merge: 'crud', key: 'id', data: [{ id: 'old' }], seq: 10, version: 1 });
			simulateStatus('open');
			if (kind === 'source gap') simulateTopicMessage('__replay:' + wire, { event: 'gap', data: { lost: 1 } });
			else { simulateStatus('disconnected'); simulateStatus('open'); }
			await vi.advanceTimersByTimeAsync(250);
			const pending = sendQueuedFn.mock.calls.at(-1)[0];
			expect(pending.id).not.toBe(original.id);
			expect(stream.status.current).toBe(kind === 'source gap' ? 'connected' : 'reconnecting');
			expect(quiescent.current).toBe(false);
			expect(pending.seq).toBe(kind === 'source gap' ? undefined : 10);
			simulateRpcResponse(pending.id, { attach: true, topic: wire });
			// Each small view holds its full backing allocation while queued.
			for (let i = 0; i < 5; i++) {
				const bytes = new Uint8Array(new ArrayBuffer(900 * 1024), 0, 1);
				simulateTopicMessage(wire, { event: 'created', data: { id: i, bytes } });
			}
			const partial = kind === 'unchanged' ? { unchanged: true } :
				kind === 'delta' ? { delta: true, data: [{ id: 'partial' }] } :
				kind === 'source gap' ? { data: [{ id: 'partial' }] } :
				{ replay: true, fromSeq: kind === 'fromSeq', data: [{ event: 'created', data: { id: 'partial' }, seq: 11 }] };
			simulateRpcResponse(pending.id, { ok: true, topic: wire, seq: 11, version: 2, ...partial });
			await flush();
			expect(stream.current).toEqual([{ id: 'old' }]);
			let retry = sendQueuedFn.mock.calls.at(-1)[0];
			expect(retry.id).not.toBe(pending.id);
			expect(retry.seq).toBeUndefined();
			expect(retry.version).toBeUndefined();
			if (kind === 'source gap') {
				simulateRpcResponse(retry.id, { attach: true, topic: wire });
				for (let i = 0; i < 1025; i++) simulateTopicMessage(wire, { event: 'created', data: { id: i } });
				simulateRpcResponse(retry.id, { ok: true, topic: wire, data: [{ id: 'another incomplete snapshot' }] });
				await vi.advanceTimersByTimeAsync(99);
				expect(sendQueuedFn.mock.calls.at(-1)[0].id).toBe(retry.id);
				expect(stream.phase.current).toBe('attaching');
				expect(stream.status.current).toBe('connected');
				expect(quiescent.current).toBe(false);
				await vi.advanceTimersByTimeAsync(101);
				const delayed = sendQueuedFn.mock.calls.at(-1)[0];
				expect(delayed.id).not.toBe(retry.id);
				retry = delayed;
			}
			simulateRpcResponse(retry.id, { attach: true, topic: wire });
			simulateTopicMessage(wire, { event: 'created', data: { id: 'after' } });
			simulateRpcResponse(retry.id, { ok: true, topic: wire, data: [{ id: 'fresh' }], seq: 12, version: 3 });
			expect(stream.current).toEqual([{ id: 'fresh' }, { id: 'after' }]);
			expect(quiescent.current).toBe(true);
		} finally { off(); vi.useRealTimers(); }
	});

	it('without the attach frame the same window frame is lost (the drop the attach frame exists for)', async () => {
		const store = __stream('board/presence', { merge: 'presence' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];

		simulateTopicMessage('board:presence', { event: 'join', data: { key: 'bob', data: { name: 'Bob' } } });
		simulateRpcResponse(sent.id, { ok: true, data: [{ key: 'alice', data: { name: 'Alice' } }], topic: 'board:presence', merge: 'presence' });
		expect(values[values.length - 1].map((p) => p.key)).toEqual(['alice']);
		unsub();
	});

	it('a rejected subscribe after the attach frame tears the listener down again', async () => {
		const store = __stream('board/locked', { merge: 'presence' });
		const errors = [];
		const unsub = store.subscribe(() => {});
		const unsubErr = store.error.subscribe((e) => errors.push(e));
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];

		simulateRpcResponse(sent.id, { attach: true, topic: 'locked:presence' });
		expect(topicCallbacks.has('locked:presence')).toBe(true);
		simulateRpcResponse(sent.id, { ok: false, code: 'FORBIDDEN', error: 'Access denied' });
		expect(topicCallbacks.has('locked:presence')).toBe(false);
		expect(errors[errors.length - 1]?.code).toBe('FORBIDDEN');
		unsubErr();
		unsub();
	});

	it('a timed-out attach drops its data listener and bounds its orphan ownership ref', async () => {
		vi.useFakeTimers();
		try {
			const store = __stream('board/slow', { merge: 'presence' });
			const errors = [];
			const values = [];
			const unsub = store.subscribe((value) => values.push(value));
			const unsubErr = store.error.subscribe((e) => errors.push(e));
			await flush();
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, { attach: true, topic: 'slow:presence' });
			expect(topicCallbacks.has('slow:presence')).toBe(true);
			simulateTopicMessage('slow:presence', { event: 'join', data: { key: 'bob', data: {} } });

			await vi.advanceTimersByTimeAsync(30_001);
			expect(errors[errors.length - 1]?.code).toBe('TIMEOUT');
			// The data listener is gone. One adapter ownership ref remains only
			// while a late subscribe answer could still acquire server membership.
			expect(topicCallbacks.get('slow:presence')?.size).toBe(1);
			const before = values.length;
			for (let i = 0; i < 100; i++) simulateTopicMessage('slow:presence', { event: 'join', data: { key: i } });
			expect(values).toHaveLength(before);
			await vi.advanceTimersByTimeAsync(30_000);
			expect(topicCallbacks.has('slow:presence')).toBe(false);
			unsubErr();
			unsub();
		} finally {
			vi.useRealTimers();
		}
	});

	it('an attach frame for a request that is no longer pending is ignored', async () => {
		const store = __stream('board/late', { merge: 'presence' });
		const unsub = store.subscribe(() => {});
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'late:presence', merge: 'presence' });
		const before = topicCallbacks.get('late:presence').size;
		simulateRpcResponse(sent.id, { attach: true, topic: 'late:presence' });
		expect(topicCallbacks.get('late:presence').size).toBe(before);
		unsub();
	});
});

// - presence field updates: per-field publisher order -------------------------

describe('__stream() presence field update ordering', () => {
	async function presenceStream(path, topic) {
		const store = __stream(path, { merge: 'presence' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: [{ key: 'u1', data: { name: 'A' } }], topic, merge: 'presence' });
		return { values, unsub, last: () => values[values.length - 1] };
	}

	it('an update its publisher already superseded for a field is ignored; one for another field still applies', async () => {
		const { unsub, last } = await presenceStream('room/fields', 'pf-fields');
		simulateTopicMessage('pf-fields', { event: 'update', data: { key: 'u1', typing: true, _p: 'a', _n: 3 } });
		expect(last()[0].typing).toBe(true);
		expect('_p' in last()[0]).toBe(false);
		expect('_n' in last()[0]).toBe(false);
		// The reordered older frame for the same field: parked stale flag otherwise.
		simulateTopicMessage('pf-fields', { event: 'update', data: { key: 'u1', typing: false, _p: 'a', _n: 2 } });
		expect(last()[0].typing).toBe(true);
		// An older frame for a different field is still the newest for that field.
		simulateTopicMessage('pf-fields', { event: 'update', data: { key: 'u1', selection: [1, 2], _p: 'a', _n: 2 } });
		expect(last()[0].selection).toEqual([1, 2]);
		expect(last()[0].typing).toBe(true);
		// A newer frame for the field applies.
		simulateTopicMessage('pf-fields', { event: 'update', data: { key: 'u1', typing: false, _p: 'a', _n: 4 } });
		expect(last()[0].typing).toBe(false);
		unsub();
	});

	it('a lock released from a new connection releases, whatever its sequence', async () => {
		// The publisher reconnected (possibly to another replica): its new
		// connection counts from 1 again, and nothing orders it against the old
		// one, so the release must apply.
		const { unsub, last } = await presenceStream('room/relock', 'pf-relock');
		simulateTopicMessage('pf-relock', { event: 'update', data: { key: 'u1', 'lock:title': true, _p: 'a', _n: 40 } });
		expect(last()[0]['lock:title']).toBe(true);
		simulateTopicMessage('pf-relock', { event: 'update', data: { key: 'u1', 'lock:title': null, _p: 'b', _n: 1 } });
		expect(last()[0]['lock:title']).toBe(null);
		// A late frame from the old connection is still recognised as superseded.
		simulateTopicMessage('pf-relock', { event: 'update', data: { key: 'u1', 'lock:title': true, _p: 'a', _n: 39 } });
		expect(last()[0]['lock:title']).toBe(null);
		unsub();
	});

	it('forgets the least recently active publisher of a field first', async () => {
		const { unsub, last } = await presenceStream('room/evict', 'pf-evict');
		const send = (p, n, typing) => simulateTopicMessage('pf-evict', { event: 'update', data: { key: 'u1', typing, _p: p, _n: n } });
		send('a', 10, 1);
		send('b', 1, 2);
		send('c', 1, 3);
		send('d', 1, 4);
		// A publishes again, so B is now the least recently active.
		send('a', 11, 5);
		send('e', 1, 6);
		// A is remembered: its superseded update is still ignored.
		send('a', 10, 7);
		expect(last()[0].typing).toBe(6);
		// B was forgotten, so nothing can tell its re-delivery apart.
		send('b', 1, 8);
		expect(last()[0].typing).toBe(8);
		unsub();
	});

	it('an update ahead of its join seeds an entry without the token, and a join keeps the marks', async () => {
		const { unsub, last } = await presenceStream('room/seed', 'pf-seed');
		const entry = () => last().find((e) => e.key === 'u2');
		simulateTopicMessage('pf-seed', { event: 'update', data: { key: 'u2', typing: false, _p: 'a', _n: 6 } });
		expect(entry()).toEqual({ key: 'u2', typing: false });
		// A late update the publisher superseded before the entry existed.
		simulateTopicMessage('pf-seed', { event: 'update', data: { key: 'u2', typing: true, _p: 'a', _n: 5 } });
		expect(entry().typing).toBe(false);
		// The join lands on the seeded entry, keeping its field; the publisher's
		// sequence runs on across it.
		simulateTopicMessage('pf-seed', { event: 'join', data: { key: 'u2', data: { name: 'B' } } });
		expect(entry()).toEqual({ key: 'u2', typing: false, data: { name: 'B' } });
		simulateTopicMessage('pf-seed', { event: 'update', data: { key: 'u2', typing: true, _p: 'a', _n: 4 } });
		expect(entry().typing).toBe(false);
		simulateTopicMessage('pf-seed', { event: 'update', data: { key: 'u2', typing: true, _p: 'a', _n: 7 } });
		expect(entry().typing).toBe(true);
		unsub();
	});

	it('a rejoin resets the field marks and unordered updates keep the plain merge', async () => {
		const { unsub, last } = await presenceStream('room/rejoin', 'pf-rejoin');
		simulateTopicMessage('pf-rejoin', { event: 'update', data: { key: 'u1', typing: true, _p: 'a', _n: 5 } });
		simulateTopicMessage('pf-rejoin', { event: 'leave', data: { key: 'u1' } });
		simulateTopicMessage('pf-rejoin', { event: 'join', data: { key: 'u1', data: { name: 'A' } } });
		simulateTopicMessage('pf-rejoin', { event: 'update', data: { key: 'u1', typing: false, _p: 'a', _n: 1 } });
		expect(last()[0].typing).toBe(false);
		simulateTopicMessage('pf-rejoin', { event: 'update', data: { key: 'u1', typing: true } });
		expect(last()[0].typing).toBe(true);
		unsub();
	});
});

// - cursor merge ordering: a superseded sample never rolls a cursor back -------

describe('__stream() cursor merge ordering', () => {
	async function cursorStream(path, topic) {
		const store = __stream(path, { merge: 'cursor' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: [], topic, merge: 'cursor' });
		return { store, values, unsub, last: () => values[values.length - 1] };
	}


	it('drops a sample its publisher already superseded', async () => {
		const { unsub, last } = await cursorStream('doc/order', 'cur-order');
		simulateTopicMessage('cur-order', { event: 'update', data: { key: 'u1', x: 0.2, y: 0.3, _p: 'a', _n: 2 } });
		simulateTopicMessage('cur-order', { event: 'update', data: { key: 'u1', x: 0.29, y: 0.49, _p: 'a', _n: 1 } });
		expect(last()).toEqual([{ key: 'u1', x: 0.2, y: 0.3, _p: 'a', _n: 2 }]);
		simulateTopicMessage('cur-order', { event: 'update', data: { key: 'u1', x: 0.65, y: 0.45, _p: 'a', _n: 3 } });
		expect(last()).toEqual([{ key: 'u1', x: 0.65, y: 0.45, _p: 'a', _n: 3 }]);
		unsub();
	});

	it('a sample from another publisher applies whatever its sequence, and each publisher keeps its own order', async () => {
		// One identity on two connections: a reconnect, or a second tab.
		const { unsub, last } = await cursorStream('doc/twopub', 'cur-twopub');
		simulateTopicMessage('cur-twopub', { event: 'update', data: { key: 'u1', x: 1, _p: 'a', _n: 50 } });
		simulateTopicMessage('cur-twopub', { event: 'update', data: { key: 'u1', x: 2, _p: 'b', _n: 1 } });
		expect(last()[0].x).toBe(2);
		// A's late sample was superseded by A's own newer one, which arrived
		// before B's: B's position stands.
		simulateTopicMessage('cur-twopub', { event: 'update', data: { key: 'u1', x: 3, _p: 'a', _n: 49 } });
		expect(last()[0].x).toBe(2);
		// A is still live (a second tab) and its next sample applies.
		simulateTopicMessage('cur-twopub', { event: 'update', data: { key: 'u1', x: 4, _p: 'a', _n: 51 } });
		expect(last()[0].x).toBe(4);
		unsub();
	});

	it('a re-delivered sample is dropped, and a sample without a token keeps last-write-wins', async () => {
		const { unsub, last } = await cursorStream('doc/lww', 'cur-lww');
		simulateTopicMessage('cur-lww', { event: 'update', data: { key: 'u1', x: 1, _p: 'a', _n: 1 } });
		simulateTopicMessage('cur-lww', { event: 'update', data: { key: 'u1', x: 2, _p: 'a', _n: 1 } });
		expect(last()).toEqual([{ key: 'u1', x: 1, _p: 'a', _n: 1 }]);
		simulateTopicMessage('cur-lww', { event: 'update', data: { key: 'u1', x: 3 } });
		expect(last()).toEqual([{ key: 'u1', x: 3 }]);
		simulateTopicMessage('cur-lww', { event: 'update', data: { key: 'u1', x: 4, _p: 'a', _n: 2 } });
		expect(last()).toEqual([{ key: 'u1', x: 4, _p: 'a', _n: 2 }]);
		unsub();
	});

	it('forgets the least recently active publisher first once a key holds the maximum', async () => {
		const { unsub, last } = await cursorStream('doc/evict', 'cur-evict');
		const send = (p, n, x) => simulateTopicMessage('cur-evict', { event: 'update', data: { key: 'u1', x, _p: p, _n: n } });
		send('a', 10, 1);
		send('b', 1, 2);
		send('c', 1, 3);
		send('d', 1, 4);
		// A publishes again, so B is now the least recently active.
		send('a', 11, 5);
		send('e', 1, 6);
		// A is remembered: its superseded sample is still dropped.
		send('a', 10, 7);
		expect(last()[0].x).toBe(6);
		// B was forgotten, so nothing can tell its re-delivery apart.
		send('b', 1, 8);
		expect(last()[0].x).toBe(8);
		unsub();
	});

	it('remembers every publisher up to the maximum, including one that took the key back', async () => {
		const { unsub, last } = await cursorStream('doc/retake', 'cur-retake');
		const send = (p, n, x) => simulateTopicMessage('cur-retake', { event: 'update', data: { key: 'u1', x, _p: p, _n: n } });
		send('a', 1, 1);
		send('b', 1, 2);
		send('c', 1, 3);
		// B takes the key back: its mark now lives on the held entry, not twice.
		send('b', 2, 4);
		send('d', 1, 5);
		// Four publishers, all remembered: A's re-delivery is still dropped.
		send('a', 1, 6);
		expect(last()[0].x).toBe(5);
		unsub();
	});

	it('a remove forgets every publisher of the key, so a rejoined cursor starts a fresh order', async () => {
		const { unsub, last } = await cursorStream('doc/remove', 'cur-remove');
		const send = (p, n, x) => simulateTopicMessage('cur-remove', { event: 'update', data: { key: 'u1', x, _p: p, _n: n } });
		send('a', 9, 1);
		// A second publisher takes the key, so A's mark is kept aside.
		send('b', 1, 2);
		simulateTopicMessage('cur-remove', { event: 'remove', data: { key: 'u1' } });
		expect(last()).toEqual([]);
		send('c', 1, 3);
		send('a', 1, 4);
		expect(last()).toEqual([{ key: 'u1', x: 4, _p: 'a', _n: 1 }]);
		unsub();
	});

	it('an optimistic change neither reads nor moves the publisher marks', async () => {
		const { store, unsub, last } = await cursorStream('doc/optimistic', 'cur-optimistic');
		const send = (p, n, x) => simulateTopicMessage('cur-optimistic', { event: 'update', data: { key: 'u1', x, _p: p, _n: n } });
		send('a', 5, 1);
		send('b', 1, 2);
		// A local remove is replayed over the server state while it is pending.
		let reject;
		const pending = store.mutate(() => new Promise((_resolve, r) => { reject = r; }), { event: 'remove', data: { key: 'u1' } });
		expect(last()).toEqual([]);
		// A's late sample is still recognised as superseded by the server state.
		send('a', 4, 3);
		reject(new Error('refused'));
		await expect(pending).rejects.toThrow('refused');
		expect(last()).toEqual([{ key: 'u1', x: 2, _p: 'b', _n: 1 }]);
		unsub();
	});

	it('a graduated optimistic change keeps the displaced publisher remembered', async () => {
		const { store, unsub, last } = await cursorStream('doc/graduate', 'cur-graduate');
		simulateTopicMessage('cur-graduate', { event: 'update', data: { key: 'u1', x: 1, _p: 'a', _n: 5 } });
		await store.mutate(() => Promise.resolve(), { event: 'update', data: { key: 'u1', x: 9 } });
		expect(last()).toEqual([{ key: 'u1', x: 9 }]);
		// The local sample now holds the key; A's late sample is still stale.
		simulateTopicMessage('cur-graduate', { event: 'update', data: { key: 'u1', x: 2, _p: 'a', _n: 4 } });
		expect(last()).toEqual([{ key: 'u1', x: 9 }]);
		unsub();
	});

	it('a stale sample for one key does not hide a fresh sample for another key in the same frame', async () => {
		await withAnimationFrames(async (mod, frame) => {
			const store = mod.__stream('doc/multi', { merge: 'cursor' });
			const values = [];
			const unsub = store.subscribe((v) => values.push(v));
			await flush();
			const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
			simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'cur-multi', merge: 'cursor' });
			simulateTopicMessage('cur-multi', { event: 'update', data: { key: 'u1', x: 0, _p: 'a', _n: 2 } });
			simulateTopicMessage('cur-multi', { event: 'update', data: { key: 'u2', x: 0, _p: 'b', _n: 2 } });
			frame();

			// One frame: a fresh sample for u2, then a stale one for u1. The store
			// must still emit for the frame (the in-place update alone is invisible
			// to subscribers).
			const emitted = values.length;
			simulateTopicMessage('cur-multi', { event: 'update', data: { key: 'u2', x: 9, _p: 'b', _n: 3 } });
			simulateTopicMessage('cur-multi', { event: 'update', data: { key: 'u1', x: 5, _p: 'a', _n: 1 } });
			frame();
			expect(values.length).toBe(emitted + 1);
			const last = values[values.length - 1];
			expect(last.find((c) => c.key === 'u2').x).toBe(9);
			expect(last.find((c) => c.key === 'u1').x).toBe(0);
			unsub();
		});
	});

	it('a burst that arrives reordered within one animation frame lands on its newest sample', async () => {
		await withAnimationFrames(async (mod, frame) => {
			const store = mod.__stream('doc/burst', { merge: 'cursor' });
			const values = [];
			const unsub = store.subscribe((v) => values.push(v));
			await flush();
			const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
			simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'cur-burst', merge: 'cursor' });

			simulateTopicMessage('cur-burst', { event: 'update', data: { key: 'u1', x: 0.1, _p: 'a', _n: 1 } });
			simulateTopicMessage('cur-burst', { event: 'update', data: { key: 'u1', x: 0.2, _p: 'a', _n: 3 } });
			simulateTopicMessage('cur-burst', { event: 'update', data: { key: 'u1', x: 0.15, _p: 'a', _n: 2 } });
			frame();
			expect(values[values.length - 1]).toEqual([{ key: 'u1', x: 0.2, _p: 'a', _n: 3 }]);
			unsub();
		});
	});

	it('two publishers in one animation frame both reach the merge, so a later superseded sample is still recognised', async () => {
		await withAnimationFrames(async (mod, frame) => {
			const store = mod.__stream('doc/framepub', { merge: 'cursor' });
			const values = [];
			const unsub = store.subscribe((v) => values.push(v));
			await flush();
			const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
			simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'cur-framepub', merge: 'cursor' });

			// B's later arrival does not replace A's sample in the frame: A's
			// sample still reaches the merge, so A's mark moves to 5...
			simulateTopicMessage('cur-framepub', { event: 'update', data: { key: 'u1', x: 1, _p: 'a', _n: 5 } });
			simulateTopicMessage('cur-framepub', { event: 'update', data: { key: 'u1', x: 2, _p: 'b', _n: 1 } });
			frame();
			expect(values[values.length - 1][0].x).toBe(2);
			// ...or A's reordered older sample in the next frame would land as new.
			simulateTopicMessage('cur-framepub', { event: 'update', data: { key: 'u1', x: 3, _p: 'a', _n: 4 } });
			frame();
			expect(values[values.length - 1][0].x).toBe(2);
			unsub();
		});
	});

	it('a re-delivered sample in the same frame keeps its first copy, as one event at a time would', async () => {
		await withAnimationFrames(async (mod, frame) => {
			const store = mod.__stream('doc/framedup', { merge: 'cursor' });
			const values = [];
			const unsub = store.subscribe((v) => values.push(v));
			await flush();
			const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
			simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'cur-framedup', merge: 'cursor' });

			// A's copy that arrives after B's must not land as the newest.
			simulateTopicMessage('cur-framedup', { event: 'update', data: { key: 'u1', x: 1, _p: 'a', _n: 5 } });
			simulateTopicMessage('cur-framedup', { event: 'update', data: { key: 'u1', x: 2, _p: 'b', _n: 1 } });
			simulateTopicMessage('cur-framedup', { event: 'update', data: { key: 'u1', x: 1, _p: 'a', _n: 5 } });
			frame();
			expect(values[values.length - 1][0].x).toBe(2);
			unsub();
		});
	});

	it('an ordered sample followed by an unordered one in a frame still marks its publisher', async () => {
		await withAnimationFrames(async (mod, frame) => {
			const store = mod.__stream('doc/framemix', { merge: 'cursor' });
			const values = [];
			const unsub = store.subscribe((v) => values.push(v));
			await flush();
			const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
			simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'cur-framemix', merge: 'cursor' });

			// An older server's unordered sample lands beside A's (a rollout).
			simulateTopicMessage('cur-framemix', { event: 'update', data: { key: 'u1', x: 6, _p: 'a', _n: 6 } });
			simulateTopicMessage('cur-framemix', { event: 'update', data: { key: 'u1', x: 9 } });
			frame();
			expect(values[values.length - 1][0].x).toBe(9);
			// A6 still reached the merge, so A's late sample is superseded.
			simulateTopicMessage('cur-framemix', { event: 'update', data: { key: 'u1', x: 5, _p: 'a', _n: 5 } });
			frame();
			expect(values[values.length - 1][0].x).toBe(9);
			unsub();
		});
	});

	it('two presence updates for one key in one animation frame keep both their fields', async () => {
		// A presence delta carries only the fields that changed: keeping only
		// the newer of two would drop the fields the older one carried, a lock
		// release behind a typing flag. The frame applies both, in order.
		await withAnimationFrames(async (mod, frame) => {
			const store = mod.__stream('doc/presfields', { merge: 'presence' });
			const values = [];
			const unsub = store.subscribe((v) => values.push(v));
			await flush();
			const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
			simulateRpcResponse(sent.id, { ok: true, data: [{ key: 'u1' }], topic: 'pres-fields', merge: 'presence' });

			simulateTopicMessage('pres-fields', { event: 'update', data: { key: 'u1', typing: true, _p: 'a', _n: 1 } });
			simulateTopicMessage('pres-fields', { event: 'update', data: { key: 'u1', locked: true, _p: 'a', _n: 2 } });
			frame();
			expect(values[values.length - 1]).toEqual([{ key: 'u1', typing: true, locked: true }]);
			unsub();
		});
	});

	it('two joins for one key in one animation frame end where they would one at a time', async () => {
		// The first join lands on fields an update seeded and the second replaces
		// that entry; keeping only the second would keep the seeded fields.
		await withAnimationFrames(async (mod, frame) => {
			const store = mod.__stream('doc/presjoins', { merge: 'presence' });
			const values = [];
			const unsub = store.subscribe((v) => values.push(v));
			await flush();
			const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
			simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'pres-joins', merge: 'presence' });

			simulateTopicMessage('pres-joins', { event: 'update', data: { key: 'u1', typing: true } });
			simulateTopicMessage('pres-joins', { event: 'join', data: { key: 'u1', data: { name: 'A' } } });
			simulateTopicMessage('pres-joins', { event: 'join', data: { key: 'u1', data: { name: 'B' } } });
			frame();
			expect(values[values.length - 1]).toEqual([{ key: 'u1', data: { name: 'B' } }]);
			unsub();
		});
	});
});

// - ordering token end to end: server send path into the client merge --------

describe('live.multiplayer ordering token, server to client', () => {
	let server;
	// The send path publishes only for a member: seed alice's membership the
	// way her data-stream subscribe would on this instance.
	beforeEach(async () => {
		server = await import('../src/server.js');
		const presence = server._presenceRefForTest();
		presence.set('board:b1\0alice', { count: 1, timer: null, data: {} });
		return () => { presence.delete('board:b1\0alice'); };
	});

	it('a lock released after the holder reconnects to a replica whose clock runs behind still releases', async () => {
		const { setRuntimeEnv, resetRuntimeEnv } = await import('../src/shared/runtime.js');
		const room = server.live.multiplayer({
			topic: (ctx, id) => 'board:' + id,
			init: async () => [],
			presence: () => ({}),
			locks: ['title'],
			topicArgs: 1
		});
		const frames = [];
		const topics = [];
		const publish = (topic, event, data) => { topics.push(topic); frames.push({ event, data }); };
		try {
			// Alice takes the lock through her connection on one replica...
			setRuntimeEnv({ clock: { wallEpoch: () => 1_000_000 } });
			await room.__presenceUpdate({ user: { id: 'alice' }, ws: {}, publish }, 'b1', { 'lock:title': true });
			// ...then reconnects to a replica whose wall clock is 200 ms behind
			// (the room's grace window keeps her entry, so no leave/join is
			// published) and releases it.
			setRuntimeEnv({ clock: { wallEpoch: () => 999_800 } });
			await room.__presenceUpdate({ user: { id: 'alice' }, ws: {}, publish }, 'b1', { 'lock:title': null });
		} finally {
			resetRuntimeEnv();
		}
		expect(topics).toEqual(['board:b1:presence', 'board:b1:presence']);

		// Bob holds alice's roster entry and receives both frames.
		const store = __stream('board/presence', { merge: 'presence' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: [{ key: 'alice' }], topic: 'board:b1:presence', merge: 'presence' });
		simulateTopicMessage('board:b1:presence', frames[0]);
		expect(values[values.length - 1][0]['lock:title']).toBe(true);
		simulateTopicMessage('board:b1:presence', frames[1]);
		expect(values[values.length - 1][0]['lock:title']).toBe(null);
		unsub();
	});

	it('a reordered pair from one connection still lands on the newer frame', async () => {
		const room = server.live.multiplayer({
			topic: (ctx, id) => 'board:' + id,
			init: async () => [],
			presence: () => ({}),
			typing: true,
			topicArgs: 1
		});
		const frames = [];
		const ctx = { user: { id: 'alice' }, ws: {}, publish: (topic, event, data) => frames.push({ event, data }) };
		await room.__presenceUpdate(ctx, 'b1', { typing: true });
		await room.__presenceUpdate(ctx, 'b1', { typing: false });

		const store = __stream('board/presence', { merge: 'presence' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: [{ key: 'alice' }], topic: 'board:b1:presence', merge: 'presence' });
		// The relay delivers them the other way round.
		simulateTopicMessage('board:b1:presence', frames[1]);
		simulateTopicMessage('board:b1:presence', frames[0]);
		expect(values[values.length - 1][0].typing).toBe(false);
		unsub();
	});
});

// - onDerived ----------------------------------------------------------------

describe('onDerived()', () => {
	it('delivers the topic the source store names and follows it when it changes', () => {
		const sourceSubs = new Set();
		let current = 'a';
		const sourceStore = {
			subscribe(fn) { sourceSubs.add(fn); fn(current); return () => sourceSubs.delete(fn); }
		};

		const values = [];
		const unsub = onDerived((id) => `room:${id}`, sourceStore).subscribe((v) => values.push(v));
		expect(topicCallbacks.has('room:a')).toBe(true);
		simulateTopicMessage('room:a', { topic: 'room:a', event: 'created', data: 1 });
		expect(values.at(-1)).toEqual({ topic: 'room:a', event: 'created', data: 1 });

		current = 'b';
		for (const fn of sourceSubs) fn('b');
		expect(topicCallbacks.has('room:a')).toBe(false);
		expect(topicCallbacks.has('room:b')).toBe(true);
		unsub();
		expect(topicCallbacks.has('room:b')).toBe(false);
	});

	it('names no topic while the source value is null', () => {
		const sourceStore = { subscribe(fn) { fn(null); return () => {}; } };
		const values = [];
		const unsub = onDerived((id) => `room:${id}`, sourceStore).subscribe((v) => values.push(v));
		expect(values).toEqual([null]);
		expect([...topicCallbacks.keys()].some((t) => t.startsWith('room:'))).toBe(false);
		unsub();
	});

	it('drops the topic and reports null when the source value turns null', () => {
		const sourceSubs = new Set();
		const sourceStore = {
			subscribe(fn) { sourceSubs.add(fn); fn('a'); return () => sourceSubs.delete(fn); }
		};
		const values = [];
		const unsub = onDerived((id) => `room:${id}`, sourceStore).subscribe((v) => values.push(v));
		simulateTopicMessage('room:a', { topic: 'room:a', event: 'created', data: 1 });
		expect(values.at(-1)).toEqual({ topic: 'room:a', event: 'created', data: 1 });

		for (const fn of sourceSubs) fn(null);
		expect(topicCallbacks.has('room:a')).toBe(false);
		expect(values.at(-1)).toBe(null);
		unsub();
	});
});

// - health store -------------------------------------------------------------

describe('health store', () => {
	it('starts at "healthy"', () => {
		const values = [];
		const unsub = health.subscribe((v) => values.push(v));
		expect(values).toEqual(['healthy']);
		unsub();
	});

	it('subscribes to the __realtime topic on first consumer (lazy)', () => {
		// Before any consumer subscribes, the topic should not be active.
		expect(topicCallbacks.has('__realtime')).toBe(false);

		const unsub = health.subscribe(() => {});
		expect(topicCallbacks.has('__realtime')).toBe(true);
		unsub();
	});

	it('flips to "degraded" on a degraded event', () => {
		const values = [];
		const unsub = health.subscribe((v) => values.push(v));

		simulateTopicMessage('__realtime', { event: 'degraded', data: { reason: 'redis-circuit-open' } });
		expect(values[values.length - 1]).toBe('degraded');

		unsub();
	});

	it('flips back to "healthy" on a recovered event', () => {
		const values = [];
		const unsub = health.subscribe((v) => values.push(v));

		simulateTopicMessage('__realtime', { event: 'degraded', data: {} });
		expect(values[values.length - 1]).toBe('degraded');

		simulateTopicMessage('__realtime', { event: 'recovered', data: {} });
		expect(values[values.length - 1]).toBe('healthy');

		unsub();
	});

	it('ignores unknown event names on the system topic', () => {
		const values = [];
		const unsub = health.subscribe((v) => values.push(v));

		simulateTopicMessage('__realtime', { event: 'something-else', data: {} });
		expect(values).toEqual(['healthy']);

		unsub();
	});

	it('ignores null / undefined envelopes on the system topic', () => {
		const values = [];
		const unsub = health.subscribe((v) => values.push(v));

		simulateTopicMessage('__realtime', null);
		simulateTopicMessage('__realtime', undefined);
		expect(values).toEqual(['healthy']);

		unsub();
	});

	it('multiple consumers see the same state transitions', () => {
		const a = [];
		const b = [];
		const unsubA = health.subscribe((v) => a.push(v));
		const unsubB = health.subscribe((v) => b.push(v));

		simulateTopicMessage('__realtime', { event: 'degraded', data: {} });

		expect(a[a.length - 1]).toBe('degraded');
		expect(b[b.length - 1]).toBe('degraded');

		unsubA();
		unsubB();
	});

	it('does not subscribe to __realtime if no consumer ever subscribes to health', () => {
		// Just importing health should not register the topic.
		expect(topicCallbacks.has('__realtime')).toBe(false);
	});
});

// - subscribe-denials routed to per-stream error stores ----------------------

describe('subscribe-denial routing', () => {
	async function setupStreamSubscribed(topic) {
		const callsBefore = sendQueuedFn.mock.calls.length;
		const store = __stream('feed/items', { merge: 'crud', key: 'id' });
		const errorValues = [];
		const errorUnsub = store.error.subscribe((v) => errorValues.push(v));
		const dataUnsub = store.subscribe(() => {});
		await flush();
		const sent = sendQueuedFn.mock.calls[callsBefore][0];
		simulateRpcResponse(sent.id, { ok: true, data: [], topic, merge: 'crud', key: 'id' });
		return { store, errorValues, cleanup: () => { errorUnsub(); dataUnsub(); } };
	}

	it('routes a server scope revocation to the matching stream error store', async () => {
		const revoked = await setupStreamSubscribed('derived:old');
		const retained = await setupStreamSubscribed('derived:other');
		simulateRpcResponse('__topic_error', { topic: 'derived:old', code: 'FORBIDDEN', error: 'Stream access changed' });
		expect(revoked.errorValues.at(-1)).toMatchObject({ code: 'FORBIDDEN', message: 'Stream access changed' });
		expect(retained.errorValues.at(-1)).toBeNull();
		revoked.cleanup(); retained.cleanup();
	});

	it('routes a FORBIDDEN denial to the matching stream error store', async () => {
		const ctx = await setupStreamSubscribed('feed:42');
		expect(ctx.errorValues[ctx.errorValues.length - 1]).toBeNull();

		simulateDenial({ topic: 'feed:42', reason: 'FORBIDDEN', ref: 1 });

		const last = ctx.errorValues[ctx.errorValues.length - 1];
		expect(last).toBeInstanceOf(RpcError);
		expect(last.code).toBe('FORBIDDEN');
		expect(last.message).toContain("'feed:42'");
		ctx.cleanup();
	});

	it('routes UNAUTHENTICATED, INVALID_TOPIC, RATE_LIMITED with the same code passthrough', async () => {
		for (const reason of ['UNAUTHENTICATED', 'INVALID_TOPIC', 'RATE_LIMITED']) {
			const ctx = await setupStreamSubscribed(`t-${reason}`);
			simulateDenial({ topic: `t-${reason}`, reason, ref: 1 });
			const last = ctx.errorValues[ctx.errorValues.length - 1];
			expect(last.code).toBe(reason);
			ctx.cleanup();
		}
	});

	it('passes through a custom (non-canonical) reason string verbatim as code', async () => {
		const ctx = await setupStreamSubscribed('billing:42');
		simulateDenial({ topic: 'billing:42', reason: 'PLAN_LOCKED', ref: 1 });
		const last = ctx.errorValues[ctx.errorValues.length - 1];
		expect(last.code).toBe('PLAN_LOCKED');
		ctx.cleanup();
	});

	it('does not affect streams subscribed to a different topic', async () => {
		const ctxA = await setupStreamSubscribed('topic:A');
		const ctxB = await setupStreamSubscribed('topic:B');

		simulateDenial({ topic: 'topic:A', reason: 'FORBIDDEN', ref: 1 });

		expect(ctxA.errorValues[ctxA.errorValues.length - 1]?.code).toBe('FORBIDDEN');
		expect(ctxB.errorValues[ctxB.errorValues.length - 1]).toBeNull();

		ctxA.cleanup();
		ctxB.cleanup();
	});

	it('falls back to FORBIDDEN code when reason is missing or empty', async () => {
		const ctx = await setupStreamSubscribed('feed:bare');
		simulateDenial({ topic: 'feed:bare', reason: '', ref: 1 });
		const last = ctx.errorValues[ctx.errorValues.length - 1];
		expect(last.code).toBe('FORBIDDEN');
		ctx.cleanup();
	});

	it('ignores denials for topics with no registered streams', async () => {
		const ctx = await setupStreamSubscribed('feed:active');
		simulateDenial({ topic: 'feed:nobody', reason: 'FORBIDDEN', ref: 1 });

		expect(ctx.errorValues[ctx.errorValues.length - 1]).toBeNull();
		ctx.cleanup();
	});

	it('clears the error on a subsequent successful stream RPC', async () => {
		const ctx = await setupStreamSubscribed('feed:retry');
		simulateDenial({ topic: 'feed:retry', reason: 'FORBIDDEN', ref: 1 });
		expect(ctx.errorValues[ctx.errorValues.length - 1]?.code).toBe('FORBIDDEN');

		// A second successful RPC for the same stream clears the error.
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1];
		// Drive a re-fetch by simulating a connection event the stream listens for.
		simulateStatus('open');
		await flush();
		const followUp = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		if (followUp && followUp.id !== sent[0].id) {
			simulateRpcResponse(followUp.id, { ok: true, data: [], topic: 'feed:retry', merge: 'crud', key: 'id' });
			expect(ctx.errorValues[ctx.errorValues.length - 1]).toBeNull();
		}
		ctx.cleanup();
	});
});

// - quiescent store ----------------------------------------------------------

describe('quiescent store', () => {
	it('starts true (no streams active)', () => {
		const values = [];
		const unsub = quiescent.subscribe((v) => values.push(v));
		expect(values).toEqual([true]);
		unsub();
	});

	it('flips to false when a stream subscribes and back to true on settle', async () => {
		const values = [];
		const unsub = quiescent.subscribe((v) => values.push(v));
		expect(values[values.length - 1]).toBe(true);

		const store = __stream('feed/items', { merge: 'crud', key: 'id' });
		const dataUnsub = store.subscribe(() => {});
		await flush();
		// One stream loading -> not quiescent
		expect(values[values.length - 1]).toBe(false);

		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'feed:1', merge: 'crud', key: 'id' });
		// Stream settled -> quiescent again
		expect(values[values.length - 1]).toBe(true);

		dataUnsub();
		unsub();
	});

	it('stays false until ALL streams settle', async () => {
		const values = [];
		const unsub = quiescent.subscribe((v) => values.push(v));

		const a = __stream('feed/a', { merge: 'crud', key: 'id' });
		const b = __stream('feed/b', { merge: 'crud', key: 'id' });
		const c = __stream('feed/c', { merge: 'crud', key: 'id' });
		const subA = a.subscribe(() => {});
		const subB = b.subscribe(() => {});
		const subC = c.subscribe(() => {});
		await flush();
		expect(values[values.length - 1]).toBe(false);

		// Subscribe RPCs are microtask-batched into one send.
		const sent = sendQueuedFn.mock.calls[0][0];
		const ids = sent.batch.map((c) => c.id);

		// Settle two of three - still not quiescent
		simulateRpcResponse(ids[0], { ok: true, data: [], topic: 'a', merge: 'crud', key: 'id' });
		simulateRpcResponse(ids[1], { ok: true, data: [], topic: 'b', merge: 'crud', key: 'id' });
		expect(values[values.length - 1]).toBe(false);

		// Settle the third - now quiescent
		simulateRpcResponse(ids[2], { ok: true, data: [], topic: 'c', merge: 'crud', key: 'id' });
		expect(values[values.length - 1]).toBe(true);

		subA(); subB(); subC();
		unsub();
	});

	it('settles a stream that errored (not just connected)', async () => {
		const values = [];
		const unsub = quiescent.subscribe((v) => values.push(v));

		const store = __stream('feed/err', { merge: 'crud', key: 'id' });
		const sub = store.subscribe(() => {});
		await flush();
		expect(values[values.length - 1]).toBe(false);

		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: false, code: 'FORBIDDEN', error: 'nope' });
		// Errored counts as settled
		expect(values[values.length - 1]).toBe(true);

		sub();
		unsub();
	});

	it('decrements when the only subscriber leaves before the stream settles', async () => {
		const values = [];
		const unsub = quiescent.subscribe((v) => values.push(v));

		const store = __stream('feed/abandoned', { merge: 'crud', key: 'id' });
		const sub = store.subscribe(() => {});
		await flush();
		expect(values[values.length - 1]).toBe(false);

		// Leave before the stream settles. Cleanup is microtask-deferred.
		sub();
		await flush();
		await flush();
		expect(values[values.length - 1]).toBe(true);

		unsub();
	});

	it('a stream with no consumers does not contribute to in-flight count', () => {
		const values = [];
		const unsub = quiescent.subscribe((v) => values.push(v));

		// Create a stream but don't subscribe - should stay quiescent
		__stream('feed/uncalled', { merge: 'crud', key: 'id' });
		expect(values[values.length - 1]).toBe(true);

		unsub();
	});

	it('reconnect cycle: counts recovery from the drop until the last subscriber leaves', async () => {
		const values = [];
		const unsub = quiescent.subscribe((v) => values.push(v));

		const store = __stream('feed/recon', { merge: 'crud', key: 'id' });
		const sub = store.subscribe(() => {});
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'feed:r', merge: 'crud', key: 'id' });
		expect(values[values.length - 1]).toBe(true);

		const listeners = statusCallbacks.size;
		simulateStatus('disconnected');
		expect(values[values.length - 1]).toBe(false);
		sub();
		await flush();
		expect(statusCallbacks.size).toBe(listeners - 1);
		expect(values[values.length - 1]).toBe(true);
		simulateStatus('open');
		expect(values[values.length - 1]).toBe(true);
		unsub();
	});
});

// - failure -----------------------------------------------------------------

describe('failure store', () => {
	it('binds the connection on subscribe', () => {
		expect(connectFn).not.toHaveBeenCalled();
		failure.subscribe(() => {})();
		expect(connectFn).toHaveBeenCalled();
	});

	it('subscribers receive the current value (null while connected)', () => {
		const values = [];
		const unsub = failure.subscribe((v) => values.push(v));
		expect(values).toEqual([null]);
		unsub();
	});

	it('surfaces ws-close failure values from the adapter unchanged', () => {
		const values = [];
		const unsub = failure.subscribe((v) => values.push(v));
		expect(values).toEqual([null]);

		const f = { kind: 'ws-close', class: 'TERMINAL', code: 4401, diagnosticReason: 'unauthorized', reason: 'unauthorized' };
		simulateFailure(f);
		expect(values[1]).toBe(f);
		unsub();
	});

	it('surfaces auth-preflight failure values from the adapter unchanged', () => {
		const values = [];
		const unsub = failure.subscribe((v) => values.push(v));
		expect(values).toEqual([null]);

		const f = { kind: 'auth-preflight', class: 'AUTH', status: 401, diagnosticReason: 'invalid token', reason: 'invalid token' };
		simulateFailure(f);
		expect(values[1]).toBe(f);
		unsub();
	});

	it('surfaces THROTTLE / EXHAUSTED / RETRY / DRAIN classes', () => {
		const values = [];
		const unsub = failure.subscribe((v) => values.push(v));

		simulateFailure({ kind: 'ws-close', class: 'THROTTLE', code: 4429, reason: 'rate limited' });
		simulateFailure({ kind: 'ws-close', class: 'EXHAUSTED', code: 1006, reason: 'max retries' });
		simulateFailure({ kind: 'ws-close', class: 'RETRY', code: 1006, reason: 'transient' });
		simulateFailure({ kind: 'ws-close', class: 'DRAIN', code: 1012, reason: 'restarting' });

		expect(values[1]?.class).toBe('THROTTLE');
		expect(values[2]?.class).toBe('EXHAUSTED');
		expect(values[3]?.class).toBe('RETRY');
		expect(values[4]?.class).toBe('DRAIN');
		unsub();
	});

	it('clears to null on the next successful open transition', () => {
		const values = [];
		const unsub = failure.subscribe((v) => values.push(v));

		simulateFailure({ kind: 'ws-close', class: 'RETRY', code: 1006, reason: 'blip' });
		simulateFailure(null);

		expect(values[values.length - 1]).toBeNull();
		unsub();
	});
});

// - CRUD max trimming --------------------------------------------------------

describe('__stream() CRUD max trimming', () => {
	it('prepend mode drops oldest items from the end when exceeding max', async () => {
		const store = __stream('feed/entries', { merge: 'crud', key: 'id', prepend: true, max: 3 });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ id: 1 }, { id: 2 }, { id: 3 }],
			topic: 'feed',
			merge: 'crud',
			key: 'id',
			prepend: true,
			max: 3
		});

		// Add a 4th item (prepend) - oldest (id:3 at the end) should be dropped
		simulateTopicMessage('feed', { event: 'created', data: { id: 4 } });

		const last = values[values.length - 1];
		expect(last).toHaveLength(3);
		expect(last[0].id).toBe(4);
		expect(last.map(i => i.id)).toEqual([4, 1, 2]);

		unsub();
	});

	it('append mode drops oldest items from the start when exceeding max', async () => {
		const store = __stream('log/entries', { merge: 'crud', key: 'id', max: 3 });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ id: 1 }, { id: 2 }, { id: 3 }],
			topic: 'log',
			merge: 'crud',
			key: 'id',
			max: 3
		});

		// Add a 4th item (append) - oldest (id:1 at the start) should be dropped
		simulateTopicMessage('log', { event: 'created', data: { id: 4 } });

		const last = values[values.length - 1];
		expect(last).toHaveLength(3);
		expect(last.map(i => i.id)).toEqual([2, 3, 4]);

		unsub();
	});

	it('does not trim when max is 0 (unlimited)', async () => {
		const store = __stream('all/items', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: Array.from({ length: 100 }, (_, i) => ({ id: i })),
			topic: 'all',
			merge: 'crud',
			key: 'id'
		});

		// Add more items - nothing should be trimmed
		for (let i = 100; i < 110; i++) {
			simulateTopicMessage('all', { event: 'created', data: { id: i } });
		}

		const last = values[values.length - 1];
		expect(last).toHaveLength(110);

		unsub();
	});

	it('updates still work on items after trimming', async () => {
		const store = __stream('trim/update', { merge: 'crud', key: 'id', prepend: true, max: 2 });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ id: 1, n: 'A' }, { id: 2, n: 'B' }],
			topic: 'trim-u',
			merge: 'crud',
			key: 'id',
			prepend: true,
			max: 2
		});

		// Add id:3 (prepend), id:2 gets dropped (oldest at end)
		simulateTopicMessage('trim-u', { event: 'created', data: { id: 3, n: 'C' } });

		// Update id:1 which is still in the buffer
		simulateTopicMessage('trim-u', { event: 'updated', data: { id: 1, n: 'A2' } });

		const last = values[values.length - 1];
		expect(last).toHaveLength(2);
		const item1 = last.find(i => i.id === 1);
		expect(item1.n).toBe('A2');

		unsub();
	});

	it('duplicate created event does not trigger trim (in-place update)', async () => {
		const store = __stream('dup/max', { merge: 'crud', key: 'id', max: 3 });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ id: 1 }, { id: 2 }, { id: 3 }],
			topic: 'dup',
			merge: 'crud',
			key: 'id',
			max: 3
		});

		// Re-create existing item - should update in place, not grow
		simulateTopicMessage('dup', { event: 'created', data: { id: 2, extra: true } });

		const last = values[values.length - 1];
		expect(last).toHaveLength(3);
		expect(last.find(i => i.id === 2).extra).toBe(true);

		unsub();
	});

	it('server-provided max overrides build-time default', async () => {
		const store = __stream('override/max', { merge: 'crud', key: 'id', prepend: true });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ id: 1 }, { id: 2 }],
			topic: 'override',
			merge: 'crud',
			key: 'id',
			prepend: true,
			max: 2
		});

		simulateTopicMessage('override', { event: 'created', data: { id: 3 } });

		const last = values[values.length - 1];
		expect(last).toHaveLength(2);
		expect(last[0].id).toBe(3);

		unsub();
	});
});

// - stream .error and .status stores -----------------------------------------

describe('stream .error and .status', () => {
	it('starts with status loading and error null', async () => {
		const store = __stream('err/test', { merge: 'crud', key: 'id' });
		const errors = [];
		const statuses = [];
		store.error.subscribe((v) => errors.push(v));
		store.status.subscribe((v) => statuses.push(v));
		const unsub = store.subscribe(() => {});
		await flush();

		expect(errors[0]).toBe(null);
		expect(statuses[0]).toBe('loading');
		unsub();
	});

	it('transitions to connected on successful fetch', async () => {
		const store = __stream('err/ok', { merge: 'crud', key: 'id' });
		const statuses = [];
		store.status.subscribe((v) => statuses.push(v));
		const unsub = store.subscribe(() => {});
		await flush();

		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true, data: [{ id: 1 }], topic: 'errok', merge: 'crud', key: 'id'
		});

		expect(statuses[statuses.length - 1]).toBe('connected');
		unsub();
	});

	it('sets error store on reject without replacing data', async () => {
		const store = __stream('err/reject', { merge: 'crud', key: 'id' });
		const values = [];
		const errors = [];
		store.subscribe((v) => values.push(v));
		store.error.subscribe((v) => errors.push(v));
		await flush();

		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true, data: [{ id: 1, text: 'hi' }], topic: 'errreject', merge: 'crud', key: 'id'
		});

		expect(values[values.length - 1]).toEqual([{ id: 1, text: 'hi' }]);

		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((r) => setTimeout(r, 120));
		await flush();

		const sent2 = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent2.id, { ok: false, code: 'STREAM_ERROR', error: 'Server down' });

		expect(values[values.length - 1]).toEqual([{ id: 1, text: 'hi' }]);
		const lastError = errors[errors.length - 1];
		expect(lastError).not.toBe(null);
		expect(lastError.code).toBe('STREAM_ERROR');
	});

	it('preserves hydrated data when initial fetch fails', async () => {
		const store = __stream('err/hydrate', { merge: 'crud', key: 'id' });
		store.hydrate([{ id: 1, name: 'ssr' }]);

		const values = [];
		const errors = [];
		const statuses = [];
		store.subscribe((v) => values.push(v));
		store.error.subscribe((v) => errors.push(v));
		store.status.subscribe((v) => statuses.push(v));

		expect(values[values.length - 1]).toEqual([{ id: 1, name: 'ssr' }]);

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: false, code: 'UNAUTHORIZED', error: 'Not logged in' });

		expect(values[values.length - 1]).toEqual([{ id: 1, name: 'ssr' }]);
		expect(errors[errors.length - 1]).not.toBe(null);
		expect(errors[errors.length - 1].code).toBe('UNAUTHORIZED');
		expect(statuses[statuses.length - 1]).toBe('error');
	});

	it('clears error on successful reconnect', async () => {
		const store = __stream('err/reconnect', { merge: 'crud', key: 'id' });
		const errors = [];
		const statuses = [];
		store.error.subscribe((v) => errors.push(v));
		store.status.subscribe((v) => statuses.push(v));
		const unsub = store.subscribe(() => {});
		await flush();

		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: false, code: 'STREAM_ERROR', error: 'fail' });

		expect(errors[errors.length - 1]).not.toBe(null);
		expect(statuses[statuses.length - 1]).toBe('error');

		simulateStatus('disconnected');
		simulateStatus('open');

		expect(statuses[statuses.length - 1]).toBe('reconnecting');

		await new Promise((r) => setTimeout(r, 120));
		await flush();

		const sent2 = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent2.id, {
			ok: true, data: [{ id: 2 }], topic: 'errreconnect', merge: 'crud', key: 'id'
		});

		expect(errors[errors.length - 1]).toBe(null);
		expect(statuses[statuses.length - 1]).toBe('connected');
		unsub();
	});

	it('sets error on terminal close without replacing data', async () => {
		const store = __stream('err/terminal', { merge: 'crud', key: 'id' });
		const values = [];
		const errors = [];
		store.subscribe((v) => values.push(v));
		store.error.subscribe((v) => errors.push(v));
		await flush();

		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true, data: [{ id: 1 }], topic: 'errterminal', merge: 'crud', key: 'id'
		});

		expect(values[values.length - 1]).toEqual([{ id: 1 }]);

		simulateStatus('failed');

		expect(values[values.length - 1]).toEqual([{ id: 1 }]);
		expect(errors.filter(Boolean).map((e) => e.code)).toEqual(['CONNECTION_CLOSED']);
	});

	it('a stream loading when the connection fails shows CONNECTION_CLOSED once', async () => {
		const store = __stream('err/terminal-loading', { merge: 'crud', key: 'id' });
		const errors = [];
		store.error.subscribe((v) => errors.push(v));
		const unsub = store.subscribe(() => {});
		await flush();
		expect(sendQueuedFn).toHaveBeenCalledTimes(1);

		simulateStatus('failed');
		expect(errors.filter(Boolean).map((e) => e.code)).toEqual(['CONNECTION_CLOSED']);
		unsub();
	});

	it.each([false, true])('a reconnect scheduled before the connection fails never runs (first retry sent: %s)', async (sentRetry) => {
		vi.useFakeTimers();
		try {
			const store = __stream('err/terminal-reconnect', { merge: 'crud', key: 'id' });
			const errors = [];
			store.error.subscribe((v) => errors.push(v));
			const unsub = store.subscribe(() => {});
			await flush();
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, { ok: true, data: [{ id: 1 }], topic: 'errtermrc', merge: 'crud', key: 'id' });
			const timers = vi.getTimerCount();
			const [listener] = topicCallbacks.get('errtermrc');

			// Only a retry that reached the adapter puts the next one on a timer.
			simulateStatus('disconnected');
			simulateStatus('open');
			if (sentRetry) await flush();
			expect(sendQueuedFn).toHaveBeenCalledTimes(sentRetry ? 2 : 1);
			simulateStatus('disconnected');
			const beforeOpen = vi.getTimerCount();
			simulateStatus('open');
			expect(vi.getTimerCount()).toBe(beforeOpen + (sentRetry ? 1 : 0));
			simulateStatus('failed');
			expect(vi.getTimerCount()).toBe(timers);
			await flush();
			await vi.advanceTimersByTimeAsync(5_000);

			// A stale microtask would remove the listener before the closed
			// connection could prevent its next send.
			if (!sentRetry) expect(topicCallbacks.get('errtermrc')?.has(listener)).toBe(true);
			expect(sendQueuedFn).toHaveBeenCalledTimes(sentRetry ? 2 : 1);
			expect(errors.filter(Boolean).map((e) => e.code)).toEqual(
				sentRetry ? ['DISCONNECTED', 'CONNECTION_CLOSED'] : ['CONNECTION_CLOSED']
			);
			unsub();
		} finally {
			vi.useRealTimers();
		}
	});

	it('a stream mounted after the connection failed sends nothing', async () => {
		__rpc('warmup/terminal')('x').catch(() => {});
		await flush();
		simulateStatus('failed');
		const sends = sendQueuedFn.mock.calls.length;

		const store = __stream('err/terminal-late', { merge: 'crud', key: 'id' });
		let error = null;
		store.error.subscribe((v) => { error = v; });
		const unsub = store.subscribe(() => {});
		await flush();

		expect(error?.code).toBe('CONNECTION_CLOSED');
		expect(sendQueuedFn.mock.calls.length).toBe(sends);
		unsub();
		await flush();
		expect(sendQueuedFn.mock.calls.length).toBe(sends);
	});

	it('a stream resumed from its grace window after the connection failed shows CONNECTION_CLOSED once', async () => {
		const store = __stream('err/grace-closed', { merge: 'crud', key: 'id' });
		const errors = [];
		store.error.subscribe((v) => errors.push(v));
		let unsub = store.subscribe(() => {});
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: true, data: [{ id: 1 }], topic: 'errgrace', merge: 'crud', key: 'id' });
		unsub();
		await flush();

		simulateStatus('failed');
		unsub = store.subscribe(() => {});
		await flush();
		expect(errors.filter(Boolean).map((e) => e.code)).toEqual(['CONNECTION_CLOSED']);
		unsub();
	});

	it('a stream subscribed again from its grace window after showing the close stays failed', async () => {
		const store = __stream('err/grace-failed-state', { merge: 'crud', key: 'id' });
		const errors = [];
		store.error.subscribe((v) => errors.push(v));
		let unsub = store.subscribe(() => {});
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: true, data: [{ id: 1 }], topic: 'errgracestate', merge: 'crud', key: 'id' });
		simulateStatus('failed');
		unsub();
		await flush();

		const sends = sendQueuedFn.mock.calls.length;
		const statuses = [];
		const settledSeen = [];
		let phase;
		store.status.subscribe((v) => statuses.push(v));
		quiescent.subscribe((v) => settledSeen.push(v));
		unsub = store.subscribe(() => {});
		store.phase.subscribe((v) => { phase = v; });
		// The store mock repeats equal values; what matters is that nothing flips.
		expect(new Set(statuses)).toEqual(new Set(['error']));
		expect(phase).toBe('failed');
		expect(new Set(settledSeen)).toEqual(new Set([true]));
		await expect(store.attach()).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
		expect(errors.filter(Boolean).map((e) => e.code)).toEqual(['CONNECTION_CLOSED']);
		expect(sendQueuedFn.mock.calls.length).toBe(sends);
		unsub();
	});

	it('a stream resumed from its grace window while the connection is open loads again', async () => {
		const store = __stream('grace/normal-resume', { merge: 'crud', key: 'id' });
		let unsub = store.subscribe(() => {});
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: true, data: [{ id: 1 }], topic: 'gracenormal', merge: 'crud', key: 'id' });
		unsub();
		await flush();

		const statuses = [];
		const settledSeen = [];
		const errors = [];
		store.status.subscribe((v) => statuses.push(v));
		quiescent.subscribe((v) => settledSeen.push(v));
		store.error.subscribe((v) => errors.push(v));
		unsub = store.subscribe(() => {});
		await flush();
		expect(statuses).toContain('loading');
		expect(settledSeen).toContain(false);

		const resume = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(resume.id, { ok: true, data: [{ id: 1 }], topic: 'gracenormal', merge: 'crud', key: 'id' });
		expect(statuses[statuses.length - 1]).toBe('connected');
		expect(settledSeen[settledSeen.length - 1]).toBe(true);
		expect(errors.filter(Boolean)).toEqual([]);
		unsub();
	});

	it('a stream resumed from its grace window during an outage waits to load, without an error', async () => {
		const store = __stream('grace/outage-resume', { merge: 'crud', key: 'id' });
		let unsub = store.subscribe(() => {});
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: true, data: [{ id: 1 }], topic: 'graceoutage', merge: 'crud', key: 'id' });
		unsub();
		await flush();

		simulateStatus('disconnected');
		simulateStatus('connecting');
		const statuses = [];
		const errors = [];
		store.status.subscribe((v) => statuses.push(v));
		store.error.subscribe((v) => errors.push(v));
		unsub = store.subscribe(() => {});
		await flush();
		expect(errors.filter(Boolean)).toEqual([]);
		expect(statuses[statuses.length - 1]).toBe('loading');
		unsub();
	});

	it('a stream detached after showing the close shows it again when attached again', async () => {
		const store = __stream('err/detach-closed', { merge: 'crud', key: 'id' });
		const errors = [];
		store.error.subscribe((v) => errors.push(v));
		store.attach().catch(() => {});
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: true, data: [{ id: 1 }], topic: 'errdetachclosed', merge: 'crud', key: 'id' });
		simulateStatus('failed');
		store.detach();
		await flush();
		// The detach reset the session, error included.
		expect(errors[errors.length - 1]).toBe(null);

		const unsub = store.subscribe(() => {});
		expect(errors[errors.length - 1]?.code).toBe('CONNECTION_CLOSED');
		await expect(store.attach()).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
		unsub();
	});

	it('a stream released while loading and resumed after the close is never counted as in flight', async () => {
		const store = __stream('err/grace-loading', { merge: 'crud', key: 'id' });
		let unsub = store.subscribe(() => {});
		await flush();
		unsub();
		await flush();
		simulateStatus('failed');

		const settledSeen = [];
		quiescent.subscribe((v) => settledSeen.push(v));
		const errors = [];
		store.error.subscribe((v) => errors.push(v));
		unsub = store.subscribe(() => {});
		expect(new Set(settledSeen)).toEqual(new Set([true]));
		expect(errors.filter(Boolean).map((e) => e.code)).toEqual(['CONNECTION_CLOSED']);
		unsub();
	});

	it('a stream mounted by a status subscriber that runs before the client shows CONNECTION_CLOSED once', async () => {
		const adapter = await import('svelte-adapter-uws/client');
		/** @type {any} */
		let store = null;
		const errors = [];
		adapter.status.subscribe((s) => {
			if (s !== 'failed' || store) return;
			store = __stream('err/mounted-on-failed', { merge: 'crud', key: 'id' });
			store.error.subscribe((v) => errors.push(v));
			store.subscribe(() => {});
		});
		__rpc('warmup/order')('x').catch(() => {});
		await flush();

		simulateStatus('failed');
		await flush();
		await flush();
		expect(store).not.toBeNull();
		expect(errors.filter(Boolean).map((e) => e.code)).toEqual(['CONNECTION_CLOSED']);
	});

	it('a subscribe the server answers with CONNECTION_CLOSED on a live socket shows that error, and a later close shows its own', async () => {
		const store = __stream('err/server-closed', { merge: 'crud', key: 'id' });
		const errors = [];
		store.error.subscribe((v) => errors.push(v));
		const unsub = store.subscribe(() => {});
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: false, code: 'CONNECTION_CLOSED', error: 'WebSocket closed' });
		expect(errors.filter(Boolean).map((e) => e.message)).toEqual(['WebSocket closed']);

		simulateStatus('failed');
		expect(errors.filter(Boolean).map((e) => e.message)).toEqual(['WebSocket closed', 'Connection permanently closed']);
		unsub();
	});

	it('code reacting to the error of a stream that was loading already sees the connection closed', async () => {
		const store = __stream('err/terminal-react', { merge: 'crud', key: 'id' });
		/** @type {Promise<any>[]} */
		const calls = [];
		store.error.subscribe((e) => { if (e) calls.push(__rpc('log/error')(e.code)); });
		const unsub = store.subscribe(() => {});
		await flush();

		simulateStatus('failed');
		expect(calls).toHaveLength(1);
		await expect(calls[0]).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
		expect(sendQueuedFn.mock.calls.map((c) => c[0]).filter((f) => f.rpc === 'log/error')).toEqual([]);
		unsub();
	});

	it('loadMore after the connection failed rejects with CONNECTION_CLOSED and sends nothing', async () => {
		const store = __stream('pag/closed', { merge: 'crud', key: 'id' });
		const unsub = store.subscribe(() => {});
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true, data: [{ id: 1 }], topic: 'pag-closed', merge: 'crud', key: 'id', hasMore: true, cursor: 'c1'
		});

		simulateStatus('failed');
		const sends = sendQueuedFn.mock.calls.length;
		await expect(store.loadMore()).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
		expect(sendQueuedFn.mock.calls.length).toBe(sends);
		unsub();
	});

	it('resets error and status once the resume-grace window expires', async () => {
		vi.useFakeTimers();
		try {
			const store = __stream('err/reset', { merge: 'crud', key: 'id' });
			const errors = [];
			const statuses = [];
			store.error.subscribe((v) => errors.push(v));
			store.status.subscribe((v) => statuses.push(v));

			const unsub = store.subscribe(() => {});
			await flush();
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, { ok: false, code: 'TIMEOUT', error: 'slow' });

			expect(errors[errors.length - 1]).not.toBe(null);
			unsub();
			await flush();

			// Error/status preserved during grace
			expect(errors[errors.length - 1]).not.toBe(null);

			await vi.advanceTimersByTimeAsync(60_001);

			expect(errors[errors.length - 1]).toBe(null);
			expect(statuses[statuses.length - 1]).toBe('loading');
		} finally {
			vi.useRealTimers();
		}
	});

	it('dynamic streams expose .error and .status', async () => {
		const factory = __stream('err/dynamic', { merge: 'crud', key: 'id' }, true);
		const store = factory('org1');

		expect(store.error).toBeDefined();
		expect(typeof store.error.subscribe).toBe('function');
		expect(store.status).toBeDefined();
		expect(typeof store.status.subscribe).toBe('function');

		const errors = [];
		store.error.subscribe((v) => errors.push(v));
		expect(errors[0]).toBe(null);
	});
});

// - empty store --------------------------------------------------------------

describe('empty store', () => {
	it('is a readable that holds undefined', async () => {
		const { empty } = await import('../src/client.js');
		const values = [];
		const unsub = empty.subscribe((v) => values.push(v));
		expect(values).toEqual([undefined]);
		unsub();
	});
});

// - __rpc().with({ timeout }) ----------------------------------------------

describe('__rpc().with({ timeout })', () => {
	it.each([[300, '300ms'], [999, '999ms'], [1000, '1s'], [1250, '1.25s'], [120_000, '120s']])('reports the exact %i ms budget across transports', async (timeout, duration) => {
		vi.useFakeTimers();
		try {
			configure({ timeout });
			const rpc = __rpc('budget/direct');
			const checks = [
				[rpc(), "RPC 'budget/direct'"],
				[__binaryRpc('budget/binary')(new ArrayBuffer(4)), "Binary RPC 'budget/binary'"],
				[batch(() => [__rpc('budget/one')()]), "RPC 'budget/one'"],
				[batch(() => [__rpc('budget/two')(), __rpc('budget/three')()]), 'Batch'],
				[__upload('budget/file', { timeout })(new Uint8Array([1])), "Upload 'budget/file'"]
			].map(([promise, label]) => Promise.resolve(promise).catch(error => ({ error, label })));
			const stream = __stream('budget/stream', { timeout });
			let streamError;
			const stopError = stream.error.subscribe(error => { streamError = error; });
			const stop = stream.subscribe(() => {});
			try {
				await vi.advanceTimersByTimeAsync(timeout);
				for (const { error, label } of await Promise.all(checks)) {
					expect(error).toMatchObject({ code: 'TIMEOUT', message: label + ' timed out after ' + duration });
				}
				expect(streamError).toMatchObject({ code: 'TIMEOUT', message: "Stream 'budget/stream' timed out after " + duration });
			} finally { stop(); stopError(); }
		} finally { vi.useRealTimers(); }
	});

	it('returns the base callable when no options are provided', () => {
		const call = __rpc('t/none');
		expect(call.with({})).toBe(call);
		expect(call.with(undefined)).toBe(call);
	});

	it('returns a wrapped callable when only timeout is provided', () => {
		const call = __rpc('t/wrap');
		expect(call.with({ timeout: 60_000 })).not.toBe(call);
	});

	it('rejects with TIMEOUT after the per-call timeout fires', async () => {
		vi.useFakeTimers();
		try {
			const call = __rpc('t/fire');
			const promise = call.with({ timeout: 1000 })('payload');
			// Suppress unhandled rejection during the fake-timer advance
			promise.catch(() => {});
			expect(sendQueuedFn).toHaveBeenCalledTimes(1);

			await vi.advanceTimersByTimeAsync(1500);
			await expect(promise).rejects.toMatchObject({ code: 'TIMEOUT' });
			await expect(promise).rejects.toThrow(/timed out after 1s/);
		} finally {
			vi.useRealTimers();
		}
	});

	it('does NOT time out before the per-call timeout fires (overrides the 30s default)', async () => {
		vi.useFakeTimers();
		try {
			const call = __rpc('t/wait');
			const promise = call.with({ timeout: 60_000 })('x');

			// Advance past the 30s default but well before the 60s override
			await vi.advanceTimersByTimeAsync(35_000);

			// Resolve the call before the override timer fires
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, { ok: true, data: 'late-but-fine' });
			expect(await promise).toBe('late-but-fine');
		} finally {
			vi.useRealTimers();
		}
	});

	it('timeout-only calls do NOT dedup against the base path within a microtask', async () => {
		const call = __rpc('t/no-dedup');
		const p1 = call('x');
		const p2 = call.with({ timeout: 60_000 })('x');

		// Two distinct envelopes
		expect(sendQueuedFn).toHaveBeenCalledTimes(2);
		expect(p1).not.toBe(p2);

		const s1 = sendQueuedFn.mock.calls[0][0];
		const s2 = sendQueuedFn.mock.calls[1][0];
		simulateRpcResponse(s1.id, { ok: true, data: 'plain' });
		simulateRpcResponse(s2.id, { ok: true, data: 'timed' });
		expect(await p1).toBe('plain');
		expect(await p2).toBe('timed');
	});

	it('timeout + idempotencyKey compose: dedup by key, override timer', async () => {
		vi.useFakeTimers();
		try {
			const call = __rpc('t/compose');
			const bound = call.with({ idempotencyKey: 'k1', timeout: 90_000 });

			const p1 = bound('a');
			const p2 = bound('a');

			// Same key + same microtask -> coalesced into one envelope
			expect(sendQueuedFn).toHaveBeenCalledTimes(1);
			expect(p1).toBe(p2);

			const sent = sendQueuedFn.mock.calls[0][0];
			expect(sent.idempotencyKey).toBe('k1');

			// Past the 30s default, well before the 90s override
			await vi.advanceTimersByTimeAsync(45_000);
			simulateRpcResponse(sent.id, { ok: true, data: 'composed' });
			expect(await p1).toBe('composed');
		} finally {
			vi.useRealTimers();
		}
	});

	describe('calls with one key and different timeouts in one turn', () => {
		let call;
		beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'warn').mockImplementation(() => {}); call = __rpc('t/shared'); });
		afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
		/** Starts one call per timeout and returns their outcomes as they come in. */
		function start(...timeouts) {
			const outcomes = timeouts.map(() => 'waiting');
			timeouts.forEach((timeout, i) => call.with({ idempotencyKey: 'k', timeout })('x').then((v) => { outcomes[i] = v; }, (e) => { outcomes[i] = e.code + ': ' + e.message; }));
			return outcomes;
		}
		const late = (ms) => "TIMEOUT: RPC 't/shared' timed out after " + ms + 'ms';

		it.each([[10, 120], [120, 10]])('send one request and wait %i and %i ms for it', async (first, second) => {
			const outcomes = start(first, second);
			expect(sendQueuedFn).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(10);
			expect(outcomes).toEqual([first, second].map((ms) => ms === 10 ? late(10) : 'waiting'));
			await vi.advanceTimersByTimeAsync(25);
			simulateRpcResponse(sendQueuedFn.mock.calls[0][0].id, { ok: true, data: 'answer' });
			await vi.advanceTimersByTimeAsync(200);
			expect(outcomes).toEqual([first, second].map((ms) => ms === 10 ? late(10) : 'answer'));
			expect(vi.getTimerCount()).toBe(0);
		});

		it('give the request up with the last of them', async () => {
			configure({ rpc: { maxPending: 1 } });
			const outcomes = start(30, 10, 20, 30);
			await vi.advanceTimersByTimeAsync(20);
			expect(outcomes).toEqual(['waiting', late(10), late(20), 'waiting']);
			await expect(call.fresh('y')).rejects.toMatchObject({ code: 'OVERLOADED' });
			await vi.advanceTimersByTimeAsync(10);
			expect(outcomes).toEqual([late(30), late(10), late(20), late(30)]);
			call.fresh('y').catch(() => {});
			expect(sendQueuedFn).toHaveBeenCalledTimes(2);
			simulateRpcResponse(sendQueuedFn.mock.calls[0][0].id, { ok: true, data: 'too late' });
			await vi.advanceTimersByTimeAsync(0);
			expect(outcomes[0]).toBe(late(30));
		});

		it('all end with a refusal or a lost connection', async () => {
			const refused = start(10, 120);
			simulateRpcResponse(sendQueuedFn.mock.calls[0][0].id, { ok: false, code: 'CONFLICT', error: 'moved' });
			await vi.advanceTimersByTimeAsync(0);
			expect(refused).toEqual(['CONFLICT: moved', 'CONFLICT: moved']);
			const lost = start(10, 120);
			simulateStatus('disconnected');
			await vi.advanceTimersByTimeAsync(0);
			expect(lost).toEqual(Array(2).fill('DISCONNECTED: WebSocket connection lost'));
			expect(vi.getTimerCount()).toBe(0);
		});

		it('all get the answer, however many they are', async () => {
			configure({ rpc: { maxPending: 1 } });
			const calls = Array.from({ length: 12_000 }, (_, i) => call.with({ idempotencyKey: 'k', timeout: 5_000 + i })('x'));
			expect(sendQueuedFn).toHaveBeenCalledTimes(1);
			simulateRpcResponse(sendQueuedFn.mock.calls[0][0].id, { ok: true, data: 'answer' });
			expect(new Set(await Promise.all(calls))).toEqual(new Set(['answer']));
			expect(vi.getTimerCount()).toBe(0);
			const refused = Array.from({ length: 12_000 }, (_, i) => call.with({ idempotencyKey: 'r', timeout: 5_000 + i })('x').catch((e) => e.code));
			simulateRpcResponse(sendQueuedFn.mock.calls[1][0].id, { ok: false, code: 'CONFLICT', error: 'moved' });
			expect(new Set(await Promise.all(refused))).toEqual(new Set(['CONFLICT']));
		});

		it('share one promise and one timer for each timeout', () => {
			const calls = Array.from({ length: 300 }, (_, i) => call.with({ idempotencyKey: 'k', timeout: 1_000 + i % 3 })('x'));
			calls.forEach((promise) => promise.catch(() => {}));
			expect(new Set(calls).size).toBe(3);
			expect(vi.getTimerCount()).toBe(3);
		});

		it('tell a device that slept from a late answer, each by its own timeout', async () => {
			const outcomes = start(1000, 60_000);
			vi.setSystemTime(Date.now() + 100_000);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(outcomes).toEqual(['DISCONNECTED: Connection interrupted (device sleep)', "TIMEOUT: RPC 't/shared' timed out after 60s"]);
		});

		it('share one promise when the timeouts are the same', () => {
			const bound = call.with({ idempotencyKey: 'k', timeout: 50 });
			const defaults = call.with({ idempotencyKey: 'j' });
			expect(bound('x')).toBe(call.with({ idempotencyKey: 'k', timeout: 50 })('x'));
			expect(defaults('x')).toBe(call.with({ idempotencyKey: 'j', timeout: 30_000 })('x'));
			expect(sendQueuedFn).toHaveBeenCalledTimes(2);
			for (const [frame] of sendQueuedFn.mock.calls) simulateRpcResponse(frame.id, { ok: true, data: 'ok' });
		});
	});

	it('per-call timeout is ignored inside batch() (batch-level timer governs)', async () => {
		const a = __rpc('t/b1');
		const b = __rpc('t/b2');

		const result = batch(() => [
			a.with({ timeout: 60_000 })('x'),
			b('y')
		]);

		expect(sendQueuedFn).toHaveBeenCalledTimes(1);
		const sent = sendQueuedFn.mock.calls[0][0];
		expect(Array.isArray(sent.batch)).toBe(true);
		// timeout is NOT carried in the wire envelope (per-call timeout is
		// a client-side timer concern, not a server protocol field)
		expect('timeout' in sent.batch[0]).toBe(false);

		simulateRpcResponse(sent.batch[0].id, { ok: true, data: 'A' });
		simulateRpcResponse(sent.batch[1].id, { ok: true, data: 'B' });
		expect(await result).toEqual(['A', 'B']);
	});
});

// - refreshed event (stream staleness watchdog reload) ----------------------

describe('refreshed event', () => {
	it('replaces crud state with the new array and rebuilds the index', async () => {
		const store = __stream('items/list', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }],
			topic: 'items',
			merge: 'crud',
			key: 'id'
		});

		simulateTopicMessage('items', {
			event: 'refreshed',
			data: [{ id: 3, name: 'C' }, { id: 4, name: 'D' }]
		});

		const lastValue = values[values.length - 1];
		expect(lastValue).toEqual([{ id: 3, name: 'C' }, { id: 4, name: 'D' }]);

		// After refresh, the index is rebuilt for the new keys - a follow-up
		// updated event for an item from the refreshed set finds its slot.
		simulateTopicMessage('items', {
			event: 'updated',
			data: { id: 3, name: 'C-updated' }
		});

		const final = values[values.length - 1];
		expect(final).toEqual([{ id: 3, name: 'C-updated' }, { id: 4, name: 'D' }]);

		unsub();
	});

	it('replaces set state with the new value', async () => {
		const store = __stream('config/current', { merge: 'set' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: { theme: 'light', density: 'comfy' },
			topic: 'config',
			merge: 'set'
		});

		simulateTopicMessage('config', {
			event: 'refreshed',
			data: { theme: 'dark', density: 'compact', accent: 'blue' }
		});

		const lastValue = values[values.length - 1];
		expect(lastValue).toEqual({ theme: 'dark', density: 'compact', accent: 'blue' });

		unsub();
	});

	it('replaces latest state with the new array', async () => {
		const store = __stream('events/recent', { merge: 'latest' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ ts: 1, msg: 'a' }, { ts: 2, msg: 'b' }],
			topic: 'events',
			merge: 'latest'
		});

		simulateTopicMessage('events', {
			event: 'refreshed',
			data: [{ ts: 10, msg: 'x' }]
		});

		const lastValue = values[values.length - 1];
		expect(lastValue).toEqual([{ ts: 10, msg: 'x' }]);

		unsub();
	});

	it('replaces presence state and rebuilds the index', async () => {
		const store = __stream('room/presence', { merge: 'presence', key: 'key' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ key: 'u1', name: 'Alice' }],
			topic: 'room/presence',
			merge: 'presence',
			key: 'key'
		});

		simulateTopicMessage('room/presence', {
			event: 'refreshed',
			data: [{ key: 'u2', name: 'Bob' }, { key: 'u3', name: 'Carol' }]
		});

		const lastValue = values[values.length - 1];
		expect(lastValue).toEqual([{ key: 'u2', name: 'Bob' }, { key: 'u3', name: 'Carol' }]);

		// Index is rebuilt - a follow-up leave for one of the refreshed keys
		// removes it correctly.
		simulateTopicMessage('room/presence', {
			event: 'leave',
			data: { key: 'u2', name: 'Bob' }
		});

		const final = values[values.length - 1];
		expect(final).toEqual([{ key: 'u3', name: 'Carol' }]);

		unsub();
	});

	it('clears optimistic-key tracking on refresh', async () => {
		const store = __stream('todos/list', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));

		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ id: 1, title: 'a' }],
			topic: 'todos',
			merge: 'crud',
			key: 'id'
		});

		// Apply an optimistic placeholder for the server row to replace.
		store.optimistic('created', { id: 'temp-x', title: 'pending' });

		// Refresh arrives - server's authoritative state replaces everything,
		// and the optimistic-key tracking is cleared.
		simulateTopicMessage('todos', {
			event: 'refreshed',
			data: [{ id: 1, title: 'a' }, { id: 2, title: 'b' }]
		});

		const lastValue = values[values.length - 1];
		expect(lastValue).toEqual([{ id: 1, title: 'a' }, { id: 2, title: 'b' }]);
		// Optimistic was wiped - the temp-x placeholder is gone, no stale dedup state.

		unsub();
	});
});

// - onPush -------------------------------------------------------------------

describe('onPush()', () => {
	it('registers a handler that runs on incoming request frames', async () => {
		const handler = vi.fn().mockReturnValue('reply');
		onPush('event-a', handler);

		expect(onRequestHandler).toBeTypeOf('function');
		const reply = await onRequestHandler('event-a', { x: 1 });
		expect(handler).toHaveBeenCalledWith({ x: 1 });
		expect(reply).toBe('reply');
	});

	it('multiplexes multiple events over a single onRequest subscription', async () => {
		onPush('event-a', () => 'a');
		onPush('event-b', () => 'b');

		// Only one dispatcher subscribed despite two registrations
		expect(onRequestUnsubs.size).toBe(1);

		expect(await onRequestHandler('event-a', null)).toBe('a');
		expect(await onRequestHandler('event-b', null)).toBe('b');
	});

	it('replaces handler when same event re-registered', async () => {
		onPush('e', () => 'first');
		onPush('e', () => 'second');
		expect(await onRequestHandler('e', null)).toBe('second');
	});

	it('returned unsubscribe removes only its own handler', async () => {
		const offFirst = onPush('e', () => 'first');
		onPush('e', () => 'second');
		offFirst(); // no-op since the registered handler is no longer the first
		expect(await onRequestHandler('e', null)).toBe('second');
	});

	it('rejects on the server side when event has no handler registered', async () => {
		onPush('known', () => 'ok'); // ensures dispatcher is attached
		await expect(onRequestHandler('unknown', null)).rejects.toThrow(/no push handler/);
	});

	it('handler errors propagate to the server', async () => {
		onPush('e', async () => { throw new Error('boom'); });
		await expect(onRequestHandler('e', null)).rejects.toThrow('boom');
	});

	it('async handlers resolve through to the reply', async () => {
		onPush('e', async (data) => {
			await new Promise((r) => setTimeout(r, 1));
			return data.x * 2;
		});
		await expect(onRequestHandler('e', { x: 21 })).resolves.toBe(42);
	});

	it('detaches the adapter dispatcher when the last handler is removed', () => {
		const off = onPush('e', () => 'ok');
		expect(onRequestUnsubs.size).toBe(1);
		off();
		expect(onRequestUnsubs.size).toBe(0);
	});

	it('does not detach while other handlers remain', () => {
		const offA = onPush('a', () => 'a');
		onPush('b', () => 'b');
		offA();
		expect(onRequestUnsubs.size).toBe(1);
	});

	it('rejects malformed args', () => {
		expect(() => onPush('', () => {})).toThrow(/event/);
		expect(() => onPush(/** @type {any} */ (null), () => {})).toThrow(/event/);
		expect(() => onPush('e', /** @type {any} */ (null))).toThrow(/handler/);
		expect(() => onPush('e', /** @type {any} */ ('not-fn'))).toThrow(/handler/);
	});
});

// - __stream() Svelte 5 .rune() helper ---------------------------------------

describe('__stream() rune()', () => {
	async function setupStream() {
		const store = __stream('rune/items', { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }],
			topic: 'rune-items',
			merge: 'crud',
			key: 'id'
		});
		return { store, values, unsub };
	}

	it('returns an object with a current getter', async () => {
		const { store, unsub } = await setupStream();
		const r = store.rune();
		expect(typeof r).toBe('object');
		expect('current' in r).toBe(true);
		unsub();
	});

	it('current reflects the latest store value', async () => {
		const { store, unsub } = await setupStream();
		const r = store.rune();
		expect(r.current).toEqual([{ id: 1, name: 'A' }, { id: 2, name: 'B' }]);
		unsub();
	});

	it('current updates when the store updates', async () => {
		const { store, unsub } = await setupStream();
		const r = store.rune();
		simulateTopicMessage('rune-items', { event: 'created', data: { id: 3, name: 'C' } });
		expect(r.current).toEqual([
			{ id: 1, name: 'A' },
			{ id: 2, name: 'B' },
			{ id: 3, name: 'C' }
		]);
		unsub();
	});

	it('keeps cached current and the rune alias under Svelte 4', async () => {
		// Re-mock svelte/store WITHOUT fromStore to simulate Svelte 4.
		vi.resetModules();
		vi.doMock('svelte-adapter-uws/client', () => ({
			connect: connectFn,
			setTopicManaged: () => {},
			on: (topic) => ({
				subscribe: (fn) => {
					let fns = topicCallbacks.get(topic);
					if (!fns) { fns = new Set(); topicCallbacks.set(topic, fns); }
					fns.add(fn);
					return () => {
						fns.delete(fn);
						if (fns.size === 0) topicCallbacks.delete(topic);
					};
				}
			}),
			onDerived: () => ({ subscribe: () => () => {} }),
			status: { subscribe: (fn) => { fn('open'); return () => {}; } },
			failure: { subscribe: (fn) => { fn(null); return () => {}; } },
			denials: { subscribe: (fn) => { fn(null); return () => {}; } },
			onRequest: () => () => {}
		}));
		vi.doMock('svelte/store', () => ({
			writable: (initial) => {
				let value = initial;
				const subs = new Set();
				return {
					set(v) { value = v; for (const fn of subs) fn(v); },
					subscribe(fn) { subs.add(fn); fn(value); return () => subs.delete(fn); }
				};
			},
			readable: (initial) => ({
				subscribe(fn) { fn(initial); return () => {}; }
			}),
			// Explicit undefined - real Svelte 4 omits the export entirely;
			// vitest's strict mock factory requires us to declare it.
			fromStore: undefined
		}));
		const mod = await import('../src/client.js');
		const s = mod.__stream('rune-v4/items', { merge: 'crud', key: 'id' });
		const u = s.subscribe(() => {});
		expect(s.rune()).toBe(s);
		s.hydrate([{ id: 1 }]);
		expect(s.current).toEqual([{ id: 1 }]);
		u();
	});
});

// - stream .phase + attach()/detach() (per-subscription lifecycle) ------------

describe('stream .phase and attach()/detach()', () => {
	it('walks initialized -> attaching -> attached on the first subscribe', async () => {
		const store = __stream('phase/ok', { merge: 'crud', key: 'id' });
		const phases = [];
		store.phase.subscribe((p) => phases.push(p));
		expect(phases).toEqual(['initialized']);

		const unsub = store.subscribe(() => {});
		await flush();
		expect(phases[phases.length - 1]).toBe('attaching');

		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'phase-ok', merge: 'crud', key: 'id' });
		expect(phases[phases.length - 1]).toBe('attached');
		unsub();
	});

	it('enters failed on a rejected subscribe', async () => {
		const store = __stream('phase/fail', { merge: 'crud', key: 'id' });
		const phases = [];
		store.phase.subscribe((p) => phases.push(p));
		const unsub = store.subscribe(() => {});
		await flush();

		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: false, code: 'FORBIDDEN', error: 'no' });
		expect(phases[phases.length - 1]).toBe('failed');
		unsub();
	});

	it('attach() holds the subscription with no UI subscriber and resolves on attached', async () => {
		const store = __stream('phase/attach', { merge: 'crud', key: 'id' });
		const p = store.attach();
		await flush();

		// The internal retain drove a real subscribe envelope.
		const sent = sendQueuedFn.mock.calls[0][0];
		expect(sent.rpc).toBe('phase/attach');
		simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'phase-attach', merge: 'crud', key: 'id' });

		await expect(p).resolves.toBeUndefined();
		// Idempotent: an attached stream resolves immediately.
		await expect(store.attach()).resolves.toBeUndefined();
		store.detach();
	});

	it('settles every pending attach when detached and can attach again', async () => {
		const store = __stream('phase/cancel', { merge: 'crud', key: 'id' });
		const pending = Promise.allSettled([store.attach(), store.attach()]);
		await flush();
		store.detach();
		expect((await pending).map(result => result.reason.code)).toEqual(['CANCELLED', 'CANCELLED']);
		const retry = store.attach();
		await flush();
		const sent = sendQueuedFn.mock.calls.at(-1)[0];
		simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'phase-cancel', merge: 'crud', key: 'id' });
		await expect(retry).resolves.toBeUndefined();
		store.detach();
	});

	it('attach() rejects when the subscribe fails', async () => {
		const store = __stream('phase/attachfail', { merge: 'crud', key: 'id' });
		const p = store.attach();
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: false, code: 'FORBIDDEN', error: 'denied' });
		await expect(p).rejects.toMatchObject({ code: 'FORBIDDEN' });
		store.detach();
	});

	it('detach() emits exactly attached -> detached, never a transient initialized', async () => {
		const store = __stream('phase/chain', { merge: 'crud', key: 'id' });
		const phases = [];
		store.phase.subscribe((p) => phases.push(p));
		const attached = store.attach();
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'phase-chain', merge: 'crud', key: 'id' });
		await attached;
		expect(phases).toEqual(['initialized', 'attaching', 'attached']);
		store.detach();
		await flush();
		await flush();
		expect(phases).toEqual(['initialized', 'attaching', 'attached', 'detached']);
	});

	it('detach() tears down immediately (no resume grace) and rests detached', async () => {
		const store = __stream('phase/detach', { merge: 'crud', key: 'id' });
		const phases = [];
		store.phase.subscribe((p) => phases.push(p));

		const p = store.attach();
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: true, data: [{ id: 1 }], topic: 'phase-detach', merge: 'crud', key: 'id' });
		await p;

		store.detach();
		await flush();
		expect(phases[phases.length - 1]).toBe('detached');

		// No grace retention: the session reset already ran, so a fresh
		// attach() cold-starts a brand-new subscribe envelope.
		const callsBefore = sendQueuedFn.mock.calls.length;
		const p2 = store.attach();
		await flush();
		expect(sendQueuedFn.mock.calls.length).toBe(callsBefore + 1);
		const sent2 = sendQueuedFn.mock.calls[callsBefore][0];
		simulateRpcResponse(sent2.id, { ok: true, data: [], topic: 'phase-detach', merge: 'crud', key: 'id' });
		await expect(p2).resolves.toBeUndefined();
		store.detach();
	});

	it('the resume-grace expiry rests detached and never re-emits initialized', async () => {
		vi.useFakeTimers();
		try {
			configure({ resumeGraceMs: 5_000 });
			const store = __stream('phase/gracerest', { merge: 'crud', key: 'id' });
			const phases = [];
			const phaseUnsub = store.phase.subscribe((p) => phases.push(p));
			const unsub = store.subscribe(() => {});
			await flush();
			const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
			simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'phase-gracerest', merge: 'crud', key: 'id' });
			await flush();

			unsub();
			await flush();
			await vi.advanceTimersByTimeAsync(6_000);

			// The store instance is cached and outlives its own session reset,
			// so a cold-started store depends on the release value.
			expect(phases).toEqual(['initialized', 'attaching', 'attached', 'detached']);
			phaseUnsub();
		} finally {
			vi.useRealTimers();
		}
	});

	it('a denial inside the resume-grace window does not leave the phase failed once the reset clears the error', async () => {
		vi.useFakeTimers();
		try {
			configure({ resumeGraceMs: 5_000 });
			const store = __stream('phase/gracefail', { merge: 'crud', key: 'id' });
			const phases = [];
			const phaseUnsub = store.phase.subscribe((p) => phases.push(p));
			const errors = [];
			const errorUnsub = store.error.subscribe((v) => errors.push(v));
			const unsub = store.subscribe(() => {});
			await flush();
			const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
			simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'phase-gracefail', merge: 'crud', key: 'id' });
			await flush();

			// Releasing into the grace window keeps the topic's error setter
			// registered, so a denial for the topic still lands here.
			unsub();
			await flush();
			expect(phases[phases.length - 1]).toBe('detached');

			simulateDenial({ topic: 'phase-gracefail', reason: 'FORBIDDEN', ref: 1 });
			expect(phases[phases.length - 1]).toBe('failed');
			expect(errors[errors.length - 1]).toBeInstanceOf(RpcError);

			// Grace expires: the error is cleared, so the phase that tracks it
			// cannot outlive it.
			await vi.advanceTimersByTimeAsync(6_000);
			expect(errors[errors.length - 1]).toBeNull();
			expect(phases[phases.length - 1]).toBe('detached');
			phaseUnsub();
			errorUnsub();
		} finally {
			vi.useRealTimers();
		}
	});

	it('detach() with live UI subscribers only drops the retain (stream stays attached)', async () => {
		const store = __stream('phase/uistay', { merge: 'crud', key: 'id' });
		const unsub = store.subscribe(() => {});
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: true, data: [], topic: 'phase-uistay', merge: 'crud', key: 'id' });
		await store.attach(); // adds the retain beside the UI subscriber

		store.detach();
		await flush();
		const phases = [];
		store.phase.subscribe((p) => phases.push(p));
		expect(phases[0]).toBe('attached');
		unsub();
	});
});

// - createReactiveStream (first-class Svelte 5 primitive) ---------------------

describe('createReactiveStream()', () => {
	it('wraps a store into a { current } handle that tracks updates', async () => {
		const { createReactiveStream } = await import('../src/client.js');
		let set;
		const store = {
			subscribe(fn) { set = fn; fn('a'); return () => {}; }
		};
		const r = createReactiveStream(store);
		expect(r.current).toBe('a');
		set('b');
		expect(r.current).toBe('b');
	});

	it('accepts a bare subscribe function', async () => {
		const { createReactiveStream } = await import('../src/client.js');
		const r = createReactiveStream((fn) => { fn(42); return () => {}; });
		expect(r.current).toBe(42);
	});

	it('rejects a source without a subscribe contract', async () => {
		const { createReactiveStream } = await import('../src/client.js');
		expect(() => createReactiveStream({})).toThrow(/store .* or a subscribe function/);
		expect(() => createReactiveStream(null)).toThrow();
	});

	it('is the primitive .rune() delegates to (same handle shape)', async () => {
		const store = __stream('crs/items', { merge: 'crud', key: 'id' });
		const unsub = store.subscribe(() => {});
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: true, data: [{ id: 1 }], topic: 'crs-items', merge: 'crud', key: 'id' });

		const { createReactiveStream } = await import('../src/client.js');
		const viaPrimitive = createReactiveStream(store);
		const viaRune = store.rune();
		expect(viaPrimitive.current).toEqual(viaRune.current);
		unsub();
	});
});

// - __stream() .map() projection helper --------------------------------------

describe('__stream() map()', () => {
	async function setupStream() {
		const store = __stream('map/items', { merge: 'crud', key: 'id' });
		const unsub = store.subscribe(() => {});
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }],
			topic: 'map-items',
			merge: 'crud',
			key: 'id'
		});
		return { store, unsub };
	}

	it('returns an object with subscribe, rune, and map', async () => {
		const { store, unsub } = await setupStream();
		const mapped = store.map((t) => t.name);
		expect(typeof mapped.subscribe).toBe('function');
		expect(typeof mapped.rune).toBe('function');
		expect(typeof mapped.map).toBe('function');
		unsub();
	});

	it('projects each array item through fn', async () => {
		const { store, unsub } = await setupStream();
		const mapped = store.map((t) => t.name);
		const seen = [];
		const u = mapped.subscribe((v) => seen.push(v));
		expect(seen[seen.length - 1]).toEqual(['A', 'B']);
		u();
		unsub();
	});

	it('updates when the source array updates', async () => {
		const { store, unsub } = await setupStream();
		const mapped = store.map((t) => t.name);
		const seen = [];
		const u = mapped.subscribe((v) => seen.push(v));
		simulateTopicMessage('map-items', { event: 'created', data: { id: 3, name: 'C' } });
		expect(seen[seen.length - 1]).toEqual(['A', 'B', 'C']);
		u();
		unsub();
	});

	it('emits [] for null source', async () => {
		const store = __stream('map/null', { merge: 'set' });
		const subUnsub = store.subscribe(() => {});
		await flush();
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, {
			ok: true,
			data: null,
			topic: 'map-null',
			merge: 'set'
		});
		const mapped = store.map((/** @type {any} */ x) => x);
		const seen = [];
		const u = mapped.subscribe((v) => seen.push(v));
		expect(seen[seen.length - 1]).toEqual([]);
		u();
		subUnsub();
	});

	it('emits [] and warns for non-array source in dev', async () => {
		const prev = process.env.NODE_ENV;
		process.env.NODE_ENV = 'development';
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const store = __stream('map/obj', { merge: 'set' });
			const subUnsub = store.subscribe(() => {});
			await flush();
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, {
				ok: true,
				data: { count: 5 },
				topic: 'map-obj',
				merge: 'set'
			});
			const mapped = store.map((/** @type {any} */ x) => x);
			const seen = [];
			const u = mapped.subscribe((v) => seen.push(v));
			expect(seen[seen.length - 1]).toEqual([]);
			expect(warn).toHaveBeenCalledWith(expect.stringContaining('.map() expects an array source'));
			u();
			subUnsub();
		} finally {
			warn.mockRestore();
			process.env.NODE_ENV = prev;
		}
	});

	it('chains via .map(g) preserving the same shape', async () => {
		const { store, unsub } = await setupStream();
		const lengths = store.map((t) => t.name).map((s) => s.length);
		expect(typeof lengths.rune).toBe('function');
		const seen = [];
		const u = lengths.subscribe((v) => seen.push(v));
		expect(seen[seen.length - 1]).toEqual([1, 1]);
		u();
		unsub();
	});

	it('rune() on a mapped store returns reactive { current }', async () => {
		const { store, unsub } = await setupStream();
		const ids = store.map((t) => t.id);
		const r = ids.rune();
		expect(r.current).toEqual([1, 2]);
		simulateTopicMessage('map-items', { event: 'created', data: { id: 3, name: 'C' } });
		expect(r.current).toEqual([1, 2, 3]);
		unsub();
	});

	it('validates fn is a function', async () => {
		const { store, unsub } = await setupStream();
		expect(() => store.map(/** @type {any} */ (null))).toThrow(/fn must be a function/);
		expect(() => store.map(/** @type {any} */ ('not-fn'))).toThrow(/fn must be a function/);
		unsub();
	});

	it('subscribes the source lazily on first consumer and unsubscribes on last', async () => {
		const { store, unsub } = await setupStream();
		const mapped = store.map((t) => t.id);
		// Track source subscriber count via an indirect signal: a publish
		// before any mapped consumer should not be projected anywhere.
		// Subscribe two consumers, then drop both; verify the mapped store
		// emits nothing further until a new consumer arrives.
		const seenA = [];
		const seenB = [];
		const ua = mapped.subscribe((v) => seenA.push(v));
		const ub = mapped.subscribe((v) => seenB.push(v));
		expect(seenA[seenA.length - 1]).toEqual([1, 2]);
		expect(seenB[seenB.length - 1]).toEqual([1, 2]);
		ua();
		ub();
		// After both unsubscribe, a new subscriber should still see the
		// current value (re-activation works).
		const seenC = [];
		const uc = mapped.subscribe((v) => seenC.push(v));
		expect(seenC[seenC.length - 1]).toEqual([1, 2]);
		uc();
		unsub();
	});
});

// - Capacity caps ------------------------------------------------------------

describe('MAX_OPTIMISTIC_QUEUE_DEPTH (REJECT)', () => {
	async function setupCrudStream(path, topic, initial = []) {
		const store = __stream(path, { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await new Promise((r) => queueMicrotask(r));
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: initial, topic, merge: 'crud', key: 'id' });
		return { store, values, unsub, topic };
	}

	it('exposes the documented default', () => {
		expect(MAX_OPTIMISTIC_QUEUE_DEPTH).toBe(1_000);
	});

	it('throws synchronously when the in-flight queue depth exceeds the cap', async () => {
		_setCapsForTest({ optimisticQueueDepth: 3 });
		const ctx = await setupCrudStream('mut/cap', 'mut-cap');

		// Fire 3 in-flight mutates that will not settle (no asyncOp resolution).
		const promises = [];
		for (let i = 0; i < 3; i++) {
			promises.push(
				ctx.store.mutate(
					() => new Promise(() => {}),
					{ event: 'created', data: { id: 't' + i, name: 'T' + i } }
				)
			);
		}

		// 4th mutate exceeds the cap and rejects synchronously (returned
		// Promise rejects rather than throws because mutate is async).
		await expect(
			ctx.store.mutate(
				() => new Promise(() => {}),
				{ event: 'created', data: { id: 't4', name: 'T4' } }
			)
		).rejects.toThrow(/MAX_OPTIMISTIC_QUEUE_DEPTH=3/);

		ctx.unsub();
	});

	it('allows a new mutate after a settled one drains the queue', async () => {
		_setCapsForTest({ optimisticQueueDepth: 2 });
		const ctx = await setupCrudStream('mut/drain', 'mut-drain');

		let resolveOp;
		const op = ctx.store.mutate(
			() => new Promise((r) => { resolveOp = r; }),
			{ event: 'created', data: { id: 't1', name: 'T1' } }
		);
		const op2 = ctx.store.mutate(
			() => new Promise(() => {}),
			{ event: 'created', data: { id: 't2', name: 'T2' } }
		);
		// Cap is 2; a 3rd would reject.
		await expect(
			ctx.store.mutate(() => new Promise(() => {}), { event: 'created', data: { id: 't3' } })
		).rejects.toThrow(/MAX_OPTIMISTIC_QUEUE_DEPTH/);

		// Settle the first one to drain a slot.
		resolveOp({ id: 't1', name: 'T1', confirmed: true });
		await op;

		// Now a new mutate is admitted (queue had 2, one settled, slot free).
		const op4 = ctx.store.mutate(
			() => Promise.resolve({ id: 't4' }),
			{ event: 'created', data: { id: 't4', name: 'T4' } }
		);
		await expect(op4).resolves.toEqual({ id: 't4' });

		ctx.unsub();
	});
});

// - Production assertions (client) -------------------------------------------

describe('assert() helper (client)', () => {
	let errSpy;

	beforeEach(() => {
		_resetAssertCounters();
		errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	});

	afterEach(() => {
		errSpy.mockRestore();
		_resetAssertCounters();
	});

	it('returns silently when condition is true', () => {
		assert(true, 'realtime/test.cat-x');
		expect(getAssertionCounters().get('realtime/test.cat-x')).toBeUndefined();
		expect(errSpy).not.toHaveBeenCalled();
	});

	it('throws in test mode and increments counter on violation', () => {
		expect(() => assert(false, 'realtime/test.cat-y', { v: 2 })).toThrow(/realtime\/test\.cat-y/);
		expect(getAssertionCounters().get('realtime/test.cat-y')).toBe(1);
		const logged = errSpy.mock.calls[0][0];
		expect(logged).toMatch(/^\[lantean\/diagnostic source=svelte-realtime component=runtime\.assertion event=invariant\.violated severity=warn\]/);
		const record = JSON.parse(logged.slice(logged.indexOf('{')));
		expect(record).toMatchObject({
			source: 'svelte-realtime',
			component: 'runtime.assertion',
			event: 'invariant.violated',
			severity: 'warn',
			attributes: { category: 'realtime/test.cat-y', context: { v: 2 } }
		});
	});

	it('counter accumulates across violations per category', () => {
		try { assert(false, 'realtime/test.cat-z'); } catch {}
		try { assert(false, 'realtime/test.cat-z'); } catch {}
		expect(getAssertionCounters().get('realtime/test.cat-z')).toBe(2);
	});
});


describe('stream snapshots during optimistic mutation', () => {
	it.each(['full', 'delta', 'replay', 'unchanged'])('replays attach-window events over a %s response while a mutation is pending', async (mode) => {
		const store = __stream('snapshots/buffer/' + mode, { merge: 'crud', key: 'id' });
		const values = [];
		const unsub = store.subscribe((value) => values.push(value));
		await flush();
		const first = sendQueuedFn.mock.calls.at(-1)[0];
		const topic = 'snapshots-buffer-' + mode;
		simulateRpcResponse(first.id, { ok: true, data: [{ id: 1 }], topic, merge: 'crud', key: 'id' });
		let settle;
		const pending = store.mutate(() => new Promise((resolve) => { settle = resolve; }), { event: 'created', data: { id: 3 } });
		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((resolve) => setTimeout(resolve, 250));
		const reconnect = sendQueuedFn.mock.calls.at(-1)[0];
		simulateRpcResponse(reconnect.id, { attach: true, topic });
		simulateTopicMessage(topic, { event: 'created', data: { id: 4 } });
		const response = { ok: true, topic, merge: 'crud', key: 'id', data: [{ id: 2 }] };
		if (mode === 'delta') response.delta = true;
		if (mode === 'replay') { response.replay = true; response.data = [{ event: 'created', data: { id: 2 } }]; }
		if (mode === 'unchanged') response.unchanged = true;
		simulateRpcResponse(reconnect.id, response);
		const expected = mode === 'full' ? [2, 4, 3] : mode === 'unchanged' ? [1, 4, 3] : [1, 2, 4, 3];
		expect(values.at(-1).map((row) => row.id)).toEqual(expected);
		settle();
		await pending;
		expect(values.at(-1).map((row) => row.id)).toEqual(expected);
		unsub();
	});

	it.each(['crud', 'set'])('reconnect preserves the snapshot after a %s mutation settles', async (merge) => {
		const initial = merge === 'crud' ? [{ id: 1, name: 'Old' }] : { count: 1 };
		const fresh = merge === 'crud' ? [{ id: 2, name: 'Fresh' }] : { count: 10 };
		const change = merge === 'crud'
			? (rows) => [...rows, { id: 3, name: 'Local' }]
			: (value) => ({ count: value.count + 1 });
		const expected = merge === 'crud' ? [...fresh, { id: 3, name: 'Local' }] : { count: 11 };
		const store = __stream('snapshots/' + merge, { merge, key: 'id' });
		const values = [];
		const unsub = store.subscribe((value) => values.push(value));
		await flush();
		const first = sendQueuedFn.mock.calls.at(-1)[0];
		simulateRpcResponse(first.id, { ok: true, data: initial, topic: 'snapshots-' + merge, merge, key: 'id' });
		let settle;
		const pending = store.mutate(() => new Promise((resolve) => { settle = resolve; }), change);
		simulateStatus('disconnected');
		simulateStatus('open');
		await new Promise((resolve) => setTimeout(resolve, 250));
		const reconnect = sendQueuedFn.mock.calls.at(-1)[0];
		expect(reconnect.id).not.toBe(first.id);
		simulateRpcResponse(reconnect.id, { ok: true, data: fresh, topic: 'snapshots-' + merge, merge, key: 'id' });
		expect(values.at(-1)).toEqual(expected);
		settle();
		await pending;
		expect(values.at(-1)).toEqual(expected);
		unsub();
	});

	it('a non-array page updates server state while a mutation is pending', async () => {
		const store = __stream('snapshots/page', { merge: 'set' });
		const values = [];
		const unsub = store.subscribe((value) => values.push(value));
		await flush();
		const first = sendQueuedFn.mock.calls.at(-1)[0];
		simulateRpcResponse(first.id, { ok: true, data: { count: 1 }, topic: 'snapshots-page', merge: 'set', cursor: 'next', hasMore: true });
		let settle;
		const pending = store.mutate(() => new Promise((resolve) => { settle = resolve; }), (value) => ({ count: value.count + 1 }));
		const more = store.loadMore();
		const page = sendQueuedFn.mock.calls.at(-1)[0];
		simulateRpcResponse(page.id, { ok: true, data: { count: 10 }, hasMore: false });
		await more;
		expect(values.at(-1)).toEqual({ count: 11 });
		settle();
		await pending;
		expect(values.at(-1)).toEqual({ count: 11 });
		unsub();
	});
});

describe('DevTools connection metadata', () => {
 it('observes the bound connection without retaining external failure text', () => {
  expect(__devtools.connection.state).toBe('idle');
  const stop = failure.subscribe(() => {});
  expect(__devtools.connection.state).toBe('open');
  simulateFailure({ kind: 'ws-close', class: 'TERMINAL', code: 4401, reason: 'private session detail', diagnosticReason: 'private session detail' });
  simulateStatus('failed');
  expect(__devtools.connection).toMatchObject({ state: 'failed', failure: { kind: 'ws-close', class: 'TERMINAL', code: 4401 } });
  expect(JSON.stringify(__devtools.connection)).not.toContain('private session detail');
  stop();
 });
});
describe('structured RPC error metadata', () => {
	for (const mode of ['single', 'batch']) it(`preserves params and details from ${mode} replies`, async () => {
		const metadata = { params: { count: 3 }, details: { retry: true }, retryAfter: 50 };
		const call = __rpc('errors/structured');
		const promise = mode === 'batch' ? batch(() => [call(), __rpc('errors/other')()]) : call();
		const sent = sendQueuedFn.mock.calls[0][0];
		const reply = { ok: false, code: 'LIMIT', error: 'Limit reached', ...metadata };
		if (mode === 'batch') simulateRpcResponse('__batch', { batch: [{ id: sent.batch[0].id, ...reply }, { id: sent.batch[1].id, ok: true, data: null }] });
		else simulateRpcResponse(sent.id, reply);
		await expect(promise).rejects.toMatchObject({ code: 'LIMIT', message: 'Limit reached', ...metadata });
	});
});

it('preserves public upload error metadata', async () => {
	const handle = __upload('uploads/metadata')(new Uint8Array([1]).buffer);
	await flushUpload();
	simulateUploadResponse(handle.streamId, { ok: false, code: 'LIMIT', error: 'Limit reached', params: { count: 3 }, details: ['retry'], retryAfter: 75 });
	await expect(handle).rejects.toMatchObject({ code: 'LIMIT', params: { count: 3 }, details: ['retry'], retryAfter: 75 });
});

describe('stream pending indicator', () => {
	beforeEach(() => { vi.stubGlobal('window', {}); vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] }); });
	afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

	async function start(options = {}) {
		const store = __stream('pending/items', { merge: 'set', ...options });
		const seen = [];
		const stopPending = store.pending.subscribe(v => seen.push(v));
		const stop = store.subscribe(() => {});
		await flush();
		const request = sendQueuedFn.mock.calls.at(-1)[0];
		const answer = () => simulateRpcResponse(request.id, { ok: true, data: [], topic: 'pending:items', merge: 'set' });
		return { store, seen, stopPending, stop, answer, request };
	}

	it('never emits true for a fast answer and leaves status immediate', async () => {
		const ctx = await start();
		let status;
		const stopStatus = ctx.store.status.subscribe(v => { status = v; });
		expect(status).toBe('loading');
		vi.advanceTimersByTime(99);
		ctx.answer();
		vi.advanceTimersByTime(101);
		expect(ctx.seen).toEqual([false]);
		expect(status).toBe('connected');
		ctx.stop(); ctx.stopPending(); stopStatus(); await flush();
	});

	it('shows a slow attach at the threshold and clears immediately on completion', async () => {
		const ctx = await start();
		vi.advanceTimersByTime(99);
		expect(ctx.seen).toEqual([false]);
		vi.advanceTimersByTime(1);
		expect(ctx.seen).toEqual([false, true]);
		ctx.answer();
		expect(ctx.seen).toEqual([false, true, false]);
		ctx.stop(); ctx.stopPending(); await flush();
	});

	it('supports zero delay and clears on an error', async () => {
		const ctx = await start({ pendingDelay: 0 });
		expect(ctx.seen.at(-1)).toBe(true);
		simulateRpcResponse(ctx.request.id, { ok: false, error: 'denied', code: 'FORBIDDEN' });
		expect(ctx.seen.at(-1)).toBe(false);
		ctx.stop(); ctx.stopPending(); await flush();
	});

	it('cancels on disposal before the threshold', async () => {
		const ctx = await start({ pendingDelay: 250 });
		ctx.stop(); await flush();
		vi.advanceTimersByTime(250);
		expect(ctx.seen).toEqual([false]);
		ctx.answer(); ctx.stopPending();
	});

	it('uses the original attach time for late observers and restarts on reconnect', async () => {
		const ctx = await start();
		ctx.stopPending();
		vi.advanceTimersByTime(80);
		const seen = [];
		const stopPending = ctx.store.pending.subscribe(v => seen.push(v));
		vi.advanceTimersByTime(20);
		expect(seen).toEqual([false, true]);
		ctx.answer();
		simulateStatus('disconnected'); simulateStatus('open');
		vi.advanceTimersToNextTimer(); await flush();
		vi.advanceTimersByTime(99);
		expect(seen.at(-1)).toBe(false);
		vi.advanceTimersByTime(1);
		expect(seen.at(-1)).toBe(true);
		const request = sendQueuedFn.mock.calls.at(-1)[0];
		simulateRpcResponse(request.id, { ok: true, data: [], topic: 'pending:items', merge: 'set' });
		expect(seen.at(-1)).toBe(false);
		ctx.stop(); stopPending(); await flush();
	});

	it('does not attach from an indicator subscriber or allocate an unobserved indicator timer', async () => {
		const store = __stream('pending/lazy');
		const before = vi.getTimerCount();
		const stopPending = store.pending.subscribe(() => {});
		expect(sendQueuedFn).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(before);
		stopPending();
		const stop = store.subscribe(() => {}); await flush();
		const timers = vi.getTimerCount();
		const observe = store.pending.subscribe(() => {});
		expect(vi.getTimerCount()).toBe(timers + 1);
		observe();
		expect(vi.getTimerCount()).toBe(timers);
		stop(); await flush();
	});

	it('stays false without browser timers during SSR', async () => {
		vi.stubGlobal('window', undefined);
		const ctx = await start({ pendingDelay: 0 });
		expect(ctx.seen).toEqual([false]);
		ctx.answer(); ctx.stop(); ctx.stopPending(); await flush();
	});

	it.each([-1, NaN, Infinity, 0.5, 2147483648])('rejects invalid pendingDelay %s', value => {
		expect(() => __stream('pending/invalid', { pendingDelay: value })).toThrow(RangeError);
	});
});

describe('function timeout defaults', () => {
	it.each(['success', 'cancel'])('clears the upload deadline on early %s', async (mode) => {
		vi.useFakeTimers();
		try {
			const before = vi.getTimerCount();
			const handle = __upload('budget/settled', { timeout: 300_000 })(new Uint8Array([1]));
			await vi.advanceTimersByTimeAsync(0);
			expect(vi.getTimerCount()).toBe(before + 1);
			if (mode === 'success') {
				simulateUploadResponse(handle.streamId, { ok: true, data: 'done' });
				expect(await handle).toBe('done');
			} else {
				handle.cancel();
				await expect(handle).rejects.toMatchObject({ code: 'CANCELLED' });
			}
			expect(vi.getTimerCount()).toBe(before);
		} finally { vi.useRealTimers(); }
	});

	it('preserves the base callable and deduplication for empty per-call options', async () => {
		const call = __rpc('budget/empty', { timeout: 300_000 });
		for (const options of [undefined, {}, { timeout: undefined }]) expect(call.with(options)).toBe(call);
		const first = call('x');
		expect(call.with({})('x')).toBe(first);
		const sent = sendQueuedFn.mock.calls[0][0];
		simulateRpcResponse(sent.id, { ok: true, data: 'ok' });
		expect(await first).toBe('ok');
	});

	it('keeps a five-minute RPC pending while an undeclared RPC uses the global budget', async () => {
		vi.useFakeTimers();
		try {
			const slow = __rpc('budget/slow', { timeout: 300_000 });
			const long = slow();
			const short = __rpc('budget/default')();
			short.catch(() => {});
			let settled = false;
			long.finally(() => { settled = true; });
			await vi.advanceTimersByTimeAsync(299_999);
			await expect(short).rejects.toMatchObject({ code: 'TIMEOUT' });
			expect(settled).toBe(false);
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, { ok: true, data: 'done' });
			expect(await long).toBe('done');
		} finally { vi.useRealTimers(); }
	});

	it.each(['fresh', 'idempotent'])('preserves the declaration for %s calls and per-call overrides', async (mode) => {
		vi.useFakeTimers();
		try {
			configure({ timeout: 100 });
			const slow = __rpc('budget/modes', { timeout: 1000 });
			const base = mode === 'fresh' ? slow.fresh() : slow.with({ idempotencyKey: 'x' })();
			const override = slow.with({ timeout: 200 })();
			base.catch(() => {}); override.catch(() => {});
			await vi.advanceTimersByTimeAsync(200);
			await expect(override).rejects.toMatchObject({ code: 'TIMEOUT' });
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, { ok: true, data: 'ok' });
			expect(await base).toBe('ok');
		} finally { vi.useRealTimers(); }
	});

	it('uses the declared stream initialization timeout without classifying it as sleep', async () => {
		vi.useFakeTimers();
		try {
			const stream = __stream('budget/stream', { timeout: 300_000 });
			let error;
			const stopError = stream.error.subscribe((e) => { error = e; });
			const stop = stream.subscribe(() => {});
			await vi.advanceTimersByTimeAsync(299_999);
			expect(error).toBeNull();
			await vi.advanceTimersByTimeAsync(1);
			expect(error).toMatchObject({ code: 'TIMEOUT' });
			expect(error.message).toContain('300s');
			stop(); stopError();
		} finally { vi.useRealTimers(); }
	});

	it.each([[300, '300ms'], [300_000, '300s']])('waits the declared %i ms budget for a loadMore page and names it in the timeout', async (timeout, duration) => {
		vi.useFakeTimers();
		try {
			const store = __stream('budget/pages', { merge: 'crud', key: 'id', timeout });
			const stop = store.subscribe(() => {});
			await vi.advanceTimersByTimeAsync(0);
			const sent = sendQueuedFn.mock.calls[0][0];
			simulateRpcResponse(sent.id, { ok: true, data: [{ id: 1 }], topic: 'budget-pages', merge: 'crud', key: 'id', hasMore: true, cursor: 'c1' });
			const more = store.loadMore();
			let settled = false;
			more.then(() => { settled = true; }, () => { settled = true; });
			await vi.advanceTimersByTimeAsync(timeout - 1);
			expect(settled).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			const err = await more.catch((e) => e);
			expect(err).toMatchObject({ code: 'TIMEOUT' });
			expect(err.message).toBe("loadMore 'budget/pages' timed out after " + duration);
			stop();
		} finally { vi.useRealTimers(); }
	});

	it('cancels an upload at its declared budget and clears settled timers', async () => {
		vi.useFakeTimers();
		try {
			const handle = __upload('budget/upload', { timeout: 1000 })(new Uint8Array([1]));
			await vi.advanceTimersByTimeAsync(1000);
			await expect(handle).rejects.toMatchObject({ code: 'TIMEOUT' });
			const controls = sendQueuedFn.mock.calls.map(([frame]) => frame).filter((frame) => frame instanceof ArrayBuffer && new Uint8Array(frame)[0] === 2 && new Uint8Array(frame)[1] === 16);
			expect(controls).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(1000);
			const later = sendQueuedFn.mock.calls.map(([frame]) => frame).filter((frame) => frame instanceof ArrayBuffer && new Uint8Array(frame)[0] === 2 && new Uint8Array(frame)[1] === 16);
			expect(later).toHaveLength(1);
		} finally { vi.useRealTimers(); }
	});
});

describe('__stream() crud rowVersion', () => {
	async function setup(path, topic, initial, response = { rowVersion: 'rev' }, options = { merge: 'crud', key: 'id' }) {
		const store = __stream(path, options);
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: initial, topic, merge: 'crud', key: 'id', ...response });
		return { store, values, unsub, last: () => values[values.length - 1] };
	}

	it('drops a write to a row that is not newer than the row held', async () => {
		const ctx = await setup('rv/rows', 'rv-rows', [{ id: 'a', rev: 1, value: 1 }]);
		// Two replicas published value 2 and value 3; this client got them reversed.
		simulateTopicMessage('rv-rows', { event: 'updated', data: { id: 'a', rev: 3, value: 3 } });
		simulateTopicMessage('rv-rows', { event: 'updated', data: { id: 'a', rev: 2, value: 2 } });
		simulateTopicMessage('rv-rows', { event: 'created', data: { id: 'a', rev: 3, value: 'dup' } });
		expect(ctx.last()).toEqual([{ id: 'a', rev: 3, value: 3 }]);
		simulateTopicMessage('rv-rows', { event: 'updated', data: { id: 'a', rev: 4, value: 4 } });
		expect(ctx.last()).toEqual([{ id: 'a', rev: 4, value: 4 }]);
		ctx.unsub();
	});

	it('keeps the newest of two saves of a new row when both are created', async () => {
		const ctx = await setup('rv/new', 'rv-new', []);
		simulateTopicMessage('rv-new', { event: 'created', data: { id: 'a', rev: 2, value: 2 } });
		simulateTopicMessage('rv-new', { event: 'created', data: { id: 'a', rev: 1, value: 1 } });
		expect(ctx.last()).toEqual([{ id: 'a', rev: 2, value: 2 }]);
		// A mark as deleted that arrives first is not undone by the row.
		simulateTopicMessage('rv-new', { event: 'created', data: { id: 'b', rev: 2, deleted: true } });
		simulateTopicMessage('rv-new', { event: 'created', data: { id: 'b', rev: 1 } });
		expect(ctx.last()).toEqual([{ id: 'a', rev: 2, value: 2 }, { id: 'b', rev: 2, deleted: true }]);
		// An update of a row the page does not have is ignored.
		simulateTopicMessage('rv-new', { event: 'updated', data: { id: 'c', rev: 2 } });
		expect(ctx.last()).toHaveLength(2);
		ctx.unsub();
	});

	it('ignores a delete older than the row held, and applies one at its version', async () => {
		const ctx = await setup('rv/del', 'rv-del', [{ id: 'a', rev: 5 }, { id: 'b', rev: 1 }]);
		simulateTopicMessage('rv-del', { event: 'deleted', data: { id: 'a', rev: 4 } });
		expect(ctx.last()).toEqual([{ id: 'a', rev: 5 }, { id: 'b', rev: 1 }]);
		simulateTopicMessage('rv-del', { event: 'deleted', data: { id: 'a', rev: 5 } });
		expect(ctx.last()).toEqual([{ id: 'b', rev: 1 }]);
		ctx.unsub();
	});

	it('orders string versions and applies rows without a comparable version', async () => {
		const ctx = await setup('rv/str', 'rv-str', [{ id: 'a', rev: '0002' }]);
		simulateTopicMessage('rv-str', { event: 'updated', data: { id: 'a', rev: '0001' } });
		expect(ctx.last()).toEqual([{ id: 'a', rev: '0002' }]);
		simulateTopicMessage('rv-str', { event: 'updated', data: { id: 'a', note: 'no version' } });
		expect(ctx.last()).toEqual([{ id: 'a', note: 'no version' }]);
		ctx.unsub();
	});

	it('takes the field from the generated options before the server answers', async () => {
		const ctx = await setup('rv/static', 'rv-static', [{ id: 'a', rev: 2 }], {}, { merge: 'crud', key: 'id', rowVersion: 'rev' });
		simulateTopicMessage('rv-static', { event: 'updated', data: { id: 'a', rev: 1 } });
		expect(ctx.last()).toEqual([{ id: 'a', rev: 2 }]);
		ctx.unsub();
	});

	it.each([1, 3])('checks paged rows against the server version with a manual edit outstanding (page %s)', async rev => {
		const original = { id: 'a', rev: 2, value: 'server' };
		const edited = { id: 'a', rev: 99, value: 'local' };
		const remote = { id: 'a', rev, value: 'page' };
		const ctx = await setup('rv/manual-page', 'rv-manual-page', [original], { rowVersion: 'rev', hasMore: true, cursor: 'c1' });
		try {
			const undo = ctx.store.optimistic('updated', edited);
			const more = ctx.store.loadMore();
			const sent = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(sent.id, { ok: true, data: [remote], hasMore: false });
			await more;
			expect(ctx.last()).toEqual([rev < original.rev ? edited : remote]);
			undo();
			expect(ctx.last()).toEqual([rev < original.rev ? original : remote]);
		} finally { ctx.unsub(); }
	});

	it('keeps a newer live row over an older copy in a page', async () => {
		const ctx = await setup('rv/page', 'rv-page', [{ id: 'a', rev: 1 }], { rowVersion: 'rev', hasMore: true, cursor: 'c1' });
		simulateTopicMessage('rv-page', { event: 'updated', data: { id: 'a', rev: 3 } });
		const more = ctx.store.loadMore();
		const sent = sendQueuedFn.mock.calls[sendQueuedFn.mock.calls.length - 1][0];
		simulateRpcResponse(sent.id, { ok: true, data: [{ id: 'a', rev: 2 }, { id: 'b', rev: 1 }], hasMore: false, cursor: null });
		await more;
		expect(ctx.last()).toEqual([{ id: 'a', rev: 3 }, { id: 'b', rev: 1 }]);
		ctx.unsub();
	});

	it('without rowVersion, the last write to arrive wins', async () => {
		const ctx = await setup('rv/none', 'rv-none', [{ id: 'a', rev: 1 }], {});
		simulateTopicMessage('rv-none', { event: 'updated', data: { id: 'a', rev: 3 } });
		simulateTopicMessage('rv-none', { event: 'updated', data: { id: 'a', rev: 2 } });
		expect(ctx.last()).toEqual([{ id: 'a', rev: 2 }]);
		ctx.unsub();
	});

	it('applies the client\'s own optimistic change as given, and drops a stale server row under it', async () => {
		const ctx = await setup('rv/opt', 'rv-opt', [{ id: 'a', rev: 5, value: 'server' }]);
		let finish;
		const op = ctx.store.mutate(() => new Promise((r) => { finish = r; }), { event: 'updated', data: { id: 'a', value: 'mine' } });
		expect(ctx.last()).toEqual([{ id: 'a', value: 'mine' }]);
		simulateTopicMessage('rv-opt', { event: 'updated', data: { id: 'a', rev: 4, value: 'stale' } });
		finish('ok');
		await op;
		expect(ctx.last()).toEqual([{ id: 'a', value: 'mine' }]);
		ctx.unsub();
	});
});

// - received frames waiting for an animation frame ---------------------------

describe('__stream() received frames waiting for an animation frame', () => {
	/**
	 * Load a client whose received frames wait for an animation frame (the path
	 * is chosen at module load, from a window with requestAnimationFrame). The
	 * frames only run when the test runs them, as in a hidden tab, which renders
	 * none. `runtime` is that client's runtime seam.
	 */
	async function withHeldFrames(body) {
		const callbacks = new Map();
		let nextId = 0;
		const hadWindow = 'window' in globalThis;
		const origWindow = globalThis.window;
		const origRaf = globalThis.requestAnimationFrame;
		const origCancel = globalThis.cancelAnimationFrame;
		if (!hadWindow) globalThis.window = /** @type {any} */ ({});
		globalThis.requestAnimationFrame = (cb) => { callbacks.set(++nextId, cb); return nextId; };
		globalThis.cancelAnimationFrame = (id) => { callbacks.delete(id); };
		let runtime = null;
		try {
			vi.resetModules();
			const mod = await import('../src/client.js');
			runtime = await import('../src/client-runtime.js');
			const frames = {
				/** Run the requested animation frame callbacks, as a visible tab would. */
				run() {
					const pending = [...callbacks.values()];
					callbacks.clear();
					for (const cb of pending) cb();
					return pending.length;
				},
				/** Animation frame callbacks requested and neither run nor cancelled. */
				get pending() { return callbacks.size; }
			};
			await body(mod, frames, runtime);
		} finally {
			runtime?.resetRuntimeEnv();
			globalThis.requestAnimationFrame = origRaf;
			globalThis.cancelAnimationFrame = origCancel;
			if (hadWindow) globalThis.window = origWindow; else delete globalThis.window;
		}
	}

	/**
	 * Hold the client's long timers (a jitter window, the resume grace) until the
	 * test fires them; shorter ones (the reconnect debounce, the subscribe
	 * timeout) run for real.
	 */
	function holdLongTimers(runtime) {
		const held = new Set();
		runtime.setRuntimeEnv({
			rng: { float: () => 0.99 },
			timers: {
				set: (cb, ms, ...a) => {
					if (ms < 50000) return setTimeout(cb, ms, ...a);
					const handle = { cb };
					held.add(handle);
					return handle;
				},
				clear: (h) => { if (held.has(h)) held.delete(h); else clearTimeout(h); }
			}
		}, { force: true });
		return {
			get count() { return held.size; },
			fire() { for (const h of [...held]) { held.delete(h); h.cb(); } }
		};
	}

	/** Capture `reportError` for the duration of `body`. */
	async function withReported(body) {
		const origReport = globalThis.reportError;
		const reported = vi.fn();
		globalThis.reportError = reported;
		try {
			await body(reported);
		} finally {
			if (origReport === undefined) delete globalThis.reportError; else globalThis.reportError = origReport;
		}
	}

	/**
	 * The store's current value, read by a subscriber of its own. Svelte's
	 * stores stop notifying every subscriber after one throws, so a test reads
	 * the value fresh rather than through a subscriber that saw the throw.
	 */
	function read(store) {
		let value;
		store.subscribe((v) => { value = v; })();
		return value;
	}

	/** The newest subscribe request this test sent for `path`. */
	function requestFor(path) {
		for (let i = sendQueuedFn.mock.calls.length - 1; i >= 0; i--) {
			const frame = sendQueuedFn.mock.calls[i][0];
			if (frame && frame.rpc === path) return frame;
		}
		throw new Error('no subscribe request for ' + path);
	}

	/** Subscribe a stream and answer its subscribe with `response`. */
	async function open(streamFn, path, options, response) {
		const store = streamFn(path, options);
		const values = [];
		const unsub = store.subscribe((v) => values.push(v));
		await flush();
		simulateRpcResponse(requestFor(path).id, { ok: true, data: [], merge: options.merge, ...response });
		return { store, values, unsub, last: () => values[values.length - 1] };
	}

	/** A value nested `depth` objects deep below the value holding it. */
	function nest(depth) {
		let v = { leaf: true };
		for (let i = 0; i < depth; i++) v = { n: v };
		return v;
	}

	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

	it('an ordinary burst waits for its animation frame and publishes once', async () => {
		await withHeldFrames(async (mod, frames) => {
			const s = await open(mod.__stream, 'fq/burst', { merge: 'crud', key: 'id' }, { topic: 'fq-burst', key: 'id' });
			const before = s.values.length;
			for (let i = 0; i < 100; i++) simulateTopicMessage('fq-burst', { event: 'created', data: { id: i } });
			await flush();
			expect(s.values.length).toBe(before);
			expect(frames.pending).toBe(1);
			expect(frames.run()).toBe(1);
			expect(s.values.length).toBe(before + 1);
			expect(s.last().length).toBe(100);
			s.unsub();
		});
	});

	it('applies waiting frames in a microtask once 1024 wait, and never holds more while frames stay deferred', async () => {
		await withHeldFrames(async (mod, frames) => {
			const s = await open(mod.__stream, 'fq/count', { merge: 'latest', max: 10000 }, { topic: 'fq-count', max: 10000 });
			const before = s.values.length;
			for (let i = 0; i < 1023; i++) simulateTopicMessage('fq-count', { event: 'msg', data: i });
			await flush();
			expect(s.values.length).toBe(before);
			simulateTopicMessage('fq-count', { event: 'msg', data: 1023 });
			// Not inside the dispatch that delivered it: in a microtask after it.
			expect(s.values.length).toBe(before);
			await flush();
			expect(s.values.length).toBe(before + 1);
			expect(s.last().length).toBe(1024);
			// The animation frame they waited for is cancelled, not left to fire.
			expect(frames.pending).toBe(0);
			// A hidden tab keeps receiving, one message per task.
			for (let i = 1024; i < 5000; i++) {
				simulateTopicMessage('fq-count', { event: 'msg', data: i });
				await flush();
				expect(i + 1 - s.last().length).toBeLessThan(1024);
			}
			expect(frames.run()).toBe(1);
			expect(s.last().length).toBe(5000);
			expect(s.last()[4999]).toBe(4999);
			s.unsub();
		});
	});

	it('keeps the previous browser snapshot intact while updates for its rows arrive', async () => {
		await withHeldFrames(async (mod, frames) => {
			const s = await open(mod.__stream, 'fq/snapshot', { merge: 'crud', key: 'id' }, { topic: 'fq-snapshot', data: [{ id: 1, n: 0 }] });
			const published = s.last();
			const next = { id: 1, n: 9 };
			// Application-supplied events may reuse an existing displayed array.
			simulateTopicMessage('fq-snapshot', { event: 'refreshed', data: published });
			simulateTopicMessage('fq-snapshot', { event: 'updated', data: { id: 1, n: 1 } });
			simulateTopicMessage('fq-snapshot', { event: 'updated', data: next });
			await flush();
			expect(read(s.store)).toBe(published);
			expect(s.store.current).toBe(published);
			expect(published).toEqual([{ id: 1, n: 0 }]);
			expect(frames.run()).toBe(1);
			expect(s.last()).toEqual([next]);
			expect(published).toEqual([{ id: 1, n: 0 }]);
			s.unsub();
		});
	});

	it('does not inspect nested data to schedule a set, and retains the final replacement', async () => {
		await withHeldFrames(async (mod, frames) => {
			const s = await open(mod.__stream, 'fq/replacement', { merge: 'set' }, { topic: 'fq-replacement', data: null });
			const readField = vi.fn(() => 'ordinary data');
			const superseded = { nested: { get text() { return readField(); } } };
			const last = { newest: true };
			simulateTopicMessage('fq-replacement', { event: 'set', data: superseded });
			simulateTopicMessage('fq-replacement', { event: 'set', data: last });
			await flush();
			expect(s.last()).toBeNull();
			expect(frames.run()).toBe(1);
			expect(s.last()).toBe(last);
			expect(readField).not.toHaveBeenCalled();
			s.unsub();
		});
	});

	it('a later hydration and undo use the events already received', async () => {
		await withHeldFrames(async (mod, frames) => {
			const s = await open(mod.__stream, 'fq/replace', { merge: 'crud', key: 'id' }, { topic: 'fq-replace', data: [{ id: 1, n: 0 }] });
			s.store.enableHistory();
			simulateTopicMessage('fq-replace', { event: 'updated', data: { id: 1, n: 1 } });
			s.store.undo();
			expect(s.last()).toEqual([{ id: 1, n: 0 }]);
			expect(frames.run()).toBe(0);
			s.store.redo();
			expect(s.last()).toEqual([{ id: 1, n: 1 }]);
			simulateTopicMessage('fq-replace', { event: 'created', data: { id: 2 } });
			s.store.hydrate([{ id: 3 }]);
			expect(frames.run()).toBe(0);
			simulateTopicMessage('fq-replace', { event: 'updated', data: { id: 3, n: 2 } });
			frames.run();
			expect(s.last()).toEqual([{ id: 3, n: 2 }]);
			s.unsub();
		});
	});

	it('a page response merges with already received rows while rendering is held', async () => {
		await withHeldFrames(async (mod, frames) => {
			const s = await open(mod.__stream, 'fq/page', { merge: 'crud', key: 'id' }, { topic: 'fq-page', hasMore: true, cursor: 'c1', rowVersion: 'rev', data: [{ id: 'a', rev: 1 }] });
			const page = s.store.loadMore();
			const sent = requestFor('fq/page');
			simulateTopicMessage('fq-page', { event: 'updated', data: { id: 'a', rev: 3 } });
			simulateRpcResponse(sent.id, { ok: true, data: [{ id: 'a', rev: 2 }, { id: 'b' }], hasMore: false });
			await page;
			expect(s.last()).toEqual([{ id: 'a', rev: 3 }, { id: 'b' }]);
			expect(frames.run()).toBe(0);
			s.unsub();
		});
	});

	it('folds a cursor burst on its age or count limit while a held render still sees the prior snapshot', async () => {
		await withHeldFrames(async (mod, frames, runtime) => {
			let clock = 0;
			runtime.setRuntimeEnv({ clock: { monotonic: () => clock } }, { force: true });
			const s = await open(mod.__stream, 'fq/cursor-batch', { merge: 'cursor' }, { topic: 'fq-cursor-batch' });
			const key = vi.fn(() => 'peer');
			const send = (n) => simulateTopicMessage('fq-cursor-batch', { event: 'update', data: { get key() { return key(); }, n } });
			send(1);
			clock = 99;
			for (let n = 2; n < 16; n++) send(n);
			expect(key).not.toHaveBeenCalled();
			clock = 100;
			send(16);
			expect(key).toHaveBeenCalled();
			key.mockClear();
			send(4);
			expect(key).toHaveBeenCalled();
			expect(s.last()).toEqual([]);
			frames.run();
			expect(s.last()[0].n).toBe(4);

			key.mockClear();
			for (let n = 0; n < 255; n++) send(n);
			expect(key).not.toHaveBeenCalled();
			send(255);
			expect(key).toHaveBeenCalled();
			expect(s.last()[0].n).toBe(4);
			frames.run();
			expect(s.last()[0].n).toBe(255);
			s.unsub();
		});
	});

	it('publishes the latest window in arrival order across wrap, refresh and a local change', async () => {
		await withHeldFrames(async (mod, frames) => {
			const s = await open(mod.__stream, 'fq/window', { merge: 'latest', max: 3 }, { topic: 'fq-window', max: 3, data: [0, 1, 2] });
			const seed = s.last();
			for (let n = 3; n <= 7; n++) simulateTopicMessage('fq-window', { event: 'msg', data: n });
			expect(seed).toEqual([0, 1, 2]);
			frames.run();
			expect(s.last()).toEqual([5, 6, 7]);
			simulateTopicMessage('fq-window', { event: 'msg', data: 8 });
			simulateTopicMessage('fq-window', { event: 'refreshed', data: [21, 22, 23] });
			simulateTopicMessage('fq-window', { event: 'msg', data: 24 });
			const rollback = s.store.optimistic('msg', 25);
			expect(s.last()).toEqual([23, 24, 25]);
			rollback();
			expect(s.last()).toEqual([22, 23, 24]);
			expect(frames.run()).toBe(0);
			s.unsub();
		});
	});

	it('a deep payload waits for its animation frame like any other', async () => {
		await withHeldFrames(async (mod, frames) => {
			const s = await open(mod.__stream, 'fq/deep', { merge: 'latest', max: 10 }, { topic: 'fq-deep', max: 10 });
			for (const depth of [40, 10000]) {
				const before = s.values.length;
				const data = { depth, meta: nest(depth) };
				simulateTopicMessage('fq-deep', { event: 'msg', data });
				await flush();
				expect(s.values.length).toBe(before);
				expect(frames.pending).toBe(1);
				expect(frames.run()).toBe(1);
				expect(s.values.length).toBe(before + 1);
				expect(s.last()[s.last().length - 1]).toBe(data);
			}
			s.unsub();
		});
	});

	it('a visible tab that receives 100 deep payloads in one frame publishes once', async () => {
		await withHeldFrames(async (mod, frames) => {
			const s = await open(mod.__stream, 'fq/deepburst', { merge: 'latest', max: 200 }, { topic: 'fq-deepburst', max: 200 });
			const before = s.values.length;
			for (let i = 0; i < 100; i++) simulateTopicMessage('fq-deepburst', { event: 'msg', data: { i, meta: nest(40) } });
			await flush();
			expect(s.values.length).toBe(before);
			expect(frames.run()).toBe(1);
			expect(s.values.length).toBe(before + 1);
			expect(s.last().length).toBe(100);
			expect(s.last()[99].i).toBe(99);
			s.unsub();
		});
	});

	it('a frame that throws on arrival is reported once, and the frames around it still apply', async () => {
		await withReported(async (reported) => {
			await withHeldFrames(async (mod, frames) => {
				const s = await open(mod.__stream, 'fq/throw', { merge: 'crud', key: 'id' }, { topic: 'fq-throw', key: 'id' });
				// One malformed application-provided row does not discard its neighbors.
				const broken = { get id() { throw new Error('broken row'); } };
				simulateTopicMessage('fq-throw', { event: 'created', data: { id: 'a' } });
				simulateTopicMessage('fq-throw', { event: 'created', data: broken });
				simulateTopicMessage('fq-throw', { event: 'created', data: { id: 'c' } });
				await flush();
				expect(frames.pending).toBe(1);
				frames.run();
				expect(s.last().map((r) => r.id)).toEqual(['a', 'c']);
				expect(reported).toHaveBeenCalledTimes(1);
				expect(reported.mock.calls[0][0].message).toBe('broken row');
				// Later frames apply on their own; the broken one is not applied again.
				simulateTopicMessage('fq-throw', { event: 'created', data: { id: 'd' } });
				frames.run();
				simulateTopicMessage('fq-throw', { event: 'created', data: { id: 'e' } });
				frames.run();
				expect(s.last().map((r) => r.id)).toEqual(['a', 'c', 'd', 'e']);
				expect(reported).toHaveBeenCalledTimes(1);
				// A frame whose only event throws publishes nothing, as on its own.
				const published = s.values.length;
				simulateTopicMessage('fq-throw', { event: 'created', data: { get id() { throw new Error('broken row'); } } });
				frames.run();
				expect(s.values.length).toBe(published);
				expect(reported).toHaveBeenCalledTimes(2);
				s.unsub();
			});
		});
	});

	it('teardown discards waiting frames and what they counted; the next subscription starts empty', async () => {
		await withHeldFrames(async (mod, frames) => {
			mod.configure({ resumeGraceMs: 0 });
			const s = await open(mod.__stream, 'fq/teardown', { merge: 'latest', max: 10000 }, { topic: 'fq-teardown', max: 10000 });
			const text = 'y'.repeat(512 * 1024);
			for (let i = 0; i < 1000; i++) simulateTopicMessage('fq-teardown', { event: 'msg', data: i });
			for (let i = 0; i < 7; i++) simulateTopicMessage('fq-teardown', { event: 'big', data: text });
			await flush();
			expect(frames.pending).toBe(1);
			s.unsub();
			await flush();
			await flush();
			expect(frames.pending).toBe(0);

			const values = [];
			const unsub = s.store.subscribe((v) => values.push(v));
			await flush();
			simulateRpcResponse(requestFor('fq/teardown').id, { ok: true, data: [], topic: 'fq-teardown', merge: 'latest', max: 10000 });
			const before = values.length;
			// The previous subscription already discarded its 1007 events.
			for (let i = 0; i < 100; i++) simulateTopicMessage('fq-teardown', { event: 'msg', data: i });
			for (let i = 0; i < 2; i++) simulateTopicMessage('fq-teardown', { event: 'big', data: text });
			await flush();
			expect(values.length).toBe(before);
			expect(frames.run()).toBe(1);
			expect(values[values.length - 1].length).toBe(102);
			unsub();
		});
	});

	it.each([0, 60000])('optimistic() applies at once, after the frames received before it, and its rollback keeps them (jitter %i ms)', async (j) => {
		await withHeldFrames(async (mod, frames, runtime) => {
			const timers = holdLongTimers(runtime);
			const s = await open(mod.__stream, 'fq/optimistic', { merge: 'crud', key: 'id' }, { topic: 'fq-optimistic', key: 'id', data: [{ id: 'a', v: 1 }] });
			simulateTopicMessage('fq-optimistic', { event: 'updated', data: { id: 'a', v: 2 }, j });
			const rollback = s.store.optimistic('created', { id: 'b', v: 'mine' });
			expect(s.last()).toEqual([{ id: 'a', v: 2 }, { id: 'b', v: 'mine' }]);
			// The call failed before the tab rendered another frame.
			rollback();
			expect(s.last()).toEqual([{ id: 'a', v: 2 }]);
			frames.run();
			expect(s.last()).toEqual([{ id: 'a', v: 2 }]);
			expect(timers.count).toBe(0);
			s.unsub();
		});
	});

	it.each([0, 60000])('optimistic() rollback keeps later server updates, whether frames waited or applied (jitter %i ms)', async (j) => {
		await withHeldFrames(async (mod, frames, runtime) => {
			const timers = holdLongTimers(runtime);
			const s = await open(mod.__stream, 'fq/rollback', { merge: 'crud', key: 'id' }, { topic: 'fq-rollback', key: 'id', data: [{ id: 'a' }] });
			const rollback = s.store.optimistic('created', { id: 'b' });
			simulateTopicMessage('fq-rollback', { event: 'created', data: { id: 'c' }, j });
			rollback();
			frames.run();
			expect(s.last()).toEqual([{ id: 'a' }, { id: 'c' }]);
			expect(timers.count).toBe(0);
			s.unsub();
		});
	});

	it.each([false, true])('keeps a capped crud window aligned after confirming a local create (prepend %s)', async (prepend) => {
		await withHeldFrames(async (mod, frames) => {
			// Server creates another row before confirming the local create: confirmation
			// must align visible order with the capped server window so later evictions match.
			const s1 = await open(mod.__stream, 'fq/cap-order-' + prepend, { merge: 'crud', key: 'id', max: 2, prepend },
				{ topic: 'fq-cap-order-' + prepend, key: 'id', data: [{ id: 'a' }, { id: 'b' }] });
			try {
				s1.store.optimistic('created', { id: 'c' });
				simulateTopicMessage('fq-cap-order-' + prepend, { event: 'created', data: { id: 'x' } });
				frames.run();
				simulateTopicMessage('fq-cap-order-' + prepend, { event: 'created', data: { id: 'c' } });
				frames.run();
				expect(s1.last()).toEqual(prepend ? [{ id: 'c' }, { id: 'x' }] : [{ id: 'x' }, { id: 'c' }]);
				// Next server create must evict x (older in server order), keeping c.
				simulateTopicMessage('fq-cap-order-' + prepend, { event: 'created', data: { id: 'y' } });
				frames.run();
				expect(s1.last()).toEqual(prepend ? [{ id: 'y' }, { id: 'c' }] : [{ id: 'c' }, { id: 'y' }]);
			} finally { s1.unsub(); }

			// Confirming an earlier local create while another local create handle stays live
			// keeps the visible capped window consistent before and after rolling back the second handle.
			const s2 = await open(mod.__stream, 'fq/cap-live-' + prepend, { merge: 'crud', key: 'id', max: 2, prepend },
				{ topic: 'fq-cap-live-' + prepend, key: 'id', data: [{ id: 'a' }, { id: 'b' }] });
			try {
				const rbC = s2.store.optimistic('created', { id: 'c' });
				const rbD = s2.store.optimistic('created', { id: 'd' });
				simulateTopicMessage('fq-cap-live-' + prepend, { event: 'created', data: { id: 'c' } });
				frames.run();
				expect(s2.last()).toEqual(prepend ? [{ id: 'c' }, { id: 'd' }] : [{ id: 'd' }, { id: 'c' }]);
				rbD();
				expect(s2.last()).toEqual(prepend ? [{ id: 'c' }, { id: 'a' }] : [{ id: 'b' }, { id: 'c' }]);
				rbC();
				expect(s2.last()).toEqual(prepend ? [{ id: 'c' }, { id: 'a' }] : [{ id: 'b' }, { id: 'c' }]);
			} finally { s2.unsub(); }
		});
	});

	it('does not re-read surviving row keys during a burst of CRUD deletes', async () => {
		await withHeldFrames(async (mod, frames) => {
			const topic = 'fq-delete-burst';
			let reads = 0;
			const data = Array.from({ length: 100 }, (_, id) => ({ id }));
			data.push({ get id() { reads++; return 100; } });
			const s = await open(mod.__stream, 'fq/delete-burst', { merge: 'crud', key: 'id' }, { topic, data });
			try {
				reads = 0;
				for (let id = 0; id < 100; id++) simulateTopicMessage(topic, { event: 'deleted', data: { id } });
				expect(s.last()).toHaveLength(101);
				frames.run();
				expect(reads).toBe(0);
				expect(s.last()).toEqual([{ id: 100 }]);
				simulateTopicMessage(topic, { event: 'updated', data: { id: 100, edited: true } });
				frames.run();
				expect(s.last()).toEqual([{ id: 100, edited: true }]);
			} finally { s.unsub(); }
		});
	});

	it.each([false, true])('preserves order and eviction through a burst of CRUD deletes (prepend %s)', async prepend => {
		await withHeldFrames(async (mod, frames) => {
			const topic = 'fq-delete';
			const data = [1, 2, 3, 4, 5].map(n => ({ n, v: 1 }));
			if (prepend) data.reverse();
			const s = await open(mod.__stream, 'fq/delete', { merge: 'crud', key: 'n', max: 5, prepend, rowVersion: 'v' },
				{ topic, key: 'n', data });
			const send = (event, n, v) => simulateTopicMessage(topic, { event, data: { n, v } });
			const ids = () => s.last().map(row => row.n);
			try {
				send('deleted', data[3].n, 1);
				send('deleted', data[0].n, 1);
				send('updated', 3, 5);
				send('deleted', 3, 4); // stale
				send('created', 6, 1);
				send('created', 7, 1);
				expect(ids()).toEqual(prepend ? [5, 4, 3, 2, 1] : [1, 2, 3, 4, 5]);
				expect(frames.run()).toBe(1);
				expect(ids()).toEqual(prepend ? [7, 6, 4, 3, 1] : [2, 3, 5, 6, 7]);
				expect(s.last().find(row => row.n === 3).v).toBe(5);

				send('deleted', 6, 1);
				send('created', 6, 2);
				send('created', 8, 1);
				send('updated', 3, 6);
				frames.run();
				expect(ids()).toEqual(prepend ? [8, 6, 7, 4, 3] : [3, 5, 7, 6, 8]);
				expect(s.last().find(row => row.n === 3).v).toBe(6);
			} finally { s.unsub(); }
		});
	});

	it('discards pending deletes at a refresh and drains newer deletes before an optimistic edit', async () => {
		await withHeldFrames(async (mod, frames) => {
			const topic = 'fq-deletes-refresh';
			const s = await open(mod.__stream, 'fq/deletes-refresh', { merge: 'crud', key: 'id' },
				{ topic, data: [{ id: 1 }, { id: 2 }] });
			try {
				simulateTopicMessage(topic, { event: 'deleted', data: { id: 1 } });
				simulateTopicMessage(topic, { event: 'refreshed', data: [1, 2, 3, 4].map(id => ({ id })) });
				simulateTopicMessage(topic, { event: 'deleted', data: { id: 2 } });
				const undo = s.store.optimistic('updated', { id: 4, edited: true });
				expect(s.last()).toEqual([{ id: 1 }, { id: 3 }, { id: 4, edited: true }]);
				simulateTopicMessage(topic, { event: 'deleted', data: { id: 1 } });
				undo();
				expect(s.last()).toEqual([{ id: 3 }, { id: 4 }]);
				expect(frames.pending).toBe(0);
			} finally { s.unsub(); }
		});
	});

	it('keeps a capped CRUD feed indexed across more than one frame of synchronous deletes', async () => {
		await withHeldFrames(async (mod, frames) => {
			const topic = 'fq-deletes-hidden';
			const s = await open(mod.__stream, 'fq/deletes-hidden', { merge: 'crud', key: 'id', max: 4 },
				{ topic, data: [0, 1, 2, 3].map(id => ({ id })) });
			try {
				for (let id = 0; id < 2050; id++) {
					simulateTopicMessage(topic, { event: 'deleted', data: { id } });
					simulateTopicMessage(topic, { event: 'created', data: { id: id + 4 } });
				}
				await flush();
				expect(s.last()).toEqual([2050, 2051, 2052, 2053].map(id => ({ id })));
				simulateTopicMessage(topic, { event: 'updated', data: { id: 2052, edited: true } });
				frames.run();
				expect(s.last()[2]).toEqual({ id: 2052, edited: true });
			} finally { s.unsub(); }
		});
	});

	it('compacts cleanly when deleting the tail row directly after a pending gap in the same frame', async () => {
		await withHeldFrames(async (mod, frames) => {
			const topic = 'fq-tail-after-gap';
			const s = await open(mod.__stream, 'fq/tail-after-gap', { merge: 'crud', key: 'id' },
				{ topic, data: [1, 2, 3].map(id => ({ id })) });
			try {
				simulateTopicMessage(topic, { event: 'deleted', data: { id: 2 } });
				simulateTopicMessage(topic, { event: 'deleted', data: { id: 3 } });
				frames.run();
				expect(s.last()).toEqual([{ id: 1 }]);
				simulateTopicMessage(topic, { event: 'updated', data: { id: 1, ok: true } });
				frames.run();
				expect(s.last()).toEqual([{ id: 1, ok: true }]);
			} finally { s.unsub(); }
		});
	});

	it('publishes the accepted row from the pending frame after a delete shifted its key', async () => {
		await withHeldFrames(async (mod, frames) => {
			const s = await open(mod.__stream, 'fq/manual-version', { merge: 'crud', key: 'id', rowVersion: 'v' },
				{ topic: 'fq-manual-version', data: [{ id: 'x', v: 1 }, { id: 'a', v: 1 }] });
			try {
				const undo = s.store.optimistic('updated', { id: 'a', v: 99 });
				simulateTopicMessage('fq-manual-version', { event: 'deleted', data: { id: 'x', v: 2 } });
				simulateTopicMessage('fq-manual-version', { event: 'updated', data: { id: 'a', v: 2 } });
				expect(s.last()).toEqual([{ id: 'x', v: 1 }, { id: 'a', v: 99 }]);
				expect(frames.run()).toBe(1);
				expect(s.last()).toEqual([{ id: 'a', v: 2 }]);
				undo();
				expect(s.last()).toEqual([{ id: 'a', v: 2 }]);
			} finally { s.unsub(); }
		});
	});

	it('a frame that changes nothing does not publish after an optimistic change', async () => {
		await withHeldFrames(async (mod, frames) => {
			const s = await open(mod.__stream, 'fq/nochange', { merge: 'cursor' }, { topic: 'fq-nochange' });
			simulateTopicMessage('fq-nochange', { event: 'update', data: { key: 'u1', x: 1, _p: 'a', _n: 2 } });
			frames.run();
			s.store.optimistic('update', { key: 'u2', x: 5 });
			const published = s.values.length;
			// A sample its publisher already superseded.
			simulateTopicMessage('fq-nochange', { event: 'update', data: { key: 'u1', x: 0, _p: 'a', _n: 1 } });
			frames.run();
			expect(s.values.length).toBe(published);
			s.unsub();
		});
	});

	it('a store subscriber that throws while waiting frames apply ahead of a local change is reported, and the change applies', async () => {
		await withReported(async (reported) => {
			await withHeldFrames(async (mod) => {
				const s = await open(mod.__stream, 'fq/subthrow', { merge: 'crud', key: 'id' }, { topic: 'fq-subthrow', key: 'id', data: [{ id: 'a', v: 1 }] });
				let armed = true;
				const off = s.store.subscribe((v) => {
					if (armed && Array.isArray(v) && v[0]?.v === 2) { armed = false; throw new Error('subscriber'); }
				});
				simulateTopicMessage('fq-subthrow', { event: 'updated', data: { id: 'a', v: 2 } });
				s.store.optimistic('created', { id: 'b' });
				expect(reported).toHaveBeenCalledTimes(1);
				expect(reported.mock.calls[0][0].message).toBe('subscriber');
				expect(read(s.store)).toEqual([{ id: 'a', v: 2 }, { id: 'b' }]);
				off();
				s.unsub();
			});
		});
	});

	it('a store subscriber that throws while waiting frames apply ahead of mutate() is reported, and the mutate settles as its call does', async () => {
		await withReported(async (reported) => {
			await withHeldFrames(async (mod) => {
				const s = await open(mod.__stream, 'fq/mutthrow', { merge: 'crud', key: 'id' }, { topic: 'fq-mutthrow', key: 'id', data: [{ id: 'a', v: 1 }] });
				let armed = true;
				const off = s.store.subscribe((v) => {
					if (armed && Array.isArray(v) && v[0]?.v === 2) { armed = false; throw new Error('subscriber'); }
				});
				simulateTopicMessage('fq-mutthrow', { event: 'updated', data: { id: 'a', v: 2 } });
				await expect(s.store.mutate(() => Promise.resolve('ok'), { event: 'created', data: { id: 'b' } })).resolves.toBe('ok');
				expect(reported).toHaveBeenCalledTimes(1);
				expect(read(s.store)).toEqual([{ id: 'a', v: 2 }, { id: 'b' }]);
				off();
				s.unsub();
			});
		});
	});

	it('a store subscriber that throws while waiting frames apply as a mutate() settles is reported, and the change still settles', async () => {
		await withReported(async (reported) => {
			await withHeldFrames(async (mod, frames) => {
				const s = await open(mod.__stream, 'fq/setthrow', { merge: 'crud', key: 'id' }, { topic: 'fq-setthrow', key: 'id', data: [{ id: 'a' }] });
				let resolve;
				const op = s.store.mutate(() => new Promise((r) => { resolve = r; }), { event: 'created', data: { id: 'b' } });
				let armed = true;
				const off = s.store.subscribe((v) => {
					if (armed && Array.isArray(v) && v.some((r) => r.id === 'c')) { armed = false; throw new Error('subscriber'); }
				});
				simulateTopicMessage('fq-setthrow', { event: 'created', data: { id: 'c' } });
				resolve('ok');
				await expect(op).resolves.toBe('ok');
				expect(reported).toHaveBeenCalledTimes(1);
				// The change left the queue: a later event applies to the plain value.
				simulateTopicMessage('fq-setthrow', { event: 'created', data: { id: 'd' } });
				frames.run();
				expect(read(s.store).map((r) => r.id)).toEqual(['a', 'c', 'b', 'd']);
				off();
				s.unsub();
			});
		});
	});

	it('a store subscriber that throws while waiting frames apply ahead of a resubscribe does not stop the resubscribe', async () => {
		await withReported(async (reported) => {
			await withHeldFrames(async (mod) => {
				const s = await open(mod.__stream, 'fq/resubthrow', { merge: 'crud', key: 'id' }, { topic: 'fq-resubthrow', key: 'id', data: [{ id: 1 }], seq: 10 });
				let armed = true;
				const off = s.store.subscribe((v) => {
					if (armed && Array.isArray(v) && v.length === 2) { armed = false; throw new Error('subscriber'); }
				});
				simulateTopicMessage('fq-resubthrow', { event: 'created', data: { id: 2 }, seq: 11 });
				simulateStatus('disconnected');
				simulateStatus('open');
				await sleep(250);
				expect(reported).toHaveBeenCalledTimes(1);
				expect(read(s.store)).toEqual([{ id: 1 }, { id: 2 }]);
				expect(requestFor('fq/resubthrow').seq).toBe(11);
				off();
				s.unsub();
			});
		});
	});

	it('an optimistic change from a subscriber runs after remaining held jitter events', async () => {
		const runtime = await import('../src/client-runtime.js');
		const timers = holdLongTimers(runtime);
		try {
			const s = await open(__stream, 'fq/jitter-order', { merge: 'crud', key: 'id' }, { topic: 'fq-jitter-order', data: [{ id: 'a', n: 0 }] });
			let armed = true;
			const off = s.store.subscribe((rows) => {
				if (armed && rows?.[0]?.n === 1) {
					armed = false;
					s.store.optimistic('updated', { id: 'a', n: 99 });
				}
			});
			for (let n = 1; n <= 3; n++) simulateTopicMessage('fq-jitter-order', { event: 'updated', data: { id: 'a', n }, j: n === 1 ? 60000 : undefined });
			timers.fire();
			expect(read(s.store)).toEqual([{ id: 'a', n: 99 }]);
			off();
			s.unsub();
		} finally {
			runtime.resetRuntimeEnv();
		}
	});

	it('outside a browser, a store subscriber that throws on one event a jitter window held leaves the events held after it to apply before a channel resubscribes', async () => {
		const runtime = await import('../src/client-runtime.js');
		const timers = holdLongTimers(runtime);
		try {
			await withReported(async (reported) => {
				const s = await open(__stream, 'fq/nodejitter', { merge: 'crud', key: 'id' }, { topic: 'fq-nodejitter', key: 'id', channel: true });
				let armed = true;
				const off = s.store.subscribe((v) => {
					if (armed && Array.isArray(v) && v.length === 1) { armed = false; throw new Error('subscriber'); }
				});
				simulateTopicMessage('fq-nodejitter', { event: 'created', data: { id: 1 }, j: 60000 });
				simulateTopicMessage('fq-nodejitter', { event: 'created', data: { id: 2 } });
				simulateTopicMessage('fq-nodejitter', { event: 'created', data: { id: 3 } });
				expect(timers.count).toBe(1);
				expect(read(s.store)).toEqual([]);
				simulateStatus('disconnected');
				simulateStatus('open');
				await sleep(250);
				expect(timers.count).toBe(0);
				expect(reported).toHaveBeenCalledTimes(1);
				expect(reported.mock.calls[0][0].message).toBe('subscriber');
				// A channel's answer carries nothing: what the stream shows is what it applied.
				simulateRpcResponse(requestFor('fq/nodejitter').id, { ok: true, data: [], topic: 'fq-nodejitter', merge: 'crud', key: 'id', channel: true });
				expect(read(s.store).map((r) => r.id)).toEqual([1, 2, 3]);
				off();
				s.unsub();
			});
		} finally {
			runtime.resetRuntimeEnv();
		}
	});

	it('a drain queued before optimistic() applied everything leaves later frames to their animation frame', async () => {
		await withHeldFrames(async (mod, frames) => {
			const s = await open(mod.__stream, 'fq/redrain', { merge: 'latest', max: 10000 }, { topic: 'fq-redrain', max: 10000 });
			for (let i = 0; i < 1024; i++) simulateTopicMessage('fq-redrain', { event: 'msg', data: i });
			s.store.optimistic('msg', 'mine');
			expect(s.last().length).toBe(1025);
			const published = s.values.length;
			simulateTopicMessage('fq-redrain', { event: 'msg', data: 'later' });
			await flush();
			expect(s.values.length).toBe(published);
			expect(frames.run()).toBe(1);
			expect(s.last()[1025]).toBe('later');
			s.unsub();
		});
	});

	it.each([0, 60000])('mutate(): a frame received before the change is not taken as the server confirming it (jitter %i ms)', async (j) => {
		await withHeldFrames(async (mod, frames, runtime) => {
			const timers = holdLongTimers(runtime);
			const s = await open(mod.__stream, 'fq/mutate', { merge: 'crud', key: 'id' }, { topic: 'fq-mutate', key: 'id', data: [{ id: 'a', v: 1 }] });
			simulateTopicMessage('fq-mutate', { event: 'updated', data: { id: 'a', v: 'theirs' }, j });
			let resolve;
			const op = s.store.mutate(() => new Promise((r) => { resolve = r; }), { event: 'updated', data: { id: 'a', v: 'mine' } });
			expect(s.last()).toEqual([{ id: 'a', v: 'mine' }]);
			frames.run();
			expect(s.last()).toEqual([{ id: 'a', v: 'mine' }]);
			resolve('ok');
			await op;
			expect(s.last()).toEqual([{ id: 'a', v: 'mine' }]);
			expect(timers.count).toBe(0);
			s.unsub();
		});
	});

	it.each([0, 60000])('mutate(): the server event still waiting when the call settles supersedes the change, so it shows once (jitter %i ms)', async (j) => {
		await withHeldFrames(async (mod, frames, runtime) => {
			const timers = holdLongTimers(runtime);
			const s = await open(mod.__stream, 'fq/settle', { merge: 'latest', max: 50 }, { topic: 'fq-settle', max: 50 });
			let resolve;
			const op = s.store.mutate(() => new Promise((r) => { resolve = r; }), { event: 'msg', data: 'm' });
			expect(s.last()).toEqual(['m']);
			// The server publishes the committed change, then answers the call.
			simulateTopicMessage('fq-settle', { event: 'msg', data: 'm', j });
			resolve('ok');
			await op;
			frames.run();
			expect(s.last()).toEqual(['m']);
			expect(timers.count).toBe(0);
			s.unsub();
		});
	});

	it('a subscriber invoked while draining can fill the last mutation slot', async () => {
		await withHeldFrames(async (mod) => {
			mod._setCapsForTest({ optimisticQueueDepth: 1 });
			const s = await open(mod.__stream, 'fq/admission', { merge: 'latest', max: 10 }, { topic: 'fq-admission' });
			let nested;
			let settle;
			let waiting = true;
			const stop = s.store.subscribe(rows => {
				if (!waiting || !rows?.includes('received')) return;
				waiting = false;
				nested = s.store.mutate(() => new Promise(resolve => { settle = resolve; }), { event: 'msg', data: 'nested' });
			});
			try {
				simulateTopicMessage('fq-admission', { event: 'msg', data: 'received' });
				const outer = vi.fn();
				await expect(s.store.mutate(outer, { event: 'msg', data: 'outer' })).rejects.toThrow(/MAX_OPTIMISTIC_QUEUE_DEPTH=1/);
				expect(outer).not.toHaveBeenCalled();
				expect(s.last()).toEqual(['received', 'nested']);
			} finally {
				settle?.();
				await nested;
				stop();
				s.unsub();
				mod._resetCapsForTest();
			}
		});
	});

	it('mutate(): a frame that changes no value but confirms the pending change updates what the frame shows', async () => {
		await withHeldFrames(async (mod, frames) => {
			const s = await open(mod.__stream, 'fq/confirm', { merge: 'cursor' }, { topic: 'fq-confirm' });
			simulateTopicMessage('fq-confirm', { event: 'update', data: { key: 'b', x: 0, _p: 'p', _n: 1 } });
			frames.run();
			const op = s.store.mutate(() => new Promise(() => {}), { event: 'update', data: { key: 'b', x: 5 } });
			expect(s.last()).toEqual([{ key: 'b', x: 5 }]);
			// A re-delivered sample: the merge drops it, yet it confirms the change.
			simulateTopicMessage('fq-confirm', { event: 'update', data: { key: 'b', x: 0, _p: 'p', _n: 1 } });
			frames.run();
			expect(s.last()).toEqual([{ key: 'b', x: 0, _p: 'p', _n: 1 }]);
			op.catch(() => {});
			s.unsub();
		});
	});

	it('a resubscribe applies waiting frames first: the resume starts after them and its answer is not followed by them', async () => {
		await withHeldFrames(async (mod, frames) => {
			const s = await open(mod.__stream, 'fq/resume', { merge: 'crud', key: 'id' }, { topic: 'fq-resume', key: 'id', data: [{ id: 1 }], seq: 10 });
			simulateTopicMessage('fq-resume', { event: 'created', data: { id: 2 }, seq: 11 });
			simulateTopicMessage('fq-resume', { event: 'created', data: { id: 3, v: 'old' }, seq: 12 });
			simulateStatus('disconnected');
			simulateStatus('open');
			await sleep(250);
			const resume = requestFor('fq/resume');
			expect(resume.seq).toBe(12);
			simulateRpcResponse(resume.id, { ok: true, data: [{ id: 1 }, { id: 2 }, { id: 3, v: 'new' }], topic: 'fq-resume', merge: 'crud', key: 'id', seq: 13 });
			frames.run();
			expect(s.last()).toEqual([{ id: 1 }, { id: 2 }, { id: 3, v: 'new' }]);
			s.unsub();
		});
	});

	it('a resubscribe drains the jittered display and resumes after frames that continue the replay sequence', async () => {
		await withHeldFrames(async (mod, frames, runtime) => {
			const timers = holdLongTimers(runtime);
			const s = await open(mod.__stream, 'fq/jitter', { merge: 'crud', key: 'id' }, { topic: 'fq-jitter', key: 'id', data: [{ id: 1 }], seq: 10, epoch: 81, version: 3 });
			simulateTopicMessage('fq-jitter', { event: 'created', data: { id: 2 }, seq: 11, j: 60000 });
			simulateTopicMessage('fq-jitter', { event: 'created', data: { id: 3, v: 'held' }, seq: 12 });
			expect(timers.count).toBe(1);
			simulateStatus('disconnected');
			simulateStatus('open');
			await sleep(250);
			expect(timers.count).toBe(0);
			const resume = requestFor('fq/jitter');
			expect(resume.seq).toBe(12);
			expect(resume.epoch).toBe(81);
			expect(resume.version).toBe(3);
			expect(s.last()).toEqual([{ id: 1 }, { id: 2 }, { id: 3, v: 'held' }]);
			simulateRpcResponse(resume.id, { ok: true, data: [{ id: 2 }, { id: 3, v: 'current' }], topic: 'fq-jitter', merge: 'crud', key: 'id', seq: 12, epoch: 81 });
			frames.run();
			expect(s.last()).toEqual([{ id: 2 }, { id: 3, v: 'current' }]);
			s.unsub();
		});
	});

	it('resumes from the last contiguous event if the socket drops during reordering', async () => {
		await withHeldFrames(async (mod, frames, runtime) => {
			const timers = holdLongTimers(runtime);
			const s = await open(mod.__stream, 'fq/skip', { merge: 'crud', key: 'id' }, { topic: 'fq-skip', key: 'id', data: [{ id: 1 }], seq: 10, epoch: 81, version: 3 });
			simulateTopicMessage('fq-skip', { event: 'created', data: { id: 2 }, seq: 12 });
			simulateTopicMessage('fq-skip', { event: 'created', data: { id: 3 }, seq: 13 });
			simulateStatus('disconnected');
			simulateStatus('open');
			await sleep(250);
			const resume = requestFor('fq/skip');
			expect(resume).toMatchObject({ seq: 10, epoch: 81, version: 3 });
			expect(s.last()).toEqual([{ id: 1 }]);
			simulateRpcResponse(resume.id, {
				ok: true, topic: 'fq-skip', merge: 'crud', key: 'id', seq: 13, epoch: 81, replay: true,
				data: [
					{ event: 'deleted', data: { id: 1 }, seq: 11 },
					{ event: 'created', data: { id: 2 }, seq: 12 },
					{ event: 'created', data: { id: 3 }, seq: 13 }
				]
			});
			frames.run();
			expect(s.last()).toEqual([{ id: 2 }, { id: 3 }]);
			s.unsub();
			timers.fire();
		});
	});

	it('a release that keeps the state for a resume applies the received frames first', async () => {
		await withHeldFrames(async (mod, frames, runtime) => {
			const timers = holdLongTimers(runtime);
			const s = await open(mod.__stream, 'fq/grace', { merge: 'crud', key: 'id' }, { topic: 'fq-grace', key: 'id', data: [{ id: 1 }], seq: 10 });
			simulateTopicMessage('fq-grace', { event: 'created', data: { id: 2 }, seq: 11 });
			simulateTopicMessage('fq-grace', { event: 'created', data: { id: 3 }, seq: 12, j: 60000 });
			s.unsub();
			await flush();
			await flush();
			expect(frames.pending).toBe(0);
			const values = [];
			const unsub = s.store.subscribe((v) => values.push(v));
			await flush();
			expect(values[values.length - 1]).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
			expect(requestFor('fq/grace').seq).toBe(12);
			unsub();
			timers.fire();
		});
	});

	it('frames held behind a jitter window after a truncated replay marker stay unapplied once it refetches', async () => {
		await withHeldFrames(async (mod, frames, runtime) => {
			const timers = holdLongTimers(runtime);
			const s = await open(mod.__stream, 'fq/jtrunc', { merge: 'crud', key: 'id' }, { topic: 'fq-jtrunc', key: 'id', data: [{ id: 1 }], seq: 10 });
			simulateTopicMessage('fq-jtrunc', { event: 'created', data: { id: 2 }, seq: 11, j: 60000 });
			simulateTopicMessage('fq-jtrunc', { event: 'end', data: { reqId: 'r1', truncated: true } });
			simulateTopicMessage('fq-jtrunc', { event: 'created', data: { id: 3, v: 'stale' }, seq: 12 });
			timers.fire();
			await flush();
			const refetch = requestFor('fq/jtrunc');
			expect(refetch.seq).toBeUndefined();
			simulateRpcResponse(refetch.id, { ok: true, data: [{ id: 1 }, { id: 2 }, { id: 3, v: 'fresh' }], topic: 'fq-jtrunc', merge: 'crud', key: 'id', seq: 12 });
			frames.run();
			expect(s.last()).toEqual([{ id: 1 }, { id: 2 }, { id: 3, v: 'fresh' }]);
			s.unsub();
		});
	});

	it('a gap marker still asks for a full snapshot when frames were waiting', async () => {
		await withHeldFrames(async (mod, frames) => {
			const s = await open(mod.__stream, 'fq/gap', { merge: 'crud', key: 'id' }, { topic: 'fq-gap', key: 'id', data: [{ id: 1 }], seq: 10 });
			simulateTopicMessage('fq-gap', { topic: 'fq-gap', event: 'created', data: { id: 2 }, seq: 11 });
			simulateTopicMessage('fq-gap', { topic: 'fq-gap', event: '__realtime.gap', data: { source: 'test' }, sourceGap: true });
			await sleep(20);
			const refetch = requestFor('fq/gap');
			expect(refetch.seq).toBeUndefined();
			simulateRpcResponse(refetch.id, { ok: true, data: [{ id: 1 }, { id: 2, v: 'snapshot' }], topic: 'fq-gap', merge: 'crud', key: 'id', seq: 12 });
			frames.run();
			expect(s.last()).toEqual([{ id: 1 }, { id: 2, v: 'snapshot' }]);
			s.unsub();
		});
	});

	it('requires the adapter sourceGap mark, preserving cursors and ordinary delivery', async () => {
		const mod = await import('../src/client.js');
		const allRequests = () => sendQueuedFn.mock.calls.flatMap(([f]) => (Array.isArray(f?.batch) ? f.batch : (f?.rpc ? [f] : [])));
		const crud = await open(mod.__stream, 'sg/crud', { merge: 'crud', key: 'id' }, { topic: 'sg-topic', key: 'id', data: [{ id: 1 }], seq: 10, version: 'v10' });
		const setStream = await open(mod.__stream, 'sg/set', { merge: 'set' }, { topic: 'sg-topic', data: { mode: 'init' }, seq: 10, version: 'v10' });
		const latest = await open(mod.__stream, 'sg/latest', { merge: 'latest' }, { topic: 'sg-topic', data: [{ n: 0 }], seq: 10, version: 'v10' });
		try {
			const cInit = allRequests().filter((r) => r.rpc === 'sg/crud').at(-1);
			const sInit = allRequests().filter((r) => r.rpc === 'sg/set').at(-1);
			const callsBefore = sendQueuedFn.mock.calls.length;
			simulateTopicMessage('sg-topic', { topic: 'sg-topic', event: '__realtime.gap', data: { source: 'unmarked' } });
			simulateTopicMessage('sg-topic', { topic: 'sg-topic', event: '__realtime.gap', data: { source: 'false-flag' }, sourceGap: false });
			simulateTopicMessage('sg-topic', { topic: 'sg-topic', event: '__realtime.gap', data: { source: 'truthy-num' }, sourceGap: 1 });
			await sleep(20);

			// No resync RPC was triggered by unmarked or non-boolean-true frames.
			expect(sendQueuedFn.mock.calls.length).toBe(callsBefore);
			// Ordinary delivery received the non-gap events on set and latest streams.
			expect(setStream.last()).toEqual({ source: 'truthy-num' });
			expect(latest.last()).toEqual([{ n: 0 }, { source: 'unmarked' }, { source: 'false-flag' }, { source: 'truthy-num' }]);
			expect(crud.last()).toEqual([{ id: 1 }]);

			// Reconnect proves resume cursors were NOT dropped.
			simulateStatus('disconnected');
			simulateStatus('open');
			await sleep(250);
			const cResume = allRequests().filter((r) => r.rpc === 'sg/crud').at(-1);
			const sResume = allRequests().filter((r) => r.rpc === 'sg/set').at(-1);
			expect(cResume.id).not.toBe(cInit.id);
			expect(cResume.seq).toBe(10);
			expect(cResume.version).toBe('v10');
			expect(sResume.id).not.toBe(sInit.id);
			expect(sResume.seq).toBe(10);
			expect(sResume.version).toBe('v10');
		} finally {
			latest.unsub();
			setStream.unsub();
			crud.unsub();
		}
	});

	it('a truncated replay still asks for a full snapshot when frames were waiting', async () => {
		await withHeldFrames(async (mod, frames) => {
			const s = await open(mod.__stream, 'fq/truncated', { merge: 'crud', key: 'id' }, { topic: 'fq-truncated', key: 'id', data: [{ id: 1 }], seq: 10 });
			simulateTopicMessage('fq-truncated', { event: 'created', data: { id: 2 }, seq: 11 });
			simulateTopicMessage('fq-truncated', { event: 'end', data: { reqId: 'r1', truncated: true } });
			await flush();
			const refetch = requestFor('fq/truncated');
			expect(refetch.seq).toBeUndefined();
			simulateRpcResponse(refetch.id, { ok: true, data: [{ id: 1 }, { id: 2, v: 'snapshot' }], topic: 'fq-truncated', merge: 'crud', key: 'id', seq: 12 });
			frames.run();
			expect(s.last()).toEqual([{ id: 1 }, { id: 2, v: 'snapshot' }]);
			s.unsub();
		});
	});

	it('observes a replay marker exactly once during an unjittered production cursor burst', async () => {
		vi.stubEnv('PROD', true);
		try {
			await withHeldFrames(async (mod, frames) => {
				const s = await open(mod.__stream, 'fq/cmarker', { merge: 'cursor' }, { topic: 'fq-cmarker', seq: 10 });
				simulateTopicMessage('fq-cmarker', { event: 'update', data: { key: 'u', x: 1 }, seq: 11 });
				const marker = vi.fn(() => 'replay');
				simulateTopicMessage('fq-cmarker', { event: 'end', data: { get reqId() { return marker(); }, truncated: true } });
				await flush();
				expect(marker).toHaveBeenCalledTimes(1);
				const refetch = requestFor('fq/cmarker');
				expect(refetch.seq).toBeUndefined();
				simulateRpcResponse(refetch.id, { ok: true, data: [{ key: 'u', x: 9 }], topic: 'fq-cmarker', merge: 'cursor', seq: 12 });
				frames.run();
				expect(s.last()).toEqual([{ key: 'u', x: 9 }]);
				s.unsub();
			});
		} finally { vi.unstubAllEnvs(); }
	});

	it('reloads without a cursor on a truncated replay end marker and ignores a complete one', async () => {
		const mod = await import('../src/client.js');
		const s = await open(mod.__stream, 'fq/replay-end', { merge: 'crud', key: 'id' }, {
			topic: 'fq-replay-end', key: 'id', data: [{ id: 1, v: 'old' }], seq: 10, epoch: 'ep1'
		});
		try {
			const before = sendQueuedFn.mock.calls.length;
			simulateTopicMessage('__replay:fq-replay-end', { event: 'end', data: { reqId: 'r-ok' } });
			simulateTopicMessage('__replay:fq-replay-end', { event: 'end', data: { reqId: 'r-false', truncated: false } });
			simulateTopicMessage('__replay:fq-replay-end', { event: 'end', data: null });
			await sleep(20);
			expect(sendQueuedFn.mock.calls.length).toBe(before);

			simulateTopicMessage('__replay:fq-replay-end', { event: 'end', data: { reqId: 'r-trunc', truncated: true } });
			await sleep(20);
			const refetch1 = requestFor('fq/replay-end');
			expect(refetch1.seq).toBeUndefined();
			expect(refetch1.epoch).toBeUndefined();
			simulateRpcResponse(refetch1.id, {
				ok: true, data: [{ id: 1, v: 'fresh-1' }], topic: 'fq-replay-end', merge: 'crud', key: 'id', seq: 20, epoch: 'ep2'
			});
			expect(s.last()).toEqual([{ id: 1, v: 'fresh-1' }]);

			simulateTopicMessage('__replay:fq-replay-end', { event: 'end', data: { truncated: true } });
			await sleep(20);
			const refetch2 = requestFor('fq/replay-end');
			expect(refetch2.id).not.toBe(refetch1.id);
			expect(refetch2.seq).toBeUndefined();
			expect(refetch2.epoch).toBeUndefined();
			simulateRpcResponse(refetch2.id, {
				ok: true, data: [{ id: 1, v: 'fresh-2' }], topic: 'fq-replay-end', merge: 'crud', key: 'id', seq: 30, epoch: 'ep3'
			});
			expect(s.last()).toEqual([{ id: 1, v: 'fresh-2' }]);
		} finally { s.unsub(); }
	});

	it('does not read application request ids as replay markers during a production cursor burst', async () => {
		vi.stubEnv('PROD', true);
		try {
			await withHeldFrames(async (mod, frames) => {
				const s = await open(mod.__stream, 'fq/cgetter', { merge: 'cursor' }, { topic: 'fq-cgetter' });
				simulateTopicMessage('fq-cgetter', { event: 'update', data: { key: 'before' } });
				const marker = vi.fn(() => { s.store.hydrate([{ key: 'hydrated' }]); });
				simulateTopicMessage('fq-cgetter', { event: 'update', data: { key: 'after', get reqId() { return marker(); } } });
				expect(marker).not.toHaveBeenCalled();
				frames.run();
				expect(s.last().map(row => row.key)).toEqual(['before', 'after']);
				s.unsub();
			});
		} finally { vi.unstubAllEnvs(); }
	});

	it('merges a ready jitter cursor burst without holding its samples for a second queue', async () => {
		await withHeldFrames(async (mod, frames, runtime) => {
			const timers = holdLongTimers(runtime);
			const s = await open(mod.__stream, 'fq/cjready', { merge: 'cursor' }, { topic: 'fq-cjready' });
			const key = vi.fn(() => 'peer');
			simulateTopicMessage('fq-cjready', { event: 'update', data: { get key() { return key(); }, x: 1 }, j: 60000 });
			key.mockClear(); // The jitter byte estimate already read this property.
			timers.fire();
			expect(key).toHaveBeenCalled();
			expect(s.store.current).toEqual([]);
			expect(frames.run()).toBe(1);
			expect(s.last().map(row => row.x)).toEqual([1]);
			s.unsub();
		});
	});

	it('merges an expiring jittered cursor burst after earlier samples and publishes it once', async () => {
		await withHeldFrames(async (mod, frames, runtime) => {
			const timers = holdLongTimers(runtime);
			const s = await open(mod.__stream, 'fq/cjitter', { merge: 'cursor' }, { topic: 'fq-cjitter' });
			const seen = s.values.length;
			simulateTopicMessage('fq-cjitter', { event: 'update', data: { key: 'first', x: 1 } });
			simulateTopicMessage('fq-cjitter', { event: 'remove', data: { key: 'first' }, j: 60000 });
			simulateTopicMessage('fq-cjitter', { event: 'update', data: { key: 'second', x: 2 } });
			timers.fire();
			expect(s.values).toHaveLength(seen);
			simulateTopicMessage('fq-cjitter', { event: 'update', data: { key: 'first', x: 3 } });
			expect(frames.run()).toBe(1);
			expect(s.values).toHaveLength(seen + 1);
			expect(s.last()).toEqual([{ key: 'second', x: 2 }, { key: 'first', x: 3 }]);
			s.unsub();
		});
	});

	it('cursor samples across a remove in one frame end where they would one at a time', async () => {
		await withHeldFrames(async (mod, frames) => {
			const s = await open(mod.__stream, 'fq/cremove', { merge: 'cursor' }, { topic: 'fq-cremove' });
			simulateTopicMessage('fq-cremove', { event: 'update', data: { key: 'u1', x: 9, _p: 'a', _n: 9 } });
			simulateTopicMessage('fq-cremove', { event: 'remove', data: { key: 'u1' } });
			simulateTopicMessage('fq-cremove', { event: 'update', data: { key: 'u1', x: 1, _p: 'a', _n: 1 } });
			frames.run();
			expect(s.last()).toEqual([{ key: 'u1', x: 1, _p: 'a', _n: 1 }]);
			s.unsub();
		});
	});

	it('rowVersion: a stale write that arrives last in a frame does not hide a newer one before it', async () => {
		await withHeldFrames(async (mod, frames) => {
			const s = await open(mod.__stream, 'fq/rowversion', { merge: 'crud', key: 'id' }, { topic: 'fq-rowversion', key: 'id', rowVersion: 'rev', data: [{ id: 'a', rev: 5 }] });
			simulateTopicMessage('fq-rowversion', { event: 'updated', data: { id: 'a', rev: 7 } });
			simulateTopicMessage('fq-rowversion', { event: 'updated', data: { id: 'a', rev: 4 } });
			frames.run();
			expect(s.last()).toEqual([{ id: 'a', rev: 7 }]);
			s.unsub();
		});
	});

	// Each merge mode, a random run of received frames, optimistic changes and
	// mutates that settle or fail. The browser client, with animation frames
	// and microtask drains at random points, must reach the value the client
	// that applies every frame on arrival reaches, after every animation frame
	// and at the end.
	const keyOf = fc.constantFrom('a', 'b', 'c', 'd', 'e');
	const token = fc.option(fc.record({ _p: fc.constantFrom('p', 'q'), _n: fc.integer({ min: 1, max: 6 }) }), { nil: undefined });
	// Exercise binary and nested values alongside ordinary events.
	const deep = fc.integer({ min: 0, max: 5 });
	const withDeep = (data, d) => (d === 0 ? { ...data, heavy: true } : d === 1 ? { ...data, meta: nest(40) } : data);
	// Share a binary view across generated events.
	const HEAVY = new Uint8Array([0]);
	const copy = (data) => {
		const c = structuredClone(data);
		if (c && c.heavy === true) c.heavy = HEAVY;
		return c;
	};
	const eventsFor = {
		crud: fc.oneof(
			{
				arbitrary: fc.record({ event: fc.constantFrom('created', 'updated', 'deleted'), id: keyOf, v: fc.integer({ min: 0, max: 9 }), rev: fc.option(fc.integer({ min: 0, max: 6 }), { nil: undefined }), d: deep })
					.map(({ event, id, v, rev, d }) => ({ event, data: withDeep(rev === undefined ? { id, v } : { id, v, rev }, d) })),
				weight: 9
			},
			{ arbitrary: fc.uniqueArray(keyOf, { maxLength: 2 }).map((ids) => ({ event: 'refreshed', data: ids.map((id) => ({ id, v: -1 })) })), weight: 1 }
		),
		cursor: fc.oneof(
			{
				arbitrary: fc.record({ key: keyOf, x: fc.integer({ min: 0, max: 9 }), t: token, d: deep })
					.map(({ key, x, t, d }) => ({ event: 'update', data: withDeep({ key, x, ...(t || {}) }, d) })),
				weight: 8
			},
			{ arbitrary: keyOf.map((key) => ({ event: 'remove', data: { key } })), weight: 2 },
			{ arbitrary: fc.uniqueArray(keyOf, { maxLength: 2 }).map((keys) => ({ event: 'set', data: keys.map((key) => ({ key, x: -1 })) })), weight: 1 }
		),
		presence: fc.oneof(
			{
				arbitrary: fc.record({ key: keyOf, typing: fc.boolean(), t: token, d: deep })
					.map(({ key, typing, t, d }) => ({ event: 'update', data: withDeep({ key, typing, ...(t || {}) }, d) })),
				weight: 5
			},
			{ arbitrary: fc.record({ key: keyOf, name: fc.constantFrom('A', 'B') }).map(({ key, name }) => ({ event: 'join', data: { key, data: { name } } })), weight: 3 },
			{ arbitrary: keyOf.map((key) => ({ event: 'leave', data: { key } })), weight: 2 }
		),
		latest: fc.record({ n: fc.integer({ min: 0, max: 99 }), d: deep }).map(({ n, d }) => ({ event: 'msg', data: withDeep({ n }, d) })),
		set: fc.record({ n: fc.integer({ min: 0, max: 99 }), d: deep }).map(({ n, d }) => ({ event: 'set', data: withDeep({ n }, d) }))
	};
	const action = (eventArb) => fc.oneof(
		{ arbitrary: eventArb.map((envelope) => ({ kind: 'frame', envelope })), weight: 12 },
		{ arbitrary: fc.constant({ kind: 'animation-frame' }), weight: 4 },
		{ arbitrary: fc.constant({ kind: 'microtask' }), weight: 3 },
		{ arbitrary: eventArb.map((envelope) => ({ kind: 'optimistic', envelope })), weight: 1 },
		{ arbitrary: eventArb.map((envelope) => ({ kind: 'mutate', envelope })), weight: 1 },
		{ arbitrary: fc.boolean().map((ok) => ({ kind: 'settle', ok })), weight: 1 }
	);
	let run = 0;

	for (const [merge, eventArb] of Object.entries(eventsFor)) {
		for (const rowVersion of merge === 'crud' ? [undefined, 'rev'] : [undefined]) {
			it(`property: ${merge}${rowVersion ? ' with rowVersion' : ''} reaches the value applying each frame on arrival reaches`, async () => {
				// A broken invariant inside a browser frame is reported, not thrown:
				// a run passes only when nothing was reported on either client.
				const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
				try {
					await withReported((reported) => withHeldFrames(async (mod, frames) => {
						// Frames the browser stream deferred to an animation frame: none would
						// mean it applied everything on arrival and compared Node with Node.
						let deferred = 0;
						const envelopeCopy = (envelope) => ({ event: envelope.event, data: copy(envelope.data) });
						await fc.assert(
							fc.asyncProperty(fc.array(action(eventArb), { maxLength: 40 }), async (script) => {
								reported.mockClear();
								errors.mockClear();
								const id = ++run;
								const options = merge === 'crud' ? { merge, key: 'id' } : { merge };
								const response = { key: merge === 'crud' ? 'id' : undefined, rowVersion, max: 20, data: merge === 'set' ? null : [] };
								const node = await open(__stream, 'fq/node' + id, options, { ...response, topic: 'fq-node-' + id });
								const browser = await open(mod.__stream, 'fq/browser' + id, options, { ...response, topic: 'fq-browser-' + id });
								/** @type {{ resolve: Function, reject: Function, done: Promise<unknown> }[][]} */
								const pending = [];
								const start = () => {
									let resolve, reject;
									const call = new Promise((res, rej) => { resolve = res; reject = rej; });
									return { resolve, reject, call };
								};
								for (const step of script) {
									if (step.kind === 'frame') {
										simulateTopicMessage('fq-node-' + id, envelopeCopy(step.envelope));
										simulateTopicMessage('fq-browser-' + id, envelopeCopy(step.envelope));
									} else if (step.kind === 'animation-frame') {
										// A browser runs pending microtasks before it renders a frame.
										await flush();
										deferred += frames.run();
										expect(browser.last()).toEqual(node.last());
									} else if (step.kind === 'microtask') {
										await flush();
									} else if (step.kind === 'optimistic') {
										node.store.optimistic(step.envelope.event, copy(step.envelope.data));
										browser.store.optimistic(step.envelope.event, copy(step.envelope.data));
									} else if (step.kind === 'mutate') {
										const pair = [node, browser].map((s) => {
											const c = start();
											const done = s.store.mutate(() => c.call, { event: step.envelope.event, data: copy(step.envelope.data) }).catch(() => {});
											return { resolve: c.resolve, reject: c.reject, done };
										});
										pending.push(pair);
									} else if (step.kind === 'settle' && pending.length > 0) {
										const pair = /** @type {any} */ (pending.shift());
										for (const c of pair) step.ok ? c.resolve('ok') : c.reject(new Error('refused'));
										await Promise.all(pair.map((c) => c.done));
									}
								}
								for (const pair of pending) {
									for (const c of pair) c.resolve('ok');
									await Promise.all(pair.map((c) => c.done));
								}
								await flush();
								deferred += frames.run();
								expect(browser.last()).toEqual(node.last());
								node.unsub();
								browser.unsub();
								await flush();
								expect(reported).not.toHaveBeenCalled();
								expect(errors).not.toHaveBeenCalled();
							}),
							{ numRuns: 200 }
						);
						expect(deferred).toBeGreaterThan(0);
					}));
				} finally {
					errors.mockRestore();
				}
			}, 60000);
		}
	}
});

describe('__stream() hidden tab frame flush', () => {
	async function withHiddenTabHarness(body) {
		vi.useFakeTimers();
		const rafCallbacks = new Map();
		let nextRafId = 0;
		const visibilityListeners = new Set();
		const hadWindow = 'window' in globalThis;
		const hadDocument = 'document' in globalThis;
		const origWindow = globalThis.window;
		const origDocument = globalThis.document;
		const origRaf = globalThis.requestAnimationFrame;
		const origCancel = globalThis.cancelAnimationFrame;

		const doc = {
			hidden: false,
			addEventListener(type, fn) {
				if (type === 'visibilitychange') visibilityListeners.add(fn);
			},
			removeEventListener(type, fn) {
				if (type === 'visibilitychange') visibilityListeners.delete(fn);
			}
		};
		const setHidden = (hidden) => {
			doc.hidden = hidden;
			for (const fn of [...visibilityListeners]) fn();
		};

		if (!hadWindow) globalThis.window = /** @type {any} */ ({});
		globalThis.document = /** @type {any} */ (doc);
		globalThis.requestAnimationFrame = (cb) => {
			const id = ++nextRafId;
			rafCallbacks.set(id, cb);
			return id;
		};
		globalThis.cancelAnimationFrame = (id) => {
			rafCallbacks.delete(id);
		};

		try {
			vi.resetModules();
			const mod = await import('../src/client.js');
			const runRaf = () => {
				const entries = [...rafCallbacks.entries()];
				rafCallbacks.clear();
				for (const [, cb] of entries) cb(0);
				return entries.length;
			};
			await body({ mod, setHidden, runRaf, rafCallbacks, visibilityListeners });
		} finally {
			globalThis.requestAnimationFrame = origRaf;
			globalThis.cancelAnimationFrame = origCancel;
			if (hadDocument) globalThis.document = origDocument; else delete globalThis.document;
			if (hadWindow) globalThis.window = origWindow; else delete globalThis.window;
			vi.useRealTimers();
		}
	}

	it('publishes pending updates on a one-second timer while document.hidden is true without animation frames', async () => {
		await withHiddenTabHarness(async ({ mod, setHidden, rafCallbacks, visibilityListeners }) => {
			setHidden(true);
			const stream = mod.__stream('hidden/unread', { merge: 'set' });
			const seen = [];
			const off = stream.subscribe(v => seen.push(v));
			try {
				await vi.advanceTimersByTimeAsync(0);
				const req = sendQueuedFn.mock.calls.at(-1)[0];
				simulateRpcResponse(req.id, { ok: true, topic: 'hidden:unread', merge: 'set', data: 0, seq: 1 });
				expect(seen).toEqual([undefined, 0]);

				simulateTopicMessage('hidden:unread', { event: 'set', data: 1, seq: 2 });
				simulateTopicMessage('hidden:unread', { event: 'set', data: 2, seq: 3 });
				simulateTopicMessage('hidden:unread', { event: 'set', data: 3, seq: 4 });
				expect(rafCallbacks.size).toBe(0);
				expect(stream.current).toBe(0);

				await vi.advanceTimersByTimeAsync(999);
				expect(stream.current).toBe(0);

				await vi.advanceTimersByTimeAsync(1);
				expect(stream.current).toBe(3);
				expect(seen).toEqual([undefined, 0, 3]);
				expect(visibilityListeners.size).toBe(0);
			} finally {
				off();
			}
		});
	});

	it('promotes a value already waiting for an animation frame to the one-second timer when the tab becomes hidden', async () => {
		await withHiddenTabHarness(async ({ mod, setHidden, rafCallbacks, visibilityListeners }) => {
			const stream = mod.__stream('hidden/promote', { merge: 'set' });
			const seen = [];
			const off = stream.subscribe(v => seen.push(v));
			try {
				await vi.advanceTimersByTimeAsync(0);
				const req = sendQueuedFn.mock.calls.at(-1)[0];
				simulateRpcResponse(req.id, { ok: true, topic: 'hidden:promote', merge: 'set', data: 'a', seq: 1 });

				simulateTopicMessage('hidden:promote', { event: 'set', data: 'b', seq: 2 });
				expect(rafCallbacks.size).toBe(1);
				expect(stream.current).toBe('a');

				// Tab hides before the animation frame fires: rAF is cancelled and the 1s timer takes over.
				setHidden(true);
				expect(rafCallbacks.size).toBe(0);
				expect(stream.current).toBe('a');

				await vi.advanceTimersByTimeAsync(1000);
				expect(stream.current).toBe('b');
				expect(seen.at(-1)).toBe('b');
				expect(visibilityListeners.size).toBe(0);
			} finally {
				off();
			}
		});
	});

	it('switches a pending hidden-tab timer back to an animation frame when the tab becomes visible again', async () => {
		await withHiddenTabHarness(async ({ mod, setHidden, runRaf, rafCallbacks, visibilityListeners }) => {
			setHidden(true);
			const stream = mod.__stream('hidden/resume', { merge: 'set' });
			const seen = [];
			const off = stream.subscribe(v => seen.push(v));
			try {
				await vi.advanceTimersByTimeAsync(0);
				const req = sendQueuedFn.mock.calls.at(-1)[0];
				simulateRpcResponse(req.id, { ok: true, topic: 'hidden:resume', merge: 'set', data: 'a', seq: 1 });

				simulateTopicMessage('hidden:resume', { event: 'set', data: 'b', seq: 2 });
				expect(rafCallbacks.size).toBe(0);

				await vi.advanceTimersByTimeAsync(200);
				expect(stream.current).toBe('a');

				setHidden(false);
				expect(rafCallbacks.size).toBe(1);
				expect(runRaf()).toBe(1);
				expect(stream.current).toBe('b');
				expect(seen).toEqual([undefined, 'a', 'b']);
				expect(visibilityListeners.size).toBe(0);
				expect(vi.getTimerCount()).toBe(0);

				// Advancing past the original 1s deadline does not fire a stale timer.
				await vi.advanceTimersByTimeAsync(1000);
				expect(seen).toEqual([undefined, 'a', 'b']);
			} finally {
				off();
			}
		});
	});

	it('cancels the hidden-tab timer and detaches visibility listener on attach/detach without flushing', async () => {
		await withHiddenTabHarness(async ({ mod, setHidden, visibilityListeners }) => {
			setHidden(true);
			const stream = mod.__stream('hidden/detach', { merge: 'set' });
			const ready = stream.attach();
			await vi.advanceTimersByTimeAsync(0);
			const req = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(req.id, { ok: true, topic: 'hidden:detach', merge: 'set', data: 0, seq: 1 });
			await ready;
			expect(stream.current).toBe(0);

			simulateTopicMessage('hidden:detach', { event: 'set', data: 1, seq: 2 });
			expect(visibilityListeners.size).toBe(1);
			expect(vi.getTimerCount()).toBe(1);

			stream.detach();
			await vi.advanceTimersByTimeAsync(0);
			expect(stream.current).toBeUndefined();
			expect(visibilityListeners.size).toBe(0);
			expect(vi.getTimerCount()).toBe(0);

			await vi.advanceTimersByTimeAsync(2000);
			expect(stream.current).toBeUndefined();
		});
	});

	it('cancels the hidden-tab timer and detaches visibility listener on immediate cleanup when resumeGraceMs is 0', async () => {
		await withHiddenTabHarness(async ({ mod, setHidden, visibilityListeners }) => {
			mod.configure({ resumeGraceMs: 0 });
			setHidden(true);
			const stream = mod.__stream('hidden/nograce', { merge: 'set' });
			const seen = [];
			const off = stream.subscribe(v => seen.push(v));
			await vi.advanceTimersByTimeAsync(0);
			const req = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(req.id, { ok: true, topic: 'hidden:nograce', merge: 'set', data: 0, seq: 1 });

			simulateTopicMessage('hidden:nograce', { event: 'set', data: 1, seq: 2 });
			expect(visibilityListeners.size).toBe(1);
			expect(vi.getTimerCount()).toBe(1);

			off();
			await vi.advanceTimersByTimeAsync(0);
			expect(stream.current).toBeUndefined();
			expect(visibilityListeners.size).toBe(0);
			expect(vi.getTimerCount()).toBe(0);

			await vi.advanceTimersByTimeAsync(2000);
			expect(seen).toEqual([undefined, 0]);
		});
	});

	it('drains the pending hidden-tab update and cancels its timer on grace release, optimistic edit, and 1024-frame burst', async () => {
		await withHiddenTabHarness(async ({ mod, setHidden, visibilityListeners }) => {
			setHidden(true);
			const stream = mod.__stream('hidden/drain', { merge: 'set' });
			const off = stream.subscribe(() => {});
			await vi.advanceTimersByTimeAsync(0);
			const req = sendQueuedFn.mock.calls.at(-1)[0];
			simulateRpcResponse(req.id, { ok: true, topic: 'hidden:drain', merge: 'set', data: 0, seq: 1 });

			// Optimistic edit flushes pending hidden-tab frame and cancels the 1s timer.
			simulateTopicMessage('hidden:drain', { event: 'set', data: 1, seq: 2 });
			expect(vi.getTimerCount()).toBe(1);
			const rollback = stream.optimistic('set', 99);
			expect(stream.current).toBe(99);
			expect(visibilityListeners.size).toBe(0);
			expect(vi.getTimerCount()).toBe(0);
			rollback();
			expect(stream.current).toBe(1);

			// 1,024 arrivals in a hidden tab drain in a microtask and cancel the 1s timer.
			for (let i = 0; i < 1024; i++) {
				simulateTopicMessage('hidden:drain', { event: 'set', data: 10 + i, seq: 3 + i });
			}
			await Promise.resolve();
			expect(stream.current).toBe(1033);
			expect(visibilityListeners.size).toBe(0);
			expect(vi.getTimerCount()).toBe(0);

			// Grace release drains pending hidden-tab update into retained state and clears timer.
			simulateTopicMessage('hidden:drain', { event: 'set', data: 2000, seq: 1027 });
			expect(visibilityListeners.size).toBe(1);
			off();
			await vi.advanceTimersByTimeAsync(0);
			expect(visibilityListeners.size).toBe(0);
			expect(stream.current).toBe(2000);
		});
	});
});
