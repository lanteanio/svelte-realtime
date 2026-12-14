// A stream path answers only a subscribe frame. A plain RPC frame (no
// `stream: true`) naming a stream would otherwise run the stream's loader
// directly, skipping its access/filter predicate, its args schema and its
// gate, and hand the snapshot to a caller that may not subscribe.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { live, LiveError, guard, pipe } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';
import { handleRpc } from '../src/server/dispatch.js';
import { state } from '../src/server/state.js';

const textEncoder = new TextEncoder();
const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function rawConn(env, userData) {
	const sent = [];
	const topics = new Set();
	const ws = {
		getUserData: () => userData,
		subscribe: (t) => { topics.add(t); return true; },
		unsubscribe: (t) => { topics.delete(t); return true; },
		isSubscribed: (t) => topics.has(t),
		getTopics: () => [...topics],
		_onSend: (topic, event, data) => { sent.push({ topic, event, data }); }
	};
	env.platform.connections++;
	return { ws, sent, topics };
}

function send(conn, env, frame) {
	handleRpc(conn.ws, textEncoder.encode(JSON.stringify(frame)).buffer, env.platform);
}

function reply(conn, id) {
	const hit = conn.sent.find((f) => f.topic === '__rpc' && f.event === id);
	return hit ? hit.data : undefined;
}

function makeUploadFrame(path, streamId) {
	const hdr = textEncoder.encode(JSON.stringify({ path, args: [] }));
	const buf = new Uint8Array(12 + hdr.byteLength);
	const view = new DataView(buf.buffer);
	buf[0] = 0x01;
	buf[1] = 0x03; // hasArgs | isLast
	view.setUint32(2, streamId);
	view.setUint32(6, 0);
	view.setUint16(10, hdr.byteLength);
	buf.set(hdr, 12);
	return buf.buffer;
}

function uploadReply(client, path, streamId) {
	const id = streamId.toString(16).padStart(8, '0');
	return new Promise((resolve) => {
		const off = client.onMessage(({ topic, event, data }) => {
			if (topic !== '__upload' || event !== id || data.ok === undefined) return;
			off();
			resolve(data);
		});
		client.sendRaw(makeUploadFrame(path, streamId));
	});
}

describe('plain RPC frames to stream paths', () => {
	let env, loads;
	const alice = { id: 'alice', role: 'admin' };
	const mallory = { id: 'mallory', role: 'guest' };

	beforeEach(() => {
		env = createTestEnv();
		loads = 0;
		// live.stream tags its loader function, so each stream gets its own.
		const loader = () => async () => { loads++; return [{ id: 1, secret: 'payroll' }]; };
		env.register('vault', {
			byAccess: live.stream('vault:access', loader(), { access: (ctx) => ctx.user.role === 'admin' }),
			byFilter: live.stream('vault:filter', loader(), { filter: (ctx) => ctx.user.role === 'admin' }),
			byArgs: live.stream((ctx, n) => 'vault:args:' + n, loader(), {
				args: { '~standard': { version: 1, vendor: 'test', validate: (v) => (Array.isArray(v) && typeof v[0] === 'number' ? { value: v } : { issues: [{ message: 'n must be a number' }] }) } }
			}),
			gated: live.gate((ctx) => ctx.user.role === 'admin', live.stream('vault:gated', loader())),
			scoped: live.scoped((ctx) => ctx.user.role === 'admin', live.stream('vault:scoped', loader(), { access: (ctx) => ctx.user.role === 'admin' })),
			paged: live.stream('vault:paged', async () => { loads++; return { data: [{ id: 1 }], hasMore: true, cursor: 1 }; }, { access: (ctx) => ctx.user.role === 'admin' }),
			chan: live.channel('vault:chan'),
			derivedView: live.derived(['vault:src'], async () => { loads++; return { total: 42 }; }),
			agg: live.aggregate('vault:orders', { count: { init: () => 0, reduce: (n) => n + 1 } }, { topic: 'vault:count' }),
			flag: live.flag('vault:flag', true),
			room: live.room({
				topic: (ctx, id) => 'vault:room:' + id,
				init: async () => { loads++; return [{ id: 1, secret: 'room' }]; },
				guard: (ctx) => { if (ctx.user.role !== 'admin') throw new LiveError('FORBIDDEN', 'no'); },
				presence: (ctx) => ({ id: ctx.user.id })
			}),
			ping: live(async () => 'pong')
		});
	});

	afterEach(() => { env.cleanup(); });

	const guardedPaths = ['vault/byAccess', 'vault/byFilter', 'vault/scoped', 'vault/paged', 'vault/gated'];

	for (const path of guardedPaths) {
		it(`${path}: a plain call is refused and the loader never runs`, async () => {
			const c = env.connect(mallory);
			await expect(c.call(path)).rejects.toMatchObject({ code: 'FORBIDDEN' });
			expect(loads).toBe(0);
		});
	}

	it('a plain call skips no args schema: refused before validation or loading', async () => {
		const c = env.connect(alice);
		await expect(c.call('vault/byArgs', 'not-a-number')).rejects.toMatchObject({ code: 'FORBIDDEN' });
		expect(loads).toBe(0);
	});

	for (const path of ['vault/chan', 'vault/derivedView', 'vault/agg', 'vault/flag', 'vault/room/__data', 'vault/room/__presence']) {
		it(`${path}: a plain call is refused`, async () => {
			const c = env.connect(mallory);
			await expect(c.call(path, 'r1')).rejects.toMatchObject({ code: 'FORBIDDEN' });
			expect(loads).toBe(0);
		});
	}

	it('a stream entry inside a batch frame is refused per entry, other entries still answer', async () => {
		const conn = rawConn(env, mallory);
		send(conn, env, { batch: [
			{ rpc: 'vault/byAccess', id: 'a' },
			{ rpc: 'vault/ping', id: 'b' }
		] });
		await settle();
		const batch = reply(conn, '__batch');
		expect(batch).toBeDefined();
		const [a, b] = batch.batch;
		expect(a).toMatchObject({ id: 'a', ok: false, code: 'FORBIDDEN' });
		expect(a.data).toBeUndefined();
		expect(b).toMatchObject({ id: 'b', ok: true, data: 'pong' });
		expect(loads).toBe(0);
	});

	it('a fire-and-forget frame to a stream path never runs the loader', async () => {
		const conn = rawConn(env, mallory);
		const authConn = rawConn(env, alice);
		send(conn, env, { rpc: 'vault/byAccess', args: [] });
		send(conn, env, { rpc: 'vault/byAccess', args: [], stream: true });
		send(authConn, env, { rpc: 'vault/byAccess', args: [] });
		send(authConn, env, { rpc: 'vault/byAccess', args: [], stream: true });
		await settle();
		expect(loads).toBe(0);
		expect(conn.topics.size).toBe(0);
		expect(authConn.topics.size).toBe(0);
	});

	it('refuses non-stream and non-boolean stream RPC invocations on hooks.ws-guarded and wrapped live.stream endpoints', async () => {
		const subHookCalls = [];
		const hookedEnv = createTestEnv({
			hooks: {
				subscribe: (_ws, topic) => {
					subHookCalls.push(topic);
					return false;
				}
			}
		});
		let hookLoads = 0;
		const makeLoader = () => async () => { hookLoads++; return [{ id: 1, secret: 'tenant-data' }]; };
		const cb = { isOpen: () => false, success: () => {}, failure: () => {} };
		hookedEnv.register('hooked', {
			plain: live.stream((_ctx, id) => 'hooked:' + id, makeLoader()),
			pub: live.public(live.stream('hooked:pub', makeLoader())),
			brk: live.breaker({ breaker: cb }, live.stream('hooked:brk', makeLoader())),
			dep: live.deprecate(live.stream('hooked:dep', makeLoader()), { message: 'old' }),
			piped: pipe(live.stream('hooked:piped', makeLoader()), pipe.limit(10)),
			depRpc: live.deprecate(live(async () => 'ok'), { message: 'rpc-old' })
		});
		const prevMask = state.maskNotFound;
		const client = hookedEnv.connect(alice);
		const anonClient = hookedEnv.connect({});
		const sent = [];
		const anonSent = [];
		client.onMessage(({ topic, event, data }) => sent.push({ topic, event, data }));
		anonClient.onMessage(({ topic, event, data }) => anonSent.push({ topic, event, data }));
		const sendHooked = (frame, target = client) => target.sendRaw(textEncoder.encode(JSON.stringify(frame)).buffer);
		const replyHooked = (id, list = sent) => list.find((f) => f.topic === '__rpc' && f.event === id)?.data;
		const makeBinaryFrame = (rpc, id) => {
			const hdr = textEncoder.encode(JSON.stringify({ rpc, id }));
			const buf = new Uint8Array(1 + 2 + hdr.byteLength);
			buf[0] = 0x00;
			buf[1] = (hdr.byteLength >>> 8) & 0xff;
			buf[2] = hdr.byteLength & 0xff;
			buf.set(hdr, 3);
			return buf.buffer;
		};
		let nextStreamId = 10;
		try {
			for (const mask of [false, true]) {
				state.maskNotFound = mask;
				const expectedCode = mask ? 'FORBIDDEN' : 'INVALID_REQUEST';
				const expectedAnonCode = mask ? 'UNAUTHENTICATED' : 'INVALID_REQUEST';
				for (const path of ['hooked/plain', 'hooked/pub', 'hooked/brk', 'hooked/dep', 'hooked/piped']) {
					for (const [suffix, extra] of [
						['omitted', {}],
						['false', { stream: false }],
						['str', { stream: 'false' }],
						['num', { stream: 1 }],
						['obj', { stream: {} }]
					]) {
						const id = `${mask}-${path}-${suffix}`;
						sendHooked({ rpc: path, id, args: ['t1'], ...extra });
						await settle(5);
						expect(replyHooked(id)).toMatchObject({ ok: false, code: expectedCode });
					}
					// Volatile fire-and-forget frame with stream: true must not subscribe or run loader either.
					sendHooked({ rpc: path, args: ['t1'], stream: true });
				}
				// Batch (parallel and sequential) rejects false and non-boolean truthy stream flags.
				for (const sequential of [false, true]) {
					sent.length = 0;
					sendHooked({
						batch: [
							{ rpc: 'hooked/plain', id: 'b-false', args: ['t1'], stream: false },
							{ rpc: 'hooked/plain', id: 'b-str', args: ['t1'], stream: 'false' },
							{ rpc: 'hooked/plain', id: 'b-num', args: ['t1'], stream: 1 },
							{ rpc: 'hooked/plain', id: 'b-obj', args: ['t1'], stream: {} }
						],
						sequential
					});
					await settle(10);
					const batchFrame = sent.find((f) => f.topic === '__rpc' && f.event === '__batch')?.data;
					expect(batchFrame?.batch).toHaveLength(4);
					for (const entry of batchFrame.batch) {
						expect(entry).toMatchObject({ ok: false, code: expectedCode });
					}
				}
				// Binary RPC (0x00) and Upload (0x01) targeting a live.stream match masking policy.
				const binId = `bin-${mask}`;
				client.sendRaw(makeBinaryFrame('hooked/plain', binId));
				anonClient.sendRaw(makeBinaryFrame('hooked/plain', `anon-${binId}`));
				const upId = nextStreamId++;
				const anonUpId = nextStreamId++;
				client.sendRaw(makeUploadFrame('hooked/plain', upId));
				anonClient.sendRaw(makeUploadFrame('hooked/plain', anonUpId));
				await settle(10);
				expect(replyHooked(binId)).toMatchObject({ ok: false, code: expectedCode });
				expect(replyHooked(`anon-${binId}`, anonSent)).toMatchObject({ ok: false, code: expectedAnonCode });
				expect(sent.find((f) => f.topic === '__upload' && f.event === upId.toString(16).padStart(8, '0'))?.data)
					.toMatchObject({ ok: false, code: expectedCode });
				expect(anonSent.find((f) => f.topic === '__upload' && f.event === anonUpId.toString(16).padStart(8, '0'))?.data)
					.toMatchObject({ ok: false, code: expectedAnonCode });

				// Client-forged __volatile property on a valid subscribe frame must not disable response or break subscribe.
				sendHooked({ rpc: 'hooked/plain', id: `forged-${mask}`, args: ['t1'], stream: true, __volatile: true });
				await settle(10);
				// hooks.subscribe denies with FORBIDDEN (never bypasses subscribe auth).
				expect(replyHooked(`forged-${mask}`)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
			}
			// Client-forged __volatile on a succeeding deprecated RPC still delivers its deprecation signal.
			sendHooked({ rpc: 'hooked/depRpc', id: 'forged-dep-ok', args: [], __volatile: true });
			await settle(10);
			expect(replyHooked('forged-dep-ok')).toMatchObject({ ok: true, data: 'ok', deprecation: { message: 'rpc-old' } });
			expect(hookLoads).toBe(0);
			expect(subHookCalls).toEqual(['hooked:t1', 'hooked:t1']);
		} finally {
			state.maskNotFound = prevMask;
			client.disconnect();
			anonClient.disconnect();
			hookedEnv.cleanup();
		}
	});

	it('the module guard still runs first: a denied guard answers with its own code', async () => {
		env.register('locked', {
			_guard: guard((ctx) => { if (ctx.user.role !== 'admin') throw new LiveError('UNAUTHENTICATED', 'sign in'); }),
			feed: live.stream('locked:feed', async () => { loads++; return []; })
		});
		const c = env.connect(mallory);
		await expect(c.call('locked/feed')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
		expect(loads).toBe(0);
	});

	it('subscribing still works for an allowed user and is still denied for others', async () => {
		const ok = env.connect(alice).subscribe('vault/byAccess');
		await settle();
		expect(ok.error).toBeNull();
		expect(ok.value).toEqual([{ id: 1, secret: 'payroll' }]);

		const denied = env.connect(mallory).subscribe('vault/byAccess');
		await settle();
		expect(denied.error).toMatchObject({ code: 'FORBIDDEN' });
		expect(loads).toBe(1);
	});

	it('a plain RPC still answers, also with stream: true on the frame', async () => {
		const c = env.connect(mallory);
		await expect(c.call('vault/ping')).resolves.toBe('pong');
		const conn = rawConn(env, mallory);
		send(conn, env, { rpc: 'vault/ping', id: 's', args: [], stream: true });
		await settle();
		expect(reply(conn, 's')).toMatchObject({ ok: true, data: 'pong' });
	});

	it('a loader shared by a plain RPC and streams keeps each entry its own kind and options', async () => {
		let calls = 0;
		const fetchItems = async () => { calls++; return [{ id: 1 }]; };
		env.register('shared', {
			list: live(fetchItems),
			adminFeed: live.stream('shared:admin', fetchItems, { access: (ctx) => ctx.user.role === 'admin' }),
			openFeed: live.stream('shared:open', fetchItems)
		});
		const c = env.connect(mallory);
		await expect(c.call('shared/list')).resolves.toEqual([{ id: 1 }]);
		const open = c.subscribe('shared/openFeed');
		const admin = c.subscribe('shared/adminFeed');
		await settle();
		expect(open.error).toBeNull();
		expect(admin.error).toMatchObject({ code: 'FORBIDDEN' });
		expect(calls).toBe(2);
		expect(fetchItems.__isStream).toBeUndefined();
	});

	it('rate-limited stream loaders keep a bucket per stream path', async () => {
		env.register('limits', {
			a: live.stream('limits:a', live.rateLimit({ points: 1, window: 60000 }, async () => ['a'])),
			b: live.stream('limits:b', live.rateLimit({ points: 1, window: 60000 }, async () => ['b']))
		});
		const c = env.connect(alice);
		const a = c.subscribe('limits/a');
		const b = c.subscribe('limits/b');
		await settle();
		expect(a.error).toBeNull();
		expect(b.error).toBeNull();
		const again = c.subscribe('limits/a');
		await settle();
		expect(again.error).toMatchObject({ code: 'RATE_LIMITED' });
	});

	it('idempotent stream loaders keep a cache slot per stream path', async () => {
		env.register('once', {
			a: live.stream('once:a', live.idempotent({ keyFrom: () => 'same' }, async () => ['a'])),
			b: live.stream('once:b', live.idempotent({ keyFrom: () => 'same' }, async () => ['b']))
		});
		const c = env.connect(alice);
		const a = c.subscribe('once/a');
		await settle();
		const b = c.subscribe('once/b');
		await settle();
		expect(a.value).toEqual(['a']);
		expect(b.value).toEqual(['b']);
	});

	it('gated rate-limited stream loaders keep a bucket per stream path', async () => {
		env.register('glimits', {
			a: live.gate(() => true, live.stream('glimits:a', live.rateLimit({ points: 1, window: 60000 }, async () => ['a']))),
			b: live.gate(() => true, live.stream('glimits:b', live.rateLimit({ points: 1, window: 60000 }, async () => ['b'])))
		});
		const c = env.connect(alice);
		const a = c.subscribe('glimits/a');
		const b = c.subscribe('glimits/b');
		await settle();
		expect(a.error).toBeNull();
		expect(b.error).toBeNull();
		const again = c.subscribe('glimits/a');
		await settle();
		expect(again.error).toMatchObject({ code: 'RATE_LIMITED' });
	});

	it('gated idempotent stream loaders keep a cache slot per stream path', async () => {
		env.register('gonce', {
			a: live.gate(() => true, live.stream('gonce:a', live.idempotent({ keyFrom: () => 'same' }, async () => ['a']))),
			b: live.gate(() => true, live.stream('gonce:b', live.idempotent({ keyFrom: () => 'same' }, async () => ['b'])))
		});
		const c = env.connect(alice);
		const a = c.subscribe('gonce/a');
		await settle();
		const b = c.subscribe('gonce/b');
		await settle();
		expect(a.value).toEqual(['a']);
		expect(b.value).toEqual(['b']);
	});

	it('a piped rate-limited stream loader keeps a bucket per stream path', async () => {
		env.register('plimits', {
			a: pipe(live.stream('plimits:a', live.rateLimit({ points: 1, window: 60000 }, async () => ['a']))),
			b: pipe(live.stream('plimits:b', live.rateLimit({ points: 1, window: 60000 }, async () => ['b'])))
		});
		const c = env.connect(alice);
		const a = c.subscribe('plimits/a');
		const b = c.subscribe('plimits/b');
		await settle();
		expect(a.error).toBeNull();
		expect(b.error).toBeNull();
		const again = c.subscribe('plimits/a');
		await settle();
		expect(again.error).toMatchObject({ code: 'RATE_LIMITED' });
	});
});

describe('RPC wrappers in stream declarations', () => {
	let env;
	const schema = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } };
	const loader = async () => [{ id: 1 }];
	const wrappers = [
		['validated', (fn) => live.validated(schema, fn)],
		['rateLimit', (fn) => live.rateLimit({ points: 2, window: 60000 }, fn)],
		['idempotent', (fn) => live.idempotent({}, fn)],
		['lock', (fn) => live.lock('stream-loader', fn)]
	];
	const streams = [
		['stream', () => live.stream('wrap:stream', loader)],
		['channel', () => live.channel('wrap:channel')],
		['derived', () => live.derived(['wrap:source'], loader)],
		['flag', () => live.flag('wrap:flag', false)],
		['windowed aggregate', () => live.aggregate('wrap:source', {
			count: { init: () => 0, reduce: (value) => value + 1 }
		}, { topic: 'wrap:aggregate', windows: { all: { type: 'lifetime' } } })],
		['room', () => live.room({ topic: () => 'wrap:room', init: loader })],
		['room data stream', () => live.room({ topic: () => 'wrap:room-data', init: loader }).__dataStream],
		['gated and piped stream', () => pipe(live.gate(() => true, live.stream('wrap:gated', loader)))]
	];

	beforeEach(() => { env = createTestEnv(); });
	afterEach(() => { env.cleanup(); });

	for (const [wrapperName, wrap] of wrappers) {
		it.each(streams)(wrapperName + ' refuses a completed %s during declaration', (_, stream) => {
			const completed = stream();
			expect(() => wrap(completed)).toThrow(LiveError);
			expect(() => wrap(completed)).toThrow(expect.objectContaining({
				code: 'VALIDATION',
				message: expect.stringContaining('live.' + wrapperName + '()')
			}));
			expect(() => wrap(completed)).toThrow('[REALTIME-ERR-STREAM-RPC-WRAPPER-ORDER]');
		});

		it(wrapperName + ' accepts a loader and preserves stream admission', async () => {
			let calls = 0;
			const feed = live.gate(() => true, live.stream('wrap:valid', wrap(async () => {
				calls++;
				return [{ id: 1 }];
			}), { access: (ctx) => ctx.user?.role === 'member' }));
			env.register('wrappers', { feed });

			const denied = env.connect({ id: 'guest', role: 'guest' }).subscribe('wrappers/feed');
			await settle();
			expect(denied.error).toMatchObject({ code: 'FORBIDDEN' });
			expect(calls).toBe(0);

			const member = env.connect({ id: 'member', role: 'member' }).subscribe('wrappers/feed');
			await settle();
			expect(member.error).toBeNull();
			expect(member.value).toEqual([{ id: 1 }]);
			expect(calls).toBe(1);
		});
	}
});

describe('binary and upload frames to stream paths', () => {
	let env, client, prevMask, prevUploadEndpoints, loads;

	beforeEach(() => {
		prevMask = state.maskNotFound;
		prevUploadEndpoints = state.uploadEndpoints;
		env = createTestEnv();
		client = env.connect({ id: 'alice' });
		loads = 0;
	});

	afterEach(() => {
		client.disconnect();
		env.cleanup();
		state.maskNotFound = prevMask;
		state.uploadEndpoints = prevUploadEndpoints;
	});

	// Declarations reject mixed markers. Model an already decorated export
	// to verify dispatch independently, including real upload limits.
	function feed() {
		return live.stream('files:feed', async () => { loads++; return []; });
	}

	for (const mask of [false, true]) {
		const code = mask ? 'FORBIDDEN' : 'INVALID_REQUEST';

		it(`refuses a stream even with a binary marker (maskNotFound=${mask})`, async () => {
			state.maskNotFound = mask;
			const read = live.binary((_ctx, bytes) => bytes.byteLength);
			const mixed = Object.assign(feed(), { __isBinary: true });
			env.register('files', { read, mixed });
			const bytes = new Uint8Array([1]);
			await expect(client.binary('files/read', bytes)).resolves.toBe(1);
			await expect(client.binary('files/mixed', bytes)).rejects.toMatchObject({ code });
			expect(loads).toBe(0);
		});

		it(`refuses a stream even with an upload marker (maskNotFound=${mask})`, async () => {
			state.maskNotFound = mask;
			const write = live.upload(async () => 'saved');
			const mixed = Object.assign(feed(), { __isUpload: true, __uploadOptions: write.__uploadOptions });
			env.register('files', { write, mixed });
			await expect(uploadReply(client, 'files/write', 1)).resolves.toMatchObject({ ok: true, data: 'saved' });
			await expect(uploadReply(client, 'files/mixed', 2)).resolves.toMatchObject({ ok: false, code });
			expect(loads).toBe(0);
		});
	}
});

describe('binary, upload, and room action declarations', () => {
	function room(action) {
		return live.room({ topic: () => 'declaration:room', init: async () => [], topicArgs: 0, actions: { save: action } });
	}

	it.each([
		['live.binary()', (handler) => live.binary(handler)],
		['live.upload()', (handler) => live.upload(handler)],
		['live.room() action "save"', room],
		['live.room() action "save"', (handler) => live.multiplayer({ topic: () => 'declaration:multiplayer', topicArgs: 0, actions: { save: handler } })]
	])('%s refuses a completed stream before changing its metadata', (where, declare) => {
		const feed = pipe(live.gate(() => true, live.stream('declaration:feed', async () => [])));
		const uploadEndpoints = state.uploadEndpoints;
		expect(() => declare(feed)).toThrow(expect.objectContaining({
			code: 'VALIDATION',
			message: expect.stringContaining('[REALTIME-ERR-STREAM-RPC-WRAPPER-ORDER]')
		}));
		expect(() => declare(feed)).toThrow(where);
		expect(feed.__isBinary).toBeUndefined();
		expect(feed.__isUpload).toBeUndefined();
		expect(state.uploadEndpoints).toBe(uploadEndpoints);
	});

	it.each([
		['live.stream() loader', handler => live.stream('declaration:stream', handler)],
		['live.derived() loader', handler => live.derived(['declaration:source'], handler)],
		['live.room() loader', handler => live.room({ topic: 'declaration:room', init: handler })]
	])('%s requires a regular loader instead of a binary or upload endpoint', (where, declare) => {
		const uploadEndpoints = state.uploadEndpoints;
		try {
			const binary = live.binary(async () => []);
			const upload = live.upload(async () => []);
			for (const handler of [binary, upload]) {
				expect(() => declare(handler)).toThrow(expect.objectContaining({
					code: 'VALIDATION',
					message: expect.stringContaining(where)
				}));
				expect(handler.__isStream).toBeUndefined();
			}
		} finally { state.uploadEndpoints = uploadEndpoints; }
	});

	it('keeps ordinary callbacks callable and permits a plain handler shared with a stream', async () => {
		const uploadEndpoints = state.uploadEndpoints;
		try {
			const binary = (_ctx, buffer) => buffer.byteLength;
			const upload = async (_ctx, label) => label;
			const shared = async () => [];
			live.stream('declaration:source', shared);
			const read = live.binary(binary, { maxSize: 1024 });
			const save = live.upload(upload, { maxSize: 1024 });
			expect(read.__isBinary).toBe(true);
			expect(save.__isUpload).toBe(true);
			expect(binary.__isBinary).toBeUndefined();
			expect(upload.__isUpload).toBeUndefined();
			expect(read({}, new Uint8Array(4))).toBe(4);
			await expect(save({}, 'recording')).resolves.toBe('recording');
			expect(room(shared).__actions.save).toBeTypeOf('function');
		} finally { state.uploadEndpoints = uploadEndpoints; }
	});
});
