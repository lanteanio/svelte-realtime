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
		send(conn, env, { rpc: 'vault/byAccess', args: [] });
		await settle();
		expect(loads).toBe(0);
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

	it('keeps ordinary callbacks and permits a plain handler shared with a stream', () => {
		const uploadEndpoints = state.uploadEndpoints;
		try {
			const binary = (_ctx, buffer) => buffer.byteLength;
			const upload = async (_ctx, label) => label;
			const shared = async () => [];
			live.stream('declaration:source', shared);
			expect(live.binary(binary, { maxSize: 1024 })).toBe(binary);
			expect(binary.__isBinary).toBe(true);
			expect(live.upload(upload, { maxSize: 1024 })).toBe(upload);
			expect(upload.__isUpload).toBe(true);
			expect(room(shared).__actions.save).toBeTypeOf('function');
		} finally { state.uploadEndpoints = uploadEndpoints; }
	});
});
