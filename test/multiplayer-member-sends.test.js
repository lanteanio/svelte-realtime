// A cursor sample, a presence field and a reaction are published under the
// caller's roster key. Driven through the real dispatch path: a connection that
// only watches the room (no data-stream subscribe) can put nothing on anyone's
// roster, cursors or reactions, while a member's sends land on its own entry.
// The test client's presence merge mirrors the browser client's.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { live, guard, LiveError, _presenceRefForTest } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';
import { checkCursor } from '../src/client/multiplayer-rpc.js';
import { sanitizeCursor, sanitizeReaction } from '../src/shared/reaction.js';
import { _resetStickyDropWarnings } from '../src/server/multiplayer.js';

const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));

describe('multiplayer sends through the real dispatch path come from members only', () => {
	let env;

	afterEach(() => {
		env.cleanup();
		vi.restoreAllMocks();
		_resetStickyDropWarnings();
	});

	function boardEnv() {
		env = createTestEnv();
		env.register('collab', {
			board: live.multiplayer({
				topic: (ctx, id) => 'board:' + id,
				topicArgs: 1,
				init: async () => [],
				presence: (ctx) => ({ name: ctx.user.name }),
				cursors: true,
				typing: true,
				locks: ['title'],
				reactions: true
			})
		});
	}

	it('a watcher puts nothing on the roster, the cursors or the reactions; a member\'s sends land on its entry', async () => {
		boardEnv();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const alice = env.connect({ id: 'alice', name: 'Alice' });
		const bob = env.connect({ id: 'bob', name: 'Bob' });
		alice.subscribe('collab/board/__data', 'b1');
		const roster = alice.subscribe('collab/board/__presence', 'b1');
		const cursors = alice.subscribe('collab/board/__cursors', 'b1');
		const reactions = alice.subscribe('collab/board/__reactions', 'b1');
		// Bob looks on, as board.watch() does: the roster, no data stream.
		const bobsView = bob.subscribe('collab/board/__presence', 'b1');
		await settle();
		expect(roster.value).toEqual([{ key: 'alice', data: { name: 'Alice' } }]);

		await bob.call('collab/board/__presence/update', 'b1', { typing: true, 'lock:title': true });
		await bob.call('collab/board/__cursor/move', 'b1', { x: 1, y: 2 });
		await bob.call('collab/board/__reaction/emit', 'b1', 'wave');
		await settle();
		expect(roster.value).toEqual([{ key: 'alice', data: { name: 'Alice' } }]);
		expect(cursors.value).toEqual([]);
		expect(reactions.value).toEqual([]);
		expect(warn).toHaveBeenCalledTimes(1);

		await alice.call('collab/board/__presence/update', 'b1', { typing: true, 'lock:title': true });
		await alice.call('collab/board/__cursor/move', 'b1', { x: 3, y: 4 });
		await settle();
		const entry = { key: 'alice', data: { name: 'Alice' }, typing: true, 'lock:title': true };
		expect(roster.value).toEqual([entry]);
		expect(bobsView.value).toEqual([entry]);
		expect(cursors.value.map((c) => [c.key, c.x])).toEqual([['alice', 3]]);
	});

	it.each(['move', 'reportViewport'])('bounds each %s update before publishing it to peers', async (method) => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		boardEnv();
		const sender = env.connect({ id: 'alice', name: 'Alice' });
		const roster = sender.subscribe('collab/board/__presence', 'c1');
		sender.subscribe('collab/board/__data', 'c1');
		const peer = env.connect({ id: 'bob' }).subscribe('collab/board/__cursors', 'c1');
		await vi.waitFor(() => {
			expect(roster.value).toHaveLength(1);
			expect(peer.value).toEqual([]);
		});
		const send = (...args) => sender.call('collab/board/__cursor/' + method, 'c1', ...args);
		const prefix = '\u20ac\u0000"';
		const used = Buffer.byteLength(JSON.stringify({ x: 1, y: 2, label: prefix }));
		const label = prefix + 'a'.repeat(2048 - used);
		await send({ x: 1, y: 2, label: label + 'a' });
		await send({ x: 1, y: 2, label: 'a'.repeat(300000) });
		await send({ x: '1', y: 2 });
		await send({});
		await send({ x: undefined, y: undefined });
		await send({ x: 1, points: Array(32).fill(0) });
		await send({ x: 1, a: { b: { c: { d: {} } } } });
		await send({ x: 1, ['k'.repeat(65)]: 1 });
		await send(...(method === 'move' ? [1, 2, 3] : [0, 0, 800, 600, 1]));
		await settle();
		expect(peer.value).toEqual([]);
		expect(warn).toHaveBeenCalledTimes(1);

		await send({ x: 1, y: 2, label, key: 'other', viewport: false, _p: 'forged', _n: 999 });
		await vi.waitFor(() => expect(peer.value).toHaveLength(1));
		expect(peer.value[0]).toMatchObject({ key: 'alice', x: 1, y: 2, label });
		expect(peer.value[0].viewport).toBe(method === 'reportViewport' ? true : undefined);
		expect(peer.value[0]._p).not.toBe('forged');

		await send({ x: 3, y: 4, extra: { tags: ['red'] }, ['k'.repeat(64)]: { b: { c: 1 } } });
		await vi.waitFor(() => expect(peer.value[0].x).toBe(3));
		expect(peer.value[0].extra).toEqual({ tags: ['red'] });

		for (const sample of [{ line: 3, ch: 9 }, { x: null, y: null }, { cell: 'B7', x: 1 }]) {
			await send(sample);
			await vi.waitFor(() => expect(peer.value[0]).toMatchObject(sample));
		}

		const positional = method === 'move' ? [10, 20] : [0, 0, 800, 600];
		await send(...positional);
		await vi.waitFor(() => expect(peer.value[0].value).toEqual(positional));
		expect(warn).toHaveBeenCalledTimes(1);
	});

	class Point {
		constructor() { this._x = 1; this.email = 'ann@example.org'; }
		toJSON() { return { x: this._x, y: 2 }; }
	}
	class Vector {
		constructor() { this.dx = 3; this.scale = () => 1; }
	}
	const rect = { x: 1, y: 2, width: 3, height: 4 };
	const box = { __proto__: { get x() { return 1; }, toJSON: () => rect } };

	it.each([
		['a rectangle without own fields', box, rect],
		['an instance with a toJSON()', new Point(), { x: 1, y: 2 }],
		['an instance without one', new Vector(), { dx: 3 }],
		['a date, a rectangle and instances in fields', { x: 1, y: 2, at: new Date(0), box, point: new Point(), speed: new Vector(), list: [box, new Vector()] },
			{ x: 1, y: 2, at: '1970-01-01T00:00:00.000Z', box: rect, point: { x: 1, y: 2 }, speed: { dx: 3 }, list: [rect, { dx: 3 }] }],
		['coordinates with a toJSON()', { x: { toJSON: () => 1 }, y: { toJSON: () => null }, z: 3 }, { x: 1, y: null, z: 3 }],
		['a function as a coordinate', { x() {}, y: 2 }, { y: 2 }],
		['the other coordinate as a function', { x: 1, y() {} }, { x: 1 }],
		['an iterable point', new class { x = 3; y = 5; *[Symbol.iterator]() { yield this.x; yield this.y; } }(), { x: 3, y: 5 }],
		['a point with membership and conversion methods', new class {
			x = 3;
			y = 5;
			has(n) { return this.x === n || this.y === n; }
			[Symbol.toPrimitive]() { return 'point'; }
		}(), { x: 3, y: 5 }],
		['a point with both an iterator and forEach', new class {
			x = 3;
			y = 5;
			*[Symbol.iterator]() { yield this.x; yield this.y; }
			forEach(fn) { fn(this.x); fn(this.y); }
		}(), { x: 3, y: 5 }],
		['functions and symbols in fields', { x: 1, y: 2, draw() {}, tag: Symbol('tag'), gone: { toJSON() {} } }, { x: 1, y: 2 }],
		['an object without a prototype', Object.assign(Object.create(null), { x: 1, empty: Object.create(null) }), { x: 1, empty: {} }],
		['an array', [5, 6], { value: [5, 6] }],
		['the longest array', Array(31).fill(7), { value: Array(31).fill(7) }],
		['the deepest array', [[[]]], { value: [[[]]] }],
		['a text', 'B7', { value: 'B7' }],
		['null', null, { value: null }],
		['a boolean', false, { value: false }],
		['a date', new Date(0), { value: '1970-01-01T00:00:00.000Z' }]
	])('sends %s as JSON would write it, from both ends', async (_name, sample, expected) => {
		const published = [];
		const cap = (_topic, _event, data) => published.push(data);
		const ctx = { user: { id: 'alice' }, ws: { id: 'ws-alice' }, tenantId: null, publish: cap, _publishWire: cap };
		env = createTestEnv();
		const board = live.multiplayer({ topic: (_ctx, id) => 'board:' + id, topicArgs: 1, init: async () => [], cursors: true, reactions: true });
		for (const method of ['move', 'reportViewport']) {
			await board[method === 'move' ? '__cursorMove' : '__cursorReportViewport'](ctx, 'c1', sample);
			// What the browser sends, after its own copy.
			const args = ['c1', sample];
			expect(checkCursor(args, 1, method)).toBe(true);
			await board[method === 'move' ? '__cursorMove' : '__cursorReportViewport'](ctx, ...JSON.parse(JSON.stringify(args)));
			const viewport = method === 'move' ? {} : { viewport: true };
			expect(published.splice(0).map(({ _p, _n, ...rest }) => rest)).toEqual([{ key: 'alice', ...expected, ...viewport }, { key: 'alice', ...expected, ...viewport }]);
		}
		if (sample === null) return;
		const checked = sanitizeReaction('wave', sample);
		expect(checked).toEqual('value' in expected ? { ok: false, reason: 'reaction metadata must be an object with fields' } : { ok: true, frame: { token: 'wave', ...expected }, metadata: expected });
	});

	it('asks toJSON() once and applies every limit to its result', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		env = createTestEnv();
		let calls = 0;
		const counted = result => ({ toJSON() { calls++; return result; } });
		expect(sanitizeCursor([counted({ x: 1, inner: counted([counted(2)]) })], 0, false)).toEqual({ x: 1, inner: [2] });
		expect(calls).toBe(3);
		const keys = {};
		const wide = {};
		for (let i = 0; i < 33; i++) wide['k' + i] = i;
		for (const bad of [
			{ text: 'a'.repeat(300_000) }, wide, { a: { b: { c: { d: {} } } } }, { ['k'.repeat(65)]: 1 }, { x: NaN }, { list: [, 1] }, { list: [undefined] }, { list: [() => 1] },
			{ map: new Map([[1, 2]]) }, { text: new String('abc') }, new Map(), new (class {})(), keys, undefined, 1n, Symbol('x')
		]) {
			for (const sample of [bad, counted(bad)]) expect(sanitizeCursor([sample], 0, false)).toBeNull();
			if (bad !== keys && typeof bad === 'object') {
				expect(sanitizeReaction('wave', bad).ok).toBe(false);
				expect(sanitizeReaction('wave', { inner: counted(bad) }).ok).toBe(false);
			}
		}
		expect(sanitizeCursor(['a'.repeat(2049)], 0, false)).toBeNull();
		for (const single of [Array(32).fill(0), Array(3).fill('a'.repeat(700)), [[[[]]]], new String('B7'), new Number(5)]) {
			expect(sanitizeCursor([single], 0, false)).toBeNull();
		}
		for (const args of [['B7', 1], [[1, 2], 3], [{ x: 1, y: 2 }, {}], [null, null]]) expect(sanitizeCursor(args, 0, true)).toBeNull();
		BigInt.prototype.toJSON = function () { return String(this); };
		try { expect(sanitizeCursor([{ id: 5n }], 0, false)).toEqual({ id: '5' }); } finally { delete BigInt.prototype.toJSON; }
		const throwing = { toJSON() { throw new Error('private'); } };
		for (const sample of [throwing, { x: 1, y: 2, inner: throwing }]) {
			expect(sanitizeCursor([sample], 0, false)).toBeNull();
			expect(sanitizeReaction('wave', sample)).toEqual({ ok: false, reason: 'reaction payload is not JSON-serializable' });
		}
		const loop = { x: 1 };
		loop.self = loop;
		expect(sanitizeCursor([loop], 0, false)).toBeNull();
		expect(warn).not.toHaveBeenCalled();
	});

	it('drops direct cursor handler samples with throwing getters or proxies and warns once', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		env = createTestEnv();
		const board = live.multiplayer({
			topic: (ctx, id) => 'board:' + id,
			topicArgs: 1,
			init: async () => [],
			cursors: true
		});
		const published = [];
		const cap = (topic, event, data) => published.push({ topic, event, data });
		const ctx = {
			user: { id: 'alice' },
			ws: { id: 'ws-alice' },
			tenantId: null,
			publish: cap,
			_publishWire: cap
		};
		const revocable = Proxy.revocable({ x: 1, y: 2 }, {});
		revocable.revoke();
		const samples = [
			{ x: NaN, y: 2 },
			{ x: 1, y: Infinity },
			{ get x() { throw new Error('getter-x'); }, y: 2 },
			{ x: 1, y: 2, get label() { throw new Error('getter-label'); } },
			{ x: 1, y: 2, nested: { get bad() { throw new Error('getter-nested'); } } },
			{ x: 1, y: 2, list: [revocable.proxy] },
			{ x: 1, y: 2, nested: new Proxy({}, { getPrototypeOf() { throw new Error('proxy-proto'); } }) },
			new Proxy({ x: 1, y: 2 }, { ownKeys() { throw new Error('proxy-keys'); } }),
			new Proxy({ x: 1, y: 2 }, { get() { throw new Error('proxy-get'); } }),
			revocable.proxy
		];
		for (const sample of samples) {
			await expect(board.__cursorMove(ctx, 'c1', sample)).resolves.toBeUndefined();
			await expect(board.__cursorReportViewport(ctx, 'c1', sample)).resolves.toBeUndefined();
		}
		expect(published).toEqual([]);
		expect(warn).toHaveBeenCalledTimes(1);

		await board.__cursorMove(ctx, 'c1', { x: 5, y: 6 });
		expect(published).toHaveLength(1);
		expect(published[0].data).toMatchObject({ key: 'alice', x: 5, y: 6 });
		expect(warn).toHaveBeenCalledTimes(1);
	});

	it('a late joiner loads the lock a member took, and the member\'s later release reaches it', async () => {
		boardEnv();
		const alice = env.connect({ id: 'alice', name: 'Alice' });
		alice.subscribe('collab/board/__data', 'b2');
		alice.subscribe('collab/board/__presence', 'b2');
		await settle();
		await alice.call('collab/board/__presence/update', 'b2', { 'lock:title': true });

		const carol = env.connect({ id: 'carol', name: 'Carol' });
		carol.subscribe('collab/board/__data', 'b2');
		const roster = carol.subscribe('collab/board/__presence', 'b2');
		await settle();
		expect(roster.value.find((e) => e.key === 'alice')).toEqual({ key: 'alice', 'lock:title': true, data: { name: 'Alice' } });

		await alice.call('collab/board/__presence/update', 'b2', { 'lock:title': null });
		await settle();
		expect(roster.value.find((e) => e.key === 'alice')['lock:title']).toBe(null);
	});

	it('a module guard covers the send paths, as it does for the generated registry', async () => {
		env = createTestEnv();
		env.register('collab', {
			_guard: guard((ctx) => { if (ctx.user?.id === 'eve') throw new LiveError('FORBIDDEN', 'not here'); }),
			board: live.multiplayer({
				topic: (ctx, id) => 'board:' + id,
				topicArgs: 1,
				init: async () => [],
				presence: (ctx) => ({ name: ctx.user.name }),
				typing: true
			})
		});
		const alice = env.connect({ id: 'alice', name: 'Alice' });
		alice.subscribe('collab/board/__data', 'b4');
		const roster = alice.subscribe('collab/board/__presence', 'b4');
		await settle();
		// Eve holds a membership; the module guard still refuses her sends.
		_presenceRefForTest().set('board:b4\0eve', { count: 1, timer: null, data: { name: 'Eve' } });
		try {
			const eve = env.connect({ id: 'eve', name: 'Eve' });
			await expect(eve.call('collab/board/__presence/update', 'b4', { typing: true })).rejects.toThrow('not here');
			await settle();
			expect(roster.value.map((e) => e.key)).toEqual(['alice']);
		} finally {
			_presenceRefForTest().delete('board:b4\0eve');
		}
	});

	it('the test client merges presence frames as the browser client does when an update overtakes its join', async () => {
		boardEnv();
		const alice = env.connect({ id: 'alice', name: 'Alice' });
		alice.subscribe('collab/board/__data', 'b3');
		const roster = alice.subscribe('collab/board/__presence', 'b3');
		await settle();
		// Frames as a relay between instances may deliver them: a member's
		// update ahead of its join.
		env.platform.publish('board:b3:presence', 'update', { key: 'dan', typing: true, _p: 'x.1', _n: 1 });
		env.platform.publish('board:b3:presence', 'join', { key: 'dan', data: { name: 'Dan' } });
		await settle();
		expect(roster.value.find((e) => e.key === 'dan')).toEqual({ key: 'dan', data: { name: 'Dan' }, typing: true });
		// A repeated join replaces the joined entry.
		env.platform.publish('board:b3:presence', 'join', { key: 'dan', data: { name: 'Dan 2' } });
		await settle();
		expect(roster.value.find((e) => e.key === 'dan')).toEqual({ key: 'dan', data: { name: 'Dan 2' } });
	});
});
