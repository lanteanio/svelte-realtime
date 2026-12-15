import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { live } from '../src/server.js';
import { _presenceRef } from '../src/server/state.js';
import { sanitizeReaction } from '../src/shared/reaction.js';

const listeners = new Map();
const sent = [];

vi.mock('svelte-adapter-uws/client', () => {
	const on = (topic) => ({
		subscribe: (fn) => {
			if (!listeners.has(topic)) listeners.set(topic, new Set());
			listeners.get(topic).add(fn);
			return () => { listeners.get(topic)?.delete(fn); };
		}
	});
	const status = {
		subscribe: (fn) => {
			fn('open');
			return () => {};
		}
	};
	const conn = {
		on,
		status,
		denials: { subscribe: () => () => {} },
		send: (msg) => { sent.push(msg); return true; },
		sendQueued: (msg) => { sent.push(msg); return true; }
	};
	return { on, status, connect: () => conn, setTopicManaged: () => {} };
});

import { __stream } from '../src/client.js';

function joinAs(topic, key) {
	_presenceRef.set(topic + '\0' + key, { count: 1, timer: null, data: { name: key } });
}

describe('multiplayer security hardening', () => {
	beforeEach(() => {
		_presenceRef.clear();
		listeners.clear();
		sent.length = 0;
	});

	afterEach(() => {
		_presenceRef.clear();
	});

	it('drops undeclared ephemeral presence fields and invalid typing values', async () => {
		const room = live.multiplayer({
			topic: (_ctx, id) => 'sec:' + id,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user.id }),
			typing: true,
			topicArgs: 1
		});
		const published = [];
		const ctx = { user: { id: 'alice' }, ws: {}, publish: (_t, _e, d) => published.push(d) };
		joinAs('sec:r1', 'alice');

		await room.__presenceUpdate(ctx, 'r1', {
			evil: 'x'.repeat(200000),
			extra1: 1,
			extra2: 2
		});
		expect(published).toEqual([]);

		// Non-boolean typing payloads are rejected.
		await room.__presenceUpdate(ctx, 'r1', { typing: 'x'.repeat(100000) });
		expect(published).toEqual([]);

		// Valid boolean typing passes while arbitrary fields in the same delta are stripped.
		await room.__presenceUpdate(ctx, 'r1', { typing: true, spoof: { nested: true }, big: 'y'.repeat(50000) });
		expect(published).toHaveLength(1);
		expect(Object.keys(published[0]).sort()).toEqual(['_n', '_p', 'key', 'typing']);
		expect(published[0].typing).toBe(true);
	});

	it('bounds undeclared lock releases and prevents disabled releases from starving enabled releases', async () => {
		const room = live.multiplayer({
			topic: (_ctx, id) => 'sec:' + id,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user.id }),
			locks: ['title'],
			topicArgs: 1
		});
		const published = [];
		const ctx = { user: { id: 'alice' }, ws: {}, publish: (_t, _e, d) => published.push(d) };
		joinAs('sec:r1', 'alice');

		// One undeclared release still clears a lock from before a redeploy.
		await room.__presenceUpdate(ctx, 'r1', { 'lock:old': null });
		expect(published).toHaveLength(1);
		expect(published[0]['lock:old']).toBeNull();

		// A flood of 100 undeclared lock releases is capped to <= 16 ephemeral keys and <= 2048 bytes.
		published.length = 0;
		const flood = {};
		for (let i = 0; i < 100; i++) flood['lock:fake_' + i] = null;
		await room.__presenceUpdate(ctx, 'r1', flood);
		expect(published).toHaveLength(1);
		const releasedKeys = Object.keys(published[0]).filter((k) => k.startsWith('lock:'));
		expect(releasedKeys.length).toBeLessThanOrEqual(16);
		expect(Buffer.byteLength(JSON.stringify(published[0]), 'utf8')).toBeLessThanOrEqual(2048);

		// In a selections-only room, 2048 disabled lock releases cannot starve a real selection release.
		const selRoom = live.multiplayer({
			topic: (_ctx, id) => 'sel:' + id,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user.id }),
			selections: 'offset',
			topicArgs: 1
		});
		published.length = 0;
		joinAs('sel:r1', 'alice');
		const starve = {};
		for (let i = 0; i < 2050; i++) starve['lock:k' + i] = null;
		starve.selection = null;
		await selRoom.__presenceUpdate(ctx, 'r1', starve);
		expect(published).toHaveLength(1);
		expect(Object.keys(published[0]).filter((k) => k.startsWith('lock:'))).toEqual([]);
		expect(published[0].selection).toBeNull();
	});

	it('preserves rich JSON-safe reaction metadata and longer tokens while rejecting spoofed, oversized, or invalid payloads', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const room = live.multiplayer({
				topic: (_ctx, id) => 'sec:' + id,
				init: async () => [],
				reactions: true,
				topicArgs: 1
			});
			const published = [];
			const ctx = { user: { id: 'alice' }, ws: {}, publish: (_t, _e, d) => published.push(d) };

			// Reserved keys are ignored while supported metadata (strings, coordinates, nested JSON) arrives intact.
			await room.__reactionEmit(ctx, 'r1', 'wave', {
				token: 'spoofed',
				key: 'bob',
				_p: 1,
				_n: 2,
				x: 1,
				y: 2,
				z: 3,
				color: 'blue',
				meta: { team: 'red', tags: ['hi', true, null] }
			});
			expect(published).toEqual([{
				key: 'alice',
				token: 'wave',
				x: 1,
				y: 2,
				z: 3,
				color: 'blue',
				meta: { team: 'red', tags: ['hi', true, null] }
			}]);

			// Tokens up to 256 UTF-8 bytes (including 65-character tokens) and optional undefined properties are delivered cleanly.
			published.length = 0;
			const token65 = 'r'.repeat(65);
			const token256 = 't'.repeat(256);
			await room.__reactionEmit(ctx, 'r1', token65, { x: 1, color: 'green', label: undefined });
			await room.__reactionEmit(ctx, 'r1', token256);
			expect(published).toEqual([
				{ key: 'alice', token: token65, x: 1, color: 'green' },
				{ key: 'alice', token: token256 }
			]);

			// Client-side sanitizer matches server rules on undefined props, reserved-key stripping,
			// non-plain objects, non-finite numbers, sparse arrays, and combined token+metadata size.
			expect(sanitizeReaction('heart', { x: 1, label: undefined, key: 'x'.repeat(2100) })).toEqual({
				ok: true,
				frame: { token: 'heart', x: 1 },
				metadata: { x: 1 }
			});
			expect(sanitizeReaction('heart', new Date()).ok).toBe(false);
			expect(sanitizeReaction('heart', new Map()).ok).toBe(false);
			expect(sanitizeReaction('heart', { x: NaN }).ok).toBe(false);
			expect(sanitizeReaction('heart', { list: [1, , 3] }).ok).toBe(false);
			expect(sanitizeReaction('t'.repeat(256), { pad: 'p'.repeat(1900) }).ok).toBe(false);

			// Invalid or oversized reactions are rejected whole (never half-stripped).
			published.length = 0;
			await room.__reactionEmit(ctx, 'r1', 'a'.repeat(257), { x: 1 });
			await room.__reactionEmit(ctx, 'r1', { evil: true }, { x: 1 });
			await room.__reactionEmit(ctx, 'r1', '', { x: 1 });
			await room.__reactionEmit(ctx, 'r1', 'heart', { x: 1, big: 'x'.repeat(2100) });
			await room.__reactionEmit(ctx, 'r1', 'heart', { x: 1, badNaN: NaN });
			await room.__reactionEmit(ctx, 'r1', 'heart', { x: 1, badInf: Infinity });
			await room.__reactionEmit(ctx, 'r1', 'heart', { a: { b: { c: { d: { tooDeep: 1 } } } } });
			await room.__reactionEmit(ctx, 'r1', 'heart', { ['k'.repeat(65)]: 1 });
			await room.__reactionEmit(ctx, 'r1', 'heart', new Date());
			const manyKeys = {};
			for (let i = 0; i < 33; i++) manyKeys['c' + i] = i;
			await room.__reactionEmit(ctx, 'r1', 'clap', manyKeys);
			expect(published).toEqual([]);
			expect(warn).toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});

	it('gates disabled multiplayer RPC handlers and keeps viewport flag immutable', async () => {
		const minimal = live.multiplayer({
			topic: (_ctx, id) => 'min:' + id,
			init: async () => [],
			topicArgs: 1
		});
		expect(minimal.__cursorMove).toBeUndefined();
		expect(minimal.__cursorReportViewport).toBeUndefined();
		expect(minimal.__presenceUpdate).toBeUndefined();
		expect(minimal.__reactionEmit).toBeUndefined();

		const cursorsOnly = live.multiplayer({
			topic: (_ctx, id) => 'cur:' + id,
			init: async () => [],
			cursors: true,
			topicArgs: 1
		});
		expect(cursorsOnly.__cursorMove).toBeTypeOf('function');
		expect(cursorsOnly.__cursorReportViewport).toBeTypeOf('function');
		expect(cursorsOnly.__presenceUpdate).toBeUndefined();
		expect(cursorsOnly.__reactionEmit).toBeUndefined();

		const published = [];
		const ctx = { user: { id: 'alice' }, publish: (_t, _e, d) => published.push(d) };
		await cursorsOnly.__cursorReportViewport(ctx, 'r1', { viewport: false, x: 1 });
		expect(published).toEqual([{ key: 'alice', viewport: true, x: 1 }]);
	});

	it('rejects Object.prototype lock suffixes on acquire, release, and explicit allowlists', async () => {
		for (const locksConfig of [true, ['__proto__', 'toString', 'title']]) {
			const room = live.multiplayer({
				topic: (_ctx, id) => 'sec:' + id,
				init: async () => [],
				presence: (ctx) => ({ name: ctx.user.id }),
				locks: locksConfig,
				topicArgs: 1
			});
			const published = [];
			const ctx = { user: { id: 'alice' }, ws: {}, publish: (_t, _e, d) => published.push(d) };
			joinAs('sec:r1', 'alice');

			for (const bad of ['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty', '']) {
				expect(room.__isStickyKey('lock:' + bad)).toBe(false);
				await room.__presenceUpdate(ctx, 'r1', { ['lock:' + bad]: true });
				await room.__presenceUpdate(ctx, 'r1', { ['lock:' + bad]: null });
			}
			expect(published).toEqual([]);

			expect(room.__isStickyKey('lock:title')).toBe(true);
			await room.__presenceUpdate(ctx, 'r1', { 'lock:title': true });
			expect(published).toHaveLength(1);
			expect(published[0]['lock:title']).toBe(true);
		}
	});

	it('caps client _presenceFieldOrder via LRU eviction and strips prototype pollution keys on ordered and unordered updates', async () => {
		const store = __stream('sec/presence', { merge: 'presence' });
		let latest = [];
		const unsub = store.subscribe((v) => { latest = v; });

		try {
			await vi.waitFor(() => {
				expect(sent.some((m) => m.rpc === 'sec/presence' || m.batch?.some((b) => b.rpc === 'sec/presence'))).toBe(true);
			});
			const frame0 = sent.find((m) => m.rpc === 'sec/presence' || m.batch?.some((b) => b.rpc === 'sec/presence'));
			const subReq = frame0.rpc === 'sec/presence' ? frame0 : frame0.batch.find((b) => b.rpc === 'sec/presence');

			for (const fn of listeners.get('__rpc') || []) {
				fn({ event: subReq.id, data: { ok: true, topic: 'sec:r1:presence', data: [{ key: 'alice', data: { name: 'Alice' } }] } });
			}

			const emit = (data) => {
				for (const fn of listeners.get('sec:r1:presence') || []) {
					fn({ event: 'update', data });
				}
			};
			for (let i = 1; i <= 200; i++) {
				const frame = JSON.parse(`{"key":"alice","_p":"p1","_n":${i},"f${i}":${i},"__proto__":{"polluted":true}}`);
				emit(frame);
			}

			expect(latest).toHaveLength(1);
			expect(Object.getPrototypeOf(latest[0])).toBe(Object.prototype);
			expect(({}).polluted).toBeUndefined();
			expect(latest[0].f200).toBe(200);

			// Out-of-order frame for a recently tracked field (f200) is still rejected.
			emit({ key: 'alice', _p: 'p1', _n: 199, f200: 999 });
			expect(latest[0].f200).toBe(200);

			// Field f1 (> 128 fields old) was evicted from _presenceFieldOrder, so _n: 1 is admitted again.
			emit({ key: 'alice', _p: 'p1', _n: 1, f1: 777 });
			expect(latest[0].f1).toBe(777);

			// Unordered update path also strips __proto__ / constructor / prototype cleanly.
			emit(JSON.parse('{"key":"alice","__proto__":{"pollutedUnordered":true},"typing":false}'));
			expect(Object.getPrototypeOf(latest[0])).toBe(Object.prototype);
			expect(({}).pollutedUnordered).toBeUndefined();
			expect(latest[0].typing).toBe(false);
		} finally {
			unsub();
		}
	});
});
