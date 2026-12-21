import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import ts from 'typescript';
import { get } from 'svelte/store';
import { connect } from 'svelte-adapter-uws/client';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { __stream } from '../src/client.js';
import { createTestContext, createTestEnv } from '../src/testing.js';
import { subscribeAt } from '../src/testing-client.js';
import { live, LiveError, __register, __registerWebhookOut, _prepareHmr, _resetLifecycle, _unregisterForTest, realtime } from '../src/server.js';
import { _topicWsCounts, _topicStaleWatch, webhookOutRegistry } from '../src/server/state.js';
import { runLiveSim, runSmoothSim, runCrdtConvergence } from '../src/sim.js';
import { now as runtimeNow } from '../src/shared/runtime.js';

const envs = [];
function makeEnv(options) {
	const env = createTestEnv(options);
	envs.push(env);
	return env;
}

afterEach(() => {
	vi.useRealTimers();
	for (const env of envs.splice(0)) env.cleanup();
});

describe('createTestContext() LiveContext parity', () => {
	it('provides all LiveContext members with production fallback semantics and 0-arg helpers', async () => {
		const ctx = createTestContext({ user: { id: 'u1' } });
		expect(typeof ctx.now()).toBe('number');
		expect(typeof ctx.random.float()).toBe('number');
		expect(typeof ctx.random.u32()).toBe('number');
		expect(typeof ctx.random.uuid()).toBe('string');
		expect(ctx.random.bytes(4)).toBeInstanceOf(Uint8Array);
		const stamp = ctx.hlc();
		expect(typeof stamp.wall).toBe('number');
		expect(typeof stamp.logical).toBe('number');

		expect(ctx.skip('key', 1000)).toBe(false);
		expect(ctx.skip()).toBe(false);
		expect(ctx.shed()).toBe(false);
		expect(ctx.signal()).toBe(true);
		expect(ctx.throttle()).toBeUndefined();
		expect(ctx.debounce()).toBeUndefined();
		expect(ctx.publishThrottled()).toBeUndefined();
		expect(ctx.publishDebounced()).toBeUndefined();

		const published = [];
		ctx.publish = (topic, event, data, opts) => {
			published.push({ topic, event, data, opts });
			return true;
		};
		ctx.tenant('acme').publish('orders', 'created', { id: 1 });
		expect(published).toEqual([{ topic: '@t/acme/orders', event: 'created', data: { id: 1 }, opts: undefined }]);

		// ctx.tenant(id).publish() passes through ctx.batch(fn) immediately even on rollback
		expect(() => ctx.batch((c) => {
			c.publish('buffered', 'created', { id: 0 });
			c.tenant('acme').publish('audit', 'logged', { id: 2 });
			throw new Error('rollback');
		})).toThrow('rollback');
		expect(published).toEqual([
			{ topic: '@t/acme/orders', event: 'created', data: { id: 1 }, opts: undefined },
			{ topic: '@t/acme/audit', event: 'logged', data: { id: 2 }, opts: undefined }
		]);

		const throttled = [];
		const debounced = [];
		ctx.publishThrottled = (...args) => throttled.push(args);
		ctx.publishDebounced = (...args) => debounced.push(args);
		ctx.shared.publishThrottled('feed', 'tick', 1, 50);
		ctx.shared.publishDebounced('feed', 'idle', 2, 100);
		expect(throttled).toEqual([['@s/feed', 'tick', 1, 50, undefined]]);
		expect(debounced).toEqual([['@s/feed', 'idle', 2, 100, undefined]]);

		await expect(ctx.compensate()).rejects.toMatchObject({ code: 'VALIDATION' });
		expect(() => ctx.setAlarm(Date.now() + 1000)).toThrow(/setAlarm/);
		expect(() => ctx.deleteAlarm()).toThrow(/deleteAlarm/);
		expect(ctx.getAlarm()).toBeNull();

		const customNow = () => 123456789;
		const customCtx = createTestContext({ platform: { now: customNow } });
		expect(customCtx.now()).toBe(123456789);
	});

	it('is strictly assignable to LiveContext under strictNullChecks while allowing 0-arg calls', { timeout: 30_000 }, () => {
		const file = resolve(import.meta.dirname, 'testing-context-parity-check.ts').replaceAll('\\', '/');
		const source = `
import type { LiveContext } from '../src/server.js';
import { createTestContext, type TestContext } from '../src/testing.js';

declare function takesLive(ctx: LiveContext): void;
const ctx: TestContext = createTestContext({ user: { id: 'u1' } });
const liveCtx: LiveContext = ctx;
takesLive(ctx);
takesLive(createTestContext());
takesLive(createTestContext({ user: null, ws: null }));

const ts: number = ctx.now();
const r: number = ctx.random.float();
const u: number = ctx.random.u32();
const s: boolean = ctx.skip('k', 50);
const s0: boolean = ctx.skip();
const sh: boolean = ctx.shed();
const sig: boolean = ctx.signal();
const reqId: string = ctx.requestId;
ctx.throttle();
ctx.debounce();
ctx.publishThrottled('t', 'e', {}, 10);
ctx.publishDebounced('t', 'e', {}, 10);
ctx.tenant('acme').publish('t', 'e', {});
const h = ctx.hlc();
const alarm = ctx.getAlarm();
ctx.batch((c) => {
	const innerSkip: boolean = c.skip();
	c.throttle();
	c.debounce();
	c.publishThrottled();
	c.publishDebounced();
	const innerShed: boolean = c.shed();
	const innerSig: boolean = c.signal();
	const innerReq: string = c.requestId;
	void innerSkip; void innerShed; void innerSig; void innerReq;
});
const narrowed = createTestContext<{ id: string }>({ user: { id: 'u2' } });
const narrowedId: string = narrowed.user.id;
void liveCtx; void ts; void r; void u; void s; void s0; void sh; void sig; void reqId; void h; void alarm; void narrowedId;
`;
		const options = {
			noEmit: true,
			strict: true,
			strictNullChecks: true,
			skipLibCheck: true,
			target: ts.ScriptTarget.ES2022,
			module: ts.ModuleKind.NodeNext,
			moduleResolution: ts.ModuleResolutionKind.NodeNext
		};
		const host = ts.createCompilerHost(options);
		const getSourceFile = host.getSourceFile.bind(host);
		host.getSourceFile = (name, ...args) => name === file
			? ts.createSourceFile(name, source, options.target, true)
			: getSourceFile(name, ...args);
		const program = ts.createProgram([file], options, host);
		const diagnostics = ts.getPreEmitDiagnostics(program)
			.map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '));
		expect(diagnostics).toEqual([]);
	});
});

describe('createTestEnv().cleanup() server state teardown', () => {
	it('drains topic subscriber counts, onUnsubscribe hooks, and staleAfterMs timers without disconnecting surviving handles', async () => {
		vi.useFakeTimers();
		const env = makeEnv();
		let loads = 0;
		const unsubs = [];
		env.register('feed', {
			items: live.stream('cleanup-stale-topic', async () => {
				loads++;
				return [loads];
			}, {
				staleAfterMs: 500,
				onUnsubscribe: (_ctx, topic, remaining) => { unsubs.push({ topic, remaining }); }
			}),
			ping: live(() => 'pong')
		});

		const client = env.connect({ id: 'u1' });
		const stream = client.subscribe('feed/items');
		await vi.advanceTimersByTimeAsync(10);
		expect(stream.value).toEqual([1]);
		expect(_topicWsCounts.get('cleanup-stale-topic')?.size).toBe(1);
		expect(_topicStaleWatch.has('cleanup-stale-topic')).toBe(true);

		env.cleanup();
		expect(_topicWsCounts.has('cleanup-stale-topic')).toBe(false);
		expect(_topicStaleWatch.has('cleanup-stale-topic')).toBe(false);
		await vi.advanceTimersByTimeAsync(0);
		expect(unsubs).toEqual([{ topic: 'cleanup-stale-topic', remaining: 0 }]);

		await vi.advanceTimersByTimeAsync(2000);
		expect(loads).toBe(1);

		// Surviving client handle remains callable after cleanup()
		await expect(client.call('feed/ping')).resolves.toBe('pong');

		// Disconnecting a surviving handle after cleanup() must not drive connections negative
		client.disconnect();
		client.disconnect();
		expect(env.platform.connections).toBe(0);
	});

	it('releases room presence and active upload slots on env.cleanup() without calling client.disconnect()', async () => {
		const env1 = makeEnv();
		const leaves = [];
		let uploadEntered;
		const uploadActive = new Promise((r) => { uploadEntered = r; });
		env1.register('collab', {
			room: live.room({
				topic: (_ctx, id) => 'cleanup-room:' + id,
				init: async () => [],
				presence: (ctx) => ({ id: ctx.user.id }),
				onLeave: (_ctx, topic) => { leaves.push(topic); }
			}),
			slowUpload: live.upload(async (ctx) => {
				uploadEntered();
				for await (const _chunk of ctx.stream) { /* drain until aborted */ }
				return 'done';
			}, { maxConcurrentTotal: 1, maxConcurrentPerUser: 1 })
		});

		const alice = env1.connect({ id: 'alice' });
		const dataStream = alice.subscribe('collab/room/__data', 'r1');
		await dataStream.waitFor((v) => Array.isArray(v));
		const roomStream = alice.subscribe('collab/room/__presence', 'r1');
		await roomStream.waitFor((v) => Array.isArray(v));
		expect(_topicWsCounts.get('cleanup-room:r1:presence')?.size).toBe(1);

		// Start a streaming upload that holds the sole global slot until aborted
		let unblockSource;
		const sourceBlock = new Promise((r) => { unblockSource = r; });
		async function* slowChunks() {
			yield new Uint8Array([1, 2, 3]);
			await sourceBlock;
		}
		const pendingUpload = alice.upload('collab/slowUpload', slowChunks()).catch((err) => err);
		await uploadActive;

		env1.cleanup();
		unblockSource();
		await pendingUpload;

		expect(_topicWsCounts.has('cleanup-room:r1:presence')).toBe(false);
		expect(_topicWsCounts.has('cleanup-room:r1')).toBe(false);
		await vi.waitFor(() => expect(leaves).toContain('cleanup-room:r1'));

		// A fresh environment can immediately use the global upload slot without TOO_MANY_UPLOADS
		const env2 = makeEnv();
		env2.register('files', {
			fast: live.upload(async (ctx) => {
				let total = 0;
				for await (const chunk of ctx.stream) total += chunk.byteLength;
				return total;
			}, { maxConcurrentTotal: 1, maxConcurrentPerUser: 1 })
		});
		const bob = env2.connect({ id: 'alice' });
		await expect(bob.upload('files/fast', new Uint8Array([9, 8, 7]))).resolves.toBe(3);
	});
});

describe('createTestEnv().register() for smooth, doc, and outbound webhooks + TestClient.upload()', () => {
	it('registers live.smooth() and live.doc() sub-handlers and removes them on cleanup()', async () => {
		const env = makeEnv();
		env.register('collab', {
			players: live.smooth({
				topic: 'sim-players',
				apply: (state, cmd) => ({ x: state.x + (cmd.dx || 0) }),
				initial: { x: 0 }
			}),
			notes: live.doc({ topic: 'sim-notes', guard: () => true, persistOnEmpty: false })
		});

		const alice = env.connect({ id: 'alice' });
		const smoothSync = await alice.call('collab/players/__smooth/sync', { key: 'p1', identity: 'p1' });
		expect(smoothSync).toBeDefined();

		const docSync = await alice.call('collab/notes/__doc/sync', [], 1);
		expect(docSync).toMatchObject({ topic: 'sim-notes' });

		env.cleanup();
		const fresh = makeEnv();
		await expect(fresh.connect({ id: 'bob' }).call('collab/players/__smooth/sync', { key: 'p1' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await expect(fresh.connect({ id: 'bob' }).call('collab/notes/__doc/sync', [], 1)).rejects.toMatchObject({ code: 'FORBIDDEN' });
	});

	it('registers live.webhooks.outbound(), cleans up on env.cleanup(), and restores process registrations', async () => {
		const deliveries = [];
		const server = createServer((req, res) => {
			let body = '';
			req.on('data', (chunk) => { body += chunk; });
			req.on('end', () => {
				deliveries.push({ path: req.url, body: JSON.parse(body) });
				res.writeHead(200);
				res.end('ok');
			});
		});
		await new Promise((r) => server.listen(0, '127.0.0.1', r));
		const { port } = /** @type {any} */ (server.address());
		const processUrl = `http://127.0.0.1:${port}/process`;
		const testUrl = `http://127.0.0.1:${port}/test`;
		const processHook = live.webhooks.outbound(['orders'], {
			url: processUrl,
			secret: 's'.repeat(32),
			urlMode: 'off',
			validateUrl: () => true
		});
		__registerWebhookOut('hooks/notify', processHook);
		try {
			const env = makeEnv();
			const testHook = live.webhooks.outbound(['orders'], {
				url: testUrl,
				secret: 's'.repeat(32),
				urlMode: 'off',
				validateUrl: () => true
			});
			env.register('hooks', { notify: testHook });
			expect(webhookOutRegistry.get('hooks/notify')?.config.url).toBe(testUrl);

			env.platform.publish('orders', 'created', { id: 1 });
			await vi.waitFor(() => expect(deliveries.some((d) => d.path === '/test')).toBe(true));

			env.cleanup();
			expect(webhookOutRegistry.get('hooks/notify')?.config.url).toBe(processUrl);
		} finally {
			_unregisterForTest('hooks/notify', 'webhookOut');
			await new Promise((r) => server.close(r));
		}
	});

	it('streams single-chunk, multi-chunk, Blob, ReadableStream, and AsyncIterable uploads via TestClient.upload()', async () => {
		const env = makeEnv();
		env.platform.maxPayloadLength = 4096;
		env.register('files', {
			echo: live.upload(async (ctx, label) => {
				let bytes = 0;
				let chunks = 0;
				for await (const chunk of ctx.stream) {
					bytes += chunk.byteLength;
					chunks++;
				}
				return { label, bytes, chunks, id: ctx.upload.id };
			}, { maxBufferedChunks: 4 })
		});

		const client = env.connect({ id: 'u1' });
		// Large payload spans multiple chunks and exercises receiver credit flow
		const big = new Uint8Array(20 * 1024);
		big.fill(42);
		const bigRes = await client.upload('files/echo', big, 'big');
		expect(bigRes.label).toBe('big');
		expect(bigRes.bytes).toBe(20 * 1024);
		expect(bigRes.chunks).toBeGreaterThan(4);

		// String, Blob, ReadableStream, AsyncIterable, and 0-byte payloads
		await expect(client.upload('files/echo', 'hello', 'str')).resolves.toMatchObject({ label: 'str', bytes: 5 });
		await expect(client.upload('files/echo', new Blob(['abc']), 'blob')).resolves.toMatchObject({ label: 'blob', bytes: 3 });
		const rs = new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array([1, 2]));
				controller.enqueue(new Uint8Array([3, 4, 5]));
				controller.close();
			}
		});
		await expect(client.upload('files/echo', rs, 'rs')).resolves.toMatchObject({ label: 'rs', bytes: 5 });
		async function* gen() {
			yield new Uint8Array([7]);
			yield new Uint8Array([8, 9]);
		}
		await expect(client.upload('files/echo', gen(), 'iter')).resolves.toMatchObject({ label: 'iter', bytes: 3 });
		await expect(client.upload('files/echo', new Uint8Array(0), 'empty')).resolves.toMatchObject({ label: 'empty', bytes: 0 });
	});

	it('respects small maxPayloadLength, cancels server slots on source errors, and releases ReadableStream locks on early rejection', async () => {
		const env = makeEnv();
		env.platform.maxPayloadLength = 256;
		const seenChunks = [];
		env.register('files', {
			small: live.upload(async (ctx) => {
				let total = 0;
				for await (const chunk of ctx.stream) {
					seenChunks.push(chunk.byteLength);
					total += chunk.byteLength;
				}
				return total;
			}, { maxConcurrentTotal: 1, maxConcurrentPerUser: 1 }),
			denied: live.scoped(() => false, live.upload(async (ctx) => {
				for await (const _chunk of ctx.stream) {}
				return 'never';
			}))
		});

		const client = env.connect({ id: 'u1' });
		const payload = new Uint8Array(600);
		await expect(client.upload('files/small', payload)).resolves.toBe(600);
		expect(Math.max(...seenChunks)).toBeLessThanOrEqual(256 - 10);

		// Unserializable args reject asynchronously instead of throwing synchronously
		const asyncRejection = client.upload('files/small', new Uint8Array([1]), 1n);
		await expect(asyncRejection).rejects.toThrow(TypeError);

		// Header exceeding maxPayloadLength rejects with PAYLOAD_TOO_LARGE
		await expect(client.upload('files/small', new Uint8Array([1]), 'x'.repeat(300))).rejects.toMatchObject({
			code: 'PAYLOAD_TOO_LARGE'
		});

		// Mid-upload source error sends a cancel control frame and releases server slots
		async function* failingSource() {
			yield new Uint8Array([1, 2, 3]);
			await new Promise((r) => setTimeout(r, 15));
			throw new Error('disk-read-failed');
		}
		await expect(client.upload('files/small', failingSource())).rejects.toThrow('disk-read-failed');
		await expect(client.upload('files/small', new Uint8Array([4, 5]))).resolves.toBe(2);

		// Early rejection cancels and unlocks the ReadableStream reader
		let cancelled = false;
		let pulled = 0;
		const lockedCheckStream = new ReadableStream({
			pull(controller) {
				pulled++;
				if (pulled === 1) controller.enqueue(new Uint8Array([1, 2]));
				// Stay open waiting for more data until cancelled
			},
			cancel() {
				cancelled = true;
			}
		});
		await expect(client.upload('files/denied', lockedCheckStream)).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await vi.waitFor(() => {
			expect(cancelled).toBe(true);
			expect(lockedCheckStream.locked).toBe(false);
		});
	});
});

describe('testing-client and sim resilience polish', () => {
	it('emits an accurate subscribeAt() error message without the stale dynamic-factory hint', () => {
		expect(() => subscribeAt({ subscribe() { return () => {}; } }, { schemaVersion: 1 })).toThrow(/__streamPath/);
		expect(() => subscribeAt({ subscribe() { return () => {}; } }, { schemaVersion: 1 })).not.toThrow(/If `counter` is a dynamic factory/);
	});

	it('restores the runtime seam when runLiveSim() setup throws and guards reentrancy', async () => {
		const beforeNow = runtimeNow();
		await expect(runLiveSim({ chaos: { dropRate: 2 } })).rejects.toThrow(/dropRate/);
		// Global seam must be restored (not stuck at FIXED_EPOCH = 1_700_000_000_000)
		expect(runtimeNow()).toBeGreaterThanOrEqual(beforeNow);

		let release;
		const blocker = new Promise((r) => { release = r; });
		let entered;
		const started = new Promise((r) => { entered = r; });
		const active = runLiveSim({
			scenario: async () => {
				entered();
				await blocker;
			}
		});
		await started;
		await expect(runLiveSim()).rejects.toThrow(/one at a time/);
		release();
		const res = await active;
		expect(res.invariantViolations).toEqual([]);
	});

	it('guards reentrancy in runSmoothSim() and supports injected createTestServer in runCrdtConvergence()', async () => {
		const active = runSmoothSim({ seed: 'reentrant-smooth', entities: 2, ticks: 2, shots: 1 });
		await expect(runSmoothSim({ seed: 'reentrant-smooth-2' })).rejects.toThrow(/one at a time/);
		const res = await active;
		expect(res.invariantViolations).toEqual([]);

		let invoked = false;
		await expect(runCrdtConvergence({
			seed: 'injected-factory',
			replicas: 2,
			operations: 2,
			createTestServer: async () => {
				invoked = true;
				throw new Error('custom-adapter-probe');
			}
		})).rejects.toThrow('custom-adapter-probe');
		expect(invoked).toBe(true);
		await expect(runCrdtConvergence({ seed: 'bad-override', createTestServer: /** @type {any} */ (123) })).rejects.toThrow(TypeError);
	});
});

describe('createTestEnv() stream snapshot reserved-key parity', () => {
	/** @type {any} */
	let server = null;
	/** @type {any} */
	let connection = null;
	/** @type {Array<() => void>} */
	const stops = [];

	afterEach(async () => {
		for (const stop of stops.splice(0)) stop();
		connection?.close();
		await server?.close();
		server = null;
		connection = null;
		_prepareHmr();
	});

	async function startRealServer() {
		_resetLifecycle();
		const hooks = realtime();
		server = await createTestServer({ handler: hooks });
		connection = connect({ url: server.wsUrl });
		return server;
	}

	it('strips top-level __proto__, constructor and prototype on the first snapshot for crud, presence, cursor and default streams, matching the real client', async () => {
		const cases = [
			{
				label: 'crud',
				merge: 'crud',
				key: 'id',
				dirtyJson: '{"id":"r1","__proto__":{"polluted":1},"constructor":"evil","prototype":"evil","title":"one","meta":{"__proto__":{"kept":1}}}',
				clean: { id: 'r2', title: 'two' },
				liveEvent: 'updated',
				liveJson: '{"id":"r1","__proto__":{"polluted":2},"constructor":"evil2","prototype":"evil2","title":"one-updated","meta":{"__proto__":{"kept":2}}}'
			},
			{
				label: 'default-crud',
				merge: undefined,
				key: 'id',
				dirtyJson: '{"id":"d1","__proto__":{"polluted":1},"constructor":"evil","prototype":"evil","title":"default","meta":{"__proto__":{"kept":1}}}',
				clean: { id: 'd2', title: 'clean' },
				liveEvent: 'updated',
				liveJson: '{"id":"d1","__proto__":{"polluted":2},"constructor":"evil2","prototype":"evil2","title":"default-updated","meta":{"__proto__":{"kept":2}}}'
			},
			{
				label: 'presence',
				merge: 'presence',
				key: 'key',
				dirtyJson: '{"key":"u1","__proto__":{"polluted":1},"constructor":"evil","prototype":"evil","name":"Alice","meta":{"__proto__":{"kept":1}}}',
				clean: { key: 'u2', name: 'Bob' },
				liveEvent: 'join',
				liveJson: '{"key":"u1","__proto__":{"polluted":2},"constructor":"evil2","prototype":"evil2","name":"Alice2","meta":{"__proto__":{"kept":2}}}'
			},
			{
				label: 'cursor',
				merge: 'cursor',
				key: 'key',
				dirtyJson: '{"key":"c1","__proto__":{"polluted":1},"constructor":"evil","prototype":"evil","x":10,"meta":{"__proto__":{"kept":1}}}',
				clean: { key: 'c2', x: 20 },
				liveEvent: 'update',
				liveJson: '{"key":"c1","__proto__":{"polluted":2},"constructor":"evil2","prototype":"evil2","x":99,"meta":{"__proto__":{"kept":2}}}'
			}
		];

		const realSrv = await startRealServer();

		for (const c of cases) {
			const topic = `parity-reserved-${c.label}`;
			const path = `parity/${c.label}`;
			const streamOpts = c.merge ? { merge: /** @type {any} */ (c.merge), key: c.key } : {};
			const realDirty = JSON.parse(c.dirtyJson);
			__register(path, live.public(live.stream(topic, async () => [realDirty, c.clean], streamOpts)));

			const realStore = __stream(path, c.merge ? { merge: /** @type {any} */ (c.merge), key: c.key } : { merge: 'crud', key: 'id' });
			stops.push(realStore.subscribe(() => {}));
			await vi.waitFor(() => expect(Array.isArray(get(realStore))).toBe(true));
			const realSnapshot = get(realStore);

			const env = makeEnv();
			const envDirty = JSON.parse(c.dirtyJson);
			const envClean = { ...c.clean };
			env.register('parity', {
				[c.label]: live.public(live.stream(topic, async () => [envDirty, envClean], streamOpts))
			});
			const envClient = env.connect({ id: 'u1' });
			const envStream = envClient.subscribe(path);
			const envSnapshot = await envStream.waitFor((v) => Array.isArray(v));

			// First snapshot parity: no top-level reserved keys, exact key & value match with the real client
			expect(Object.hasOwn(envSnapshot[0], '__proto__')).toBe(false);
			expect(Object.hasOwn(envSnapshot[0], 'constructor')).toBe(false);
			expect(Object.hasOwn(envSnapshot[0], 'prototype')).toBe(false);
			expect(Object.keys(envSnapshot[0])).toEqual(Object.keys(realSnapshot[0]));
			expect(envSnapshot).toEqual(realSnapshot);

			// Nested reserved keys stay as parsed, clean rows keep identity, and source row is not mutated
			expect(Object.hasOwn(envSnapshot[0].meta, '__proto__')).toBe(true);
			expect(Object.getPrototypeOf(envSnapshot[0].meta)).toBe(Object.prototype);
			expect(envSnapshot[1]).toBe(envClean);
			expect(Object.hasOwn(envDirty, '__proto__')).toBe(true);
			expect(Object.hasOwn(envDirty, 'constructor')).toBe(true);
			expect(Object.hasOwn(envDirty, 'prototype')).toBe(true);

			// Live update parity as well
			realSrv.platform.publish(topic, c.liveEvent, JSON.parse(c.liveJson));
			envStream.simulatePublish(c.liveEvent, JSON.parse(c.liveJson));
			await vi.waitFor(() => expect(get(realStore)).toEqual(envStream.value));
			expect(Object.hasOwn(envStream.value[0], '__proto__')).toBe(false);
			expect(Object.hasOwn(envStream.value[0], 'constructor')).toBe(false);
			expect(Object.hasOwn(envStream.value[0], 'prototype')).toBe(false);
			expect(Object.keys(envStream.value[0])).toEqual(Object.keys(get(realStore)[0]));

			env.cleanup();
		}

		expect(Object.prototype).not.toHaveProperty('polluted');
	});

	it('keeps top-level __proto__, constructor and prototype unchanged on non-keyed set and latest snapshots, matching the real client', async () => {
		await startRealServer();

		const setJson = '{"__proto__":{"kept":1},"constructor":"keep-c","prototype":"keep-p","count":7}';
		const latestJson = '[{"__proto__":{"kept":2},"constructor":"keep-c2","prototype":"keep-p2","msg":"hi"}]';

		__register('parity/setStream', live.public(live.stream('parity-set', async () => JSON.parse(setJson), { merge: 'set' })));
		__register('parity/latestStream', live.public(live.stream('parity-latest', async () => JSON.parse(latestJson), { merge: 'latest', max: 10 })));

		const realSet = __stream('parity/setStream', { merge: 'set' });
		const realLatest = __stream('parity/latestStream', { merge: 'latest', max: 10 });
		stops.push(realSet.subscribe(() => {}), realLatest.subscribe(() => {}));
		await vi.waitFor(() => {
			expect(get(realSet)).toBeDefined();
			expect(Array.isArray(get(realLatest))).toBe(true);
		});

		const env = makeEnv();
		const envSetPayload = JSON.parse(setJson);
		const envLatestPayload = JSON.parse(latestJson);
		env.register('parity', {
			setStream: live.public(live.stream('parity-set', async () => envSetPayload, { merge: 'set' })),
			latestStream: live.public(live.stream('parity-latest', async () => envLatestPayload, { merge: 'latest', max: 10 }))
		});
		const client = env.connect({ id: 'u1' });
		const setStream = client.subscribe('parity/setStream');
		const latestStream = client.subscribe('parity/latestStream');
		const envSetVal = await setStream.waitFor((v) => v !== undefined);
		const envLatestVal = await latestStream.waitFor((v) => Array.isArray(v));

		expect(envSetVal).toBe(envSetPayload);
		expect(Object.hasOwn(envSetVal, '__proto__')).toBe(true);
		expect(Object.hasOwn(envSetVal, 'constructor')).toBe(true);
		expect(Object.hasOwn(envSetVal, 'prototype')).toBe(true);
		expect(Object.keys(envSetVal)).toEqual(Object.keys(get(realSet)));

		expect(envLatestVal).toBe(envLatestPayload);
		expect(Object.hasOwn(envLatestVal[0], '__proto__')).toBe(true);
		expect(Object.hasOwn(envLatestVal[0], 'constructor')).toBe(true);
		expect(Object.hasOwn(envLatestVal[0], 'prototype')).toBe(true);
		expect(Object.keys(envLatestVal[0])).toEqual(Object.keys(get(realLatest)[0]));
	});
});
