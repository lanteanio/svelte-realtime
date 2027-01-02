// A durable store keeps the fingerprint of a call's arguments for up to two
// days, and servers of different versions share it. So its value cannot change,
// however it is computed.

import { createRequire, syncBuiltinESMExports } from 'node:module';
import { afterEach, expect, it, vi } from 'vitest';
import { live, __register, handleRpc, _prepareHmr, _resetIdempotencyStore } from '../src/server.js';
import { _resetTenantResolver, _setTenantResolver } from '../src/server/tenant.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { toArrayBuffer } from './helpers/encode.js';

afterEach(() => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	_resetIdempotencyStore();
	_prepareHmr();
});

const corpus = () => {
	class Point { constructor() { this.y = 2; this.x = 1; } }
	let deep = { leaf: true };
	for (let i = 0; i < 40; i++) deep = { deep };
	const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => ['k' + (37 * i) % 30, i]));
	return {
		'no arguments': [],
		'values': [1, -0, 1.5e300, NaN, Infinity, true, null, undefined, 'text', ''],
		'keys in any order': [{ b: 1, a: 2, B: 3, 10: 4, 9: 5, _: 6, 'a b': 7 }],
		'text that needs escaping': ['"', '\\', '\n\u0001\u007f', 'é', '\u2028', '\ud800', '\udc00x', '😀', { 'quote"': 1, 'ü': 2, '\ud83d': 3 }],
		'long text': ['x'.repeat(41), 'y'.repeat(40), 'z'.repeat(5000)],
		'undefined in an object and a gap in a list': [{ a: undefined, b: [1, , 3] }],
		'lists in lists': [[[], [[1], {}], [{}]]],
		'many keys': [many],
		'many values': [Array.from({ length: 1200 }, (_, i) => i)],
		'deep': [deep],
		'without a prototype': [Object.assign(Object.create(null), { z: 1, y: { x: 2 } })],
		'a class': [new Point(), { inner: new Point() }],
		'a date': [new Date(0), new Date(NaN)],
		'bytes': [new Uint8Array([1, 2, 3]), { b: new Uint8Array([4]).buffer, a: 'text' }, new Float32Array([1])],
		'an own key named __proto__': [JSON.parse('{"__proto__": {"a": 1}, "a": 2}')],
		'a function': [{ a: () => 1 }],
		'a symbol': [Symbol('a')],
		'a big integer': [1n],
		'a map': [new Map()]
	};
};

const V060 = {
	'no arguments': '4f53cda18c2baa0c0354bb5f9a3ecbe5',
	'values': '2e7040f6ccf3478c8675126134d207ff',
	'keys in any order': '2c7d713ab2a236e056e85bed2c0ac1a5',
	'text that needs escaping': '3809b70b3368ff076c5789acee27844a',
	'long text': 'a41a8c16457a72790a3961a22fa394e8',
	'undefined in an object and a gap in a list': '9bd78f2ebce89f5b0294561627fbb188',
	'lists in lists': '0e178a70984325965f37edeab9f80117',
	'many keys': 'c152ac722a809380f491b3b3fe8c3c3a',
	'many values': 'c1c3897c11db8b72c6af66a1d6c323d8',
	'deep': '28bbb97dc9fa8e7ed13f24c517821014',
	'without a prototype': 'cea21b65fea5bb51f2a1954b7877c592',
	'a class': 'b89eed039306e094f54f88807e111763',
	'a date': '4467a448f278adb120b6e9e5076485db',
	'bytes': 'bdf0cd89936a865b1d89a5681418650d',
	'an own key named __proto__': '6ab83accbd8f0c95a34f3209b471ab79',
	'a function': 'INVALID_REQUEST',
	'a symbol': 'INVALID_REQUEST',
	'a big integer': 'INVALID_REQUEST',
	'a map': 'INVALID_REQUEST'
};

it('keeps the fingerprints of 0.6.0', async () => {
	let print;
	const store = { async acquire() { return { acquired: true, async commit(value) { print = value.__srk_idem_fp; }, async abort() {} }; } };
	const call = live.idempotent({ store, keyFrom: () => 'key', name: 'corpus' }, live(async () => 1));
	const prints = {};
	for (const [name, args] of Object.entries(corpus())) {
		try { await call({ user: null, tenantId: null }, ...args); } catch (error) { print = error.code; }
		prints[name] = print;
	}
	expect(prints).toEqual(V060);
});

it('hashes the identity of a connected user once, and again when the id changes', async () => {
	const crypto = createRequire(import.meta.url)('node:crypto');
	const made = vi.spyOn(crypto, 'createHash');
	const hashed = vi.spyOn(crypto, 'hash');
	syncBuiltinESMExports();
	const keys = [];
	const store = { async acquire(key) { keys.push(key); return { acquired: true, async commit() {}, async abort() {} }; } };
	__register('print/work', live.idempotent({ store }, live(async () => 1)));
	const user = { id: 'ada' };
	const ws = mockWs(user), platform = mockPlatform();
	const call = async (key) => {
		handleRpc(ws, toArrayBuffer({ rpc: 'print/work', id: key, args: [{ amount: 1 }], idempotencyKey: key }), platform);
		await vi.waitFor(() => expect(platform.sent.find((frame) => frame.event === key)?.data).toMatchObject({ ok: true }));
	};
	const hashes = () => made.mock.calls.length + hashed.mock.calls.length;
	await call('one');
	expect(hashes()).toBe(2);
	await call('two');
	expect(hashes()).toBe(3);
	const ownerOf = (key) => /:(u[0-9a-f]{32}):/.exec(key)[1];
	expect(ownerOf(keys[1])).toBe(ownerOf(keys[0]));
	user.id = 'bob';
	await call('three');
	expect(ownerOf(keys[2])).not.toBe(ownerOf(keys[0]));
});

it('answers the offline queue when the tenant of the caller cannot be told', async () => {
	_setTenantResolver(() => { throw new Error('no tenant'); });
	try {
		const platform = mockPlatform();
		handleRpc(mockWs({ id: 'ada' }), toArrayBuffer({ rpc: '__offline/mark', id: 'mark', args: [] }), platform);
		// Without an answer the upload of the page waits for five seconds.
		await vi.waitFor(() => expect(platform.sent).toMatchObject([{ event: 'mark', data: { ok: false, code: 'INTERNAL_ERROR' } }]));
	} finally { _resetTenantResolver(); }
});
