// CRDT documents: live.doc()/live.map()/live.array() registration, the
// sync/update/close handlers, the {read, write, comment} access record
// (boolean widening and enforcement on the update path), the close
// drain, HMR record survival, and the vite codegen surfaces. The replica
// authority and wire codec live in the adapter and are tested there; these
// tests inject a scripted runtime through the _setCrdtRuntime seam and
// assert the orchestration contract around it.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'fs';
import { resolve } from 'path';
import {
	live,
	createMessage,
	realtime,
	handleRpc,
	__register,
	close,
	_setCrdtRuntime,
	_resetCrdt,
	_prepareHmr,
	_restoreHmr,
	_crdtLoadError,
	LiveError
} from '../src/server.js';
import { mockWs } from './helpers/mock-ws.js';
import { WS_SUBSCRIPTIONS } from 'svelte-adapter-uws/testing';
import { mockPlatform, MOCK_PLATFORM_CONTRACT } from './helpers/mock-platform.js';
import { resolvePlatformContract } from '../src/server/platform-contract.js';
import { _setTenantResolver, _resetTenantResolver } from '../src/server/tenant.js';
import { enforceClusterPublishPolicy } from './helpers/cluster-publish-policy.js';
import svelteRealtime from '../src/vite.js';
import { _crdtDecls, _drainCrdtOnClose, _purgeCrdtDocs } from '../src/server/crdt.js';
import { REALTIME_ERROR_IDS, realtimeErrorDefinition } from '../src/error-registry.js';
import * as Y from 'yjs';
import { createCrdtAuthority, normalizeCrdtAccess } from 'svelte-adapter-uws/plugins/crdt/replica';
import { createCrdtWireCodec, CRDT_TOPIC_PREFIX, decodeCrdtIngressUpdate } from 'svelte-adapter-uws/plugins/crdt';

const textEncoder = new TextEncoder();
const toArrayBuffer = (obj) => textEncoder.encode(JSON.stringify(obj)).buffer;

let _id = 0;

/** Invoke a registered handler and return the RPC reply payload. */
async function call(ws, platform, path, args) {
	const before = platform.sent.length;
	handleRpc(ws, toArrayBuffer({ rpc: path, id: 'c' + ++_id, args }), platform);
	await vi.advanceTimersByTimeAsync(1);
	return platform.sent[before]?.data;
}

/** Invoke a no-reply handler (update/close) and let it settle. */
async function fire(ws, platform, path, args) {
	handleRpc(ws, toArrayBuffer({ rpc: path, args }), platform);
	await vi.advanceTimersByTimeAsync(1);
}

/** The boolean-widening / partial-record normalization the adapter ships. */
function normalizeAccess(value) {
	if (value !== null && typeof value === 'object') {
		return { read: !!value.read, write: !!value.write, comment: !!value.comment };
	}
	const b = !!value;
	return { read: b, write: b, comment: b };
}

/**
 * A scripted CRDT runtime: records every orchestration call and serves
 * canned diff/vector bytes, so the tests pin exactly what realtime asks of
 * the authority and what it does with the answers.
 */
function fakeRuntime(overrides = {}) {
	const calls = { acquire: [], release: [], apply: [], diff: [], stateVector: [], destroyed: 0 };
	const loaded = new Set();
	// Capture the persist hooks realtime passes so a test can drive a store
	// through the real store closure (the leader-gating lives there).
	let persist = null;
	const authority = {
		_persist: () => persist,
		acquire(topic) {
			calls.acquire.push(topic);
			if (overrides.acquire) return overrides.acquire(topic);
			loaded.add(topic);
			return Promise.resolve();
		},
		release(topic) {
			calls.release.push(topic);
		},
		admitUpdate(topic, bytes) {
			const out = this.applyUpdate(topic, bytes);
			return { ok: out !== null, applied: out !== null, bytes: out };
		},
		applyUpdate(topic, bytes) {
			calls.apply.push({ topic, bytes });
			if (overrides.applyUpdate) return overrides.applyUpdate(topic, bytes);
			return new Uint8Array(bytes);
		},
		diff(topic, sv) {
			calls.diff.push({ topic, sv });
			return new Uint8Array([1, 2, 3]);
		},
		stateVector(topic) {
			calls.stateVector.push(topic);
			return new Uint8Array([9]);
		},
		has(topic) {
			return loaded.has(topic);
		},
		destroy() {
			calls.destroyed++;
		}
	};
	return {
		calls,
		authority,
		mod: {
			documentBudget: true,
			CRDT_TOPIC_PREFIX: '__crdt:',
			normalizeCrdtAccess: normalizeAccess,
			createCrdtAuthority: (opts) => { persist = opts && opts.persist; return authority; },
			createCrdtWireCodec: () => ({ capability: 'crdt.protocol:1', schemaVersion: 1, encode: () => null })
		}
	};
}

/**
 * A fake cluster coordinator (the shape realtime detects as platform.crdt):
 * records relayed updates and sync requests, exposes the handlers realtime
 * registers so a test can drive inbound relay, and scripts acquirePersist.
 */
function fakeCrdtCluster(overrides = {}) {
	const calls = { relayed: [], syncRequested: [], syncReplied: [], acquirePersist: [] };
	let handlers = null;
	return {
		calls,
		instanceId: 'fake-instance',
		onMessage(h) { handlers = h; },
		hasTopic(declKey, topic) { return handlers.hasTopic(declKey, topic); },
		deliverUpdate(declKey, topic, bytes) { if (handlers && handlers.onUpdate) handlers.onUpdate(declKey, topic, bytes); },
		deliverSyncRequest(declKey, topic, sv, from) { if (handlers && handlers.onSyncRequest) handlers.onSyncRequest(declKey, topic, sv, from); },
		deliverSyncReply(declKey, topic, bytes) { if (handlers && handlers.onSyncReply) handlers.onSyncReply(declKey, topic, bytes); },
		relayUpdate(declKey, topic, bytes) { calls.relayed.push({ declKey, topic, bytes }); },
		requestSync(declKey, topic, sv) { calls.syncRequested.push({ declKey, topic, sv }); },
		sendSyncReply(declKey, topic, bytes, to) { calls.syncReplied.push({ declKey, topic, bytes, to }); },
		acquirePersist(topic) {
			calls.acquirePersist.push(topic);
			if (overrides.acquirePersist) return overrides.acquirePersist(topic);
			return Promise.resolve(true);
		},
		...(overrides.acquirePersistDetailed
			? {
					acquirePersistDetailed(topic) {
						(calls.acquirePersistDetailed ??= []).push(topic);
						return overrides.acquirePersistDetailed(topic);
					}
				}
			: {})
	};
}

/** A mock platform extended with recording wire methods. */
function wirePlatform() {
	const p = mockPlatform();
	p.wirePublished = [];
	p.unsubscribed = [];
	p.publishWire = (topic, event, data, codec, options) => {
		p.wirePublished.push({ topic, event, data, codec, options });
		return true;
	};
	p.unsubscribe = (ws, topic) => {
		p.unsubscribed.push(topic);
	};
	enforceClusterPublishPolicy(p);
	return p;
}

function registerDoc(moduleName, docExport) {
	__register(moduleName + '/board/__doc/sync', docExport.__docSync, moduleName);
	__register(moduleName + '/board/__doc/update', docExport.__docUpdate, moduleName);
	__register(moduleName + '/board/__doc/close', docExport.__docClose, moduleName);
}

let moduleSeq = 0;

function declareBoard(extra = {}) {
	const name = 'doc' + ++moduleSeq;
	const board = live.doc({
		// the seq in the topic keys a fresh declaration record per test
		topic: (ctx, roomId) => 'board' + moduleSeq + ':' + roomId,
		topicArgs: 1,
		...extra
	});
	registerDoc(name, board);
	return { name, board, topic: (roomId) => 'board' + moduleSeq + ':' + roomId };
}

describe('live.doc config validation', () => {
	it('rejects malformed configs eagerly', () => {
		expect(() => live.doc()).toThrow('config object');
		expect(() => live.doc({})).toThrow('topic');
		expect(() => live.doc({ topic: 't', guard: 'x' })).toThrow('guard');
		expect(() => live.doc({ topic: 't', persist: 5 })).toThrow('persist');
		expect(() => live.doc({ topic: 't', debounceWait: -1 })).toThrow('debounceWait');
		expect(() => live.doc({ topic: 't', snapshotEvery: 'lots' })).toThrow('snapshotEvery');
		expect(() => live.doc({ topic: 't', maxUpdateBytes: 0 })).toThrow('maxUpdateBytes');
		expect(() => live.doc({ topic: 't', maxDocumentBytes: 1 })).toThrow('maxDocumentBytes');
		expect(() => live.doc({ topic: 't', maxUpdateBytes: Number.MAX_SAFE_INTEGER + 1 })).toThrow('maxUpdateBytes');
	});

	it('marks the export with its kind for the codegen surfaces', () => {
		expect(live.doc({ topic: 'a' + ++moduleSeq }).__docKind).toBe('doc');
		expect(live.map({ topic: 'b' + ++moduleSeq }).__docKind).toBe('map');
		expect(live.array({ topic: 'c' + ++moduleSeq }).__docKind).toBe('array');
		expect(live.map({ topic: 'd' + ++moduleSeq }).__isDoc).toBe(true);
	});
});

describe('live.doc sync', () => {
	let rt;
	beforeEach(() => {
		vi.useFakeTimers();
		rt = fakeRuntime();
		_setCrdtRuntime(rt.mod);
	});
	afterEach(() => {
		_resetCrdt();
		_setCrdtRuntime(null);
		vi.useRealTimers();
	});

	it('loads the replica, subscribes the socket, and returns the exchange', async () => {
		const { name, topic } = declareBoard();
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		const res = await call(ws, platform, name + '/board/__doc/sync', ['r1', [0]]);
		expect(res.ok).toBe(true);
		expect(res.data.topic).toBe(topic('r1'));
		expect(res.data).toMatchObject({ maxUpdateBytes: 262144, maxFrameBytes: 1048576 });
		expect(typeof res.data.t).toBe('number');
		expect(res.data.access).toEqual({ read: true, write: true, comment: true });
		expect(res.data.diff).toBe(Buffer.from([1, 2, 3]).toString('base64'));
		expect(res.data.sv).toBe(Buffer.from([9]).toString('base64'));
		expect(ws.isSubscribed('__crdt:' + topic('r1'))).toBe(true);
		expect(rt.calls.acquire).toEqual([topic('r1')]);
		expect(rt.calls.diff[0].sv).toEqual([0]); // the client vector reached the diff
	});

	it('refuses a tenant-scoped document sync that the subscribe hooks never saw', async () => {
		_setTenantResolver((user) => user.org ?? null);
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const { name } = declareBoard();
			const ws = mockWs({ id: 'u1', org: 'acme' });
			const platform = wirePlatform();
			platform.subscribeHook = null;
			const res = await call(ws, platform, name + '/board/__doc/sync', ['r1', []]);
			expect(res).toMatchObject({ ok: false, code: 'TENANT_GUARD_REQUIRED' });
			// This platform records unsubscribes instead of applying them.
			expect(platform.unsubscribed.length).toBeGreaterThan(0);
			expect(platform.unsubscribed.every((topic) => /^__crdt:@t\/acme\//.test(topic))).toBe(true);
			const admitted = await call(mockWs({ id: 'u2', org: 'acme' }), wirePlatform(), name + '/board/__doc/sync', ['r1', []]);
			expect(admitted.ok).toBe(true);
		} finally {
			warn.mockRestore();
			_resetTenantResolver();
		}
	});

	it.each([['INTERNAL_ERROR', 'UNAVAILABLE'], [false, 'FORBIDDEN'], ['UNAUTHENTICATED', 'UNAUTHENTICATED']])('answers a subscribe hook that ends in %s with %s', async (denial, code) => {
		const { name } = declareBoard();
		const platform = wirePlatform();
		platform.subscribeHook = () => denial;
		const res = await call(mockWs({ id: 'u1' }), platform, name + '/board/__doc/sync', ['r1', []]);
		expect(res).toMatchObject({ ok: false, code });
	});

	it('widens a boolean guard and enforces a record guard', async () => {
		const { name } = declareBoard({ guard: () => true });
		const res = await call(mockWs({ id: 'u1' }), wirePlatform(), name + '/board/__doc/sync', ['r1', []]);
		expect(res.data.access).toEqual({ read: true, write: true, comment: true });

		const ro = declareBoard({ topic: (ctx, id) => 'preview:' + id, guard: () => ({ read: true }) });
		const res2 = await call(mockWs({ id: 'u2' }), wirePlatform(), ro.name + '/board/__doc/sync', ['r1', []]);
		expect(res2.data.access).toEqual({ read: true, write: false, comment: false });
	});

	it('denies the sync when the guard refuses read', async () => {
		const { name } = declareBoard({ guard: () => false });
		const res = await call(mockWs({ id: 'u1' }), wirePlatform(), name + '/board/__doc/sync', ['r1', []]);
		expect(res.ok).toBe(false);
		expect(res.code).toBe('FORBIDDEN');
		expect(rt.calls.acquire).toHaveLength(0); // denied before any load
	});

	it('propagates a throwing guard before resolving anything', async () => {
		const { name } = declareBoard({
			guard: async (ctx, roomId) => {
				if (roomId === 'locked') throw new Error('denied');
				return true;
			}
		});
		const res = await call(mockWs({ id: 'u1' }), wirePlatform(), name + '/board/__doc/sync', ['locked', []]);
		expect(res.ok).toBe(false);
		expect(rt.calls.acquire).toHaveLength(0);
	});

	it('does not double-acquire on a re-sync from the same socket, but refreshes access', async () => {
		let writeAllowed = true;
		const { name } = declareBoard({ guard: () => ({ read: true, write: writeAllowed }) });
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		const first = await call(ws, platform, name + '/board/__doc/sync', ['r1', []]);
		expect(first.data.access.write).toBe(true);
		writeAllowed = false; // a downgrade lands at the next sync
		const second = await call(ws, platform, name + '/board/__doc/sync', ['r1', []]);
		expect(second.data.access.write).toBe(false);
		expect(rt.calls.acquire).toHaveLength(1);
		expect(rt.calls.release).toHaveLength(0);
	});

	it('surfaces a subscribe denial and releases the acquired reference', async () => {
		const { name } = declareBoard();
		const platform = wirePlatform();
		platform.checkSubscribe = () => 'FORBIDDEN';
		const res = await call(mockWs({ id: 'u1' }), platform, name + '/board/__doc/sync', ['r1', []]);
		expect(res.ok).toBe(false);
		expect(res.code).toBe('FORBIDDEN');
		expect(rt.calls.acquire).toHaveLength(1);
		expect(rt.calls.release).toHaveLength(1);
	});

	it('records the wire topic in the adapter registry when the platform has no subscribe', async () => {
		const { name, topic } = declareBoard();
		const platform = wirePlatform();
		delete platform.subscribe;
		const ws = mockWs({ id: 'u1', [WS_SUBSCRIPTIONS]: new Set() });
		const res = await call(ws, platform, name + '/board/__doc/sync', ['r1', []]);
		expect(res.ok).toBe(true);
		expect(ws.getUserData()[WS_SUBSCRIPTIONS].has('__crdt:' + topic('r1'))).toBe(true);
	});

	it('refuses a sync at the subscription cap when the platform has no subscribe', async () => {
		const { name } = declareBoard();
		const platform = wirePlatform();
		delete platform.subscribe;
		const full = new Set(Array.from({ length: 65536 }, (_, i) => 'held:' + i));
		const ws = mockWs({ id: 'u1', [WS_SUBSCRIPTIONS]: full });
		const res = await call(ws, platform, name + '/board/__doc/sync', ['r1', []]);
		expect(res).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(res.error).toContain('RATE_LIMITED');
		expect(rt.calls.acquire).toHaveLength(1);
		expect(rt.calls.release).toHaveLength(1);
		expect(full.size).toBe(65536);
	});

	it('masks a failed replica load as an internal server error', async () => {
		_resetCrdt();
		const failing = fakeRuntime({ acquire: () => Promise.reject(new Error('db down')) });
		_setCrdtRuntime(failing.mod);
		const { name } = declareBoard();
		const res = await call(mockWs({ id: 'u1' }), wirePlatform(), name + '/board/__doc/sync', ['r1', []]);
		expect(res.ok).toBe(false);
		expect(res).toMatchObject({ code: 'INTERNAL_ERROR', error: 'Internal server error' });
		expect(JSON.stringify(res)).not.toContain('db down');
	});

	it('releases the reference when the socket closed mid-sync', async () => {
		let resolveAcquire;
		_resetCrdt();
		const gated = fakeRuntime({ acquire: () => new Promise((r) => { resolveAcquire = r; }) });
		_setCrdtRuntime(gated.mod);
		const { name } = declareBoard();
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		handleRpc(ws, toArrayBuffer({ rpc: name + '/board/__doc/sync', id: 'c' + ++_id, args: ['r1', []] }), platform);
		await vi.advanceTimersByTimeAsync(1);
		close(ws, { platform }); // the socket dies while the load is pending
		resolveAcquire();
		await vi.advanceTimersByTimeAsync(1);
		const res = platform.sent[platform.sent.length - 1]?.data;
		expect(res.ok).toBe(false);
		expect(gated.calls.acquire).toHaveLength(1);
		expect(gated.calls.release).toHaveLength(1); // no leaked reference
	});

	it('expires an unfinished chunked snapshot after its deadline and clears snapshots on close or erasure', async () => {
		const big = new Uint8Array(1100 * 1024);
		for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
		_resetCrdt();
		const chunkRt = fakeRuntime();
		chunkRt.authority.diff = () => big;
		chunkRt.authority.drop = () => true;
		_setCrdtRuntime(chunkRt.mod);
		const { name } = declareBoard();
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();

		const first = await call(ws, platform, name + '/board/__doc/sync', ['r1', [], 1]);
		expect(first.ok).toBe(true);
		expect(first.data.sync).toMatchObject({ parts: 3, bytes: big.length });
		const token = first.data.sync.token;

		// A slow client that asks for the next part gets a new deadline, one that repeats a part does not.
		const part = n => call(ws, platform, name + '/board/__doc/sync', ['r1', null, 1, { token, part: n }]);
		await vi.advanceTimersByTimeAsync(29000);
		expect((await part(1)).ok).toBe(true);
		await vi.advanceTimersByTimeAsync(29000);
		expect((await part(1)).ok).toBe(true);
		await vi.advanceTimersByTimeAsync(1001);
		expect(await part(2)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });

		// A fresh sync followed by erasure evicts the snapshot immediately.
		const second = await call(ws, platform, name + '/board/__doc/sync', ['r1', [], 1]);
		expect(second.ok).toBe(true);
		await _purgeCrdtDocs([second.data.topic]);
		expect(await call(ws, platform, name + '/board/__doc/sync', ['r1', null, 1, { token: second.data.sync.token, part: 1 }]))
			.toMatchObject({ ok: false, code: 'UNAVAILABLE' });
	});

	it('says up to where the page builds a document in pieces, while there is room for it', async () => {
		let answer;
		const asked = [], pieces = Uint8Array.of(1, 7, 3), small = Uint8Array.of(4, 5);
		rt.authority.answerSync = (...args) => { asked.push(args); return { format: 1, ...answer }; };
		const { name, topic } = declareBoard();
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		const sync = (...args) => call(ws, platform, name + '/board/__doc/sync', ['r1', ...args]);
		answer = { diff: small, pieces };
		expect((await sync([0], 1)).data).toMatchObject({ diff: 'BAU=', pieces: 'AQcD', sv: 'CQ==' });
		expect(asked).toEqual([[topic('r1'), [0], false]]);
		answer = { diff: small };
		expect((await sync([1, 7, 3], 1)).data).not.toHaveProperty('pieces');

		// Of several answers the first one says so.
		const large = new Uint8Array(700 * 1024).map((_, i) => i);
		answer = { diff: large, pieces };
		const first = await sync([0], 1);
		expect(first.data).toMatchObject({ pieces: 'AQcD', sync: { parts: 2, bytes: large.length } });
		const last = await sync(null, 1, { token: first.data.sync.token, part: 1 });
		expect(last.data).not.toHaveProperty('pieces');
		expect(Buffer.concat([first, last].map(({ data }) => Buffer.from(data.diff, 'base64'))).equals(large)).toBe(true);

		// So many authors that both vectors do not fit into one message.
		answer = { diff: small, pieces: new Uint8Array(800 * 1024) };
		const full = await sync([0], 1);
		expect(full).toMatchObject({ ok: true, data: { diff: 'BAU=', sv: 'CQ==' } });
		expect(full.data).not.toHaveProperty('pieces');
	});

	it('caps per-connection in-flight chunked snapshots with OVERLOADED without leaking mounts', async () => {
		const sixMib = new Uint8Array(6 * 1024 * 1024);
		_resetCrdt();
		const chunkRt = fakeRuntime();
		chunkRt.authority.diff = () => sixMib;
		_setCrdtRuntime(chunkRt.mod);
		const { name } = declareBoard();
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();

		// 2 mounts * 6 MiB = 12 MiB fits within the 16 MiB per-connection budget.
		expect((await call(ws, platform, name + '/board/__doc/sync', ['r1', [], 1])).ok).toBe(true);
		expect((await call(ws, platform, name + '/board/__doc/sync', ['r2', [], 2])).ok).toBe(true);
		// A 3rd concurrent 6 MiB snapshot would reach 18 MiB > 16 MiB: refused with OVERLOADED and released cleanly.
		expect(await call(ws, platform, name + '/board/__doc/sync', ['r3', [], 3]))
			.toMatchObject({ ok: false, code: 'OVERLOADED' });
		expect(chunkRt.calls.acquire).toEqual([expect.stringContaining(':r1'), expect.stringContaining(':r2'), expect.stringContaining(':r3')]);
		expect(chunkRt.calls.release).toEqual([expect.stringContaining(':r3')]);

		// Closing a mount gives its copy back.
		await call(ws, platform, name + '/board/__doc/close', ['r1', 1]);
		expect((await call(ws, platform, name + '/board/__doc/sync', ['r3', [], 3])).ok).toBe(true);
	});

	it('limits the copies of all connections together and takes new ones when a socket closes', async () => {
		const large = new Uint8Array(7.5 * 1024 * 1024);
		_resetCrdt();
		const chunkRt = fakeRuntime();
		chunkRt.authority.diff = () => large;
		_setCrdtRuntime(chunkRt.mod);
		const { name } = declareBoard();
		const platform = wirePlatform();
		const open = (ws, room, mount) => call(ws, platform, name + '/board/__doc/sync', [room, [], mount]);

		// 256 MiB hold 34 copies of 7.5 MiB, one per connection.
		const sockets = Array.from({ length: 36 }, (_, i) => mockWs({ id: 'u' + i }));
		for (let i = 0; i < 34; i++) expect((await open(sockets[i], 'r0', 0)).ok).toBe(true);
		// Nobody holds more than one, so nobody gives way.
		expect(await open(sockets[34], 'r0', 0)).toMatchObject({ ok: false, code: 'OVERLOADED' });
		// A repeated sync replaces its own copy.
		expect((await open(sockets[0], 'r0', 0)).ok).toBe(true);
		expect(await open(sockets[34], 'r0', 0)).toMatchObject({ ok: false, code: 'OVERLOADED' });
		_drainCrdtOnClose(sockets[0]);
		expect((await open(sockets[34], 'r0', 0)).ok).toBe(true);
		expect(await open(sockets[35], 'r0', 0)).toMatchObject({ ok: false, code: 'OVERLOADED' });
	});

	it('takes a copy from whoever holds the most when the copies of all connections are full', async () => {
		const large = new Uint8Array(7.5 * 1024 * 1024);
		_resetCrdt();
		const chunkRt = fakeRuntime();
		chunkRt.authority.diff = () => large;
		_setCrdtRuntime(chunkRt.mod);
		const { name } = declareBoard();
		const platform = wirePlatform();
		const open = (ws, room, mount) => call(ws, platform, name + '/board/__doc/sync', [room, [], mount]);
		const next = (ws, token, part = 1) => call(ws, platform, name + '/board/__doc/sync', ['r0', null, 0, { token, part }]);

		// One user holds a copy on each of 32 connections and never fetches a further part.
		const hoarder = Array.from({ length: 32 }, () => mockWs({ id: 'hoarder' }));
		const held = [];
		for (const ws of hoarder) held.push((await open(ws, 'r0', 0)).data.sync.token);
		// Two others hold one copy each, and the 256 MiB are taken.
		const slow = mockWs({ id: 'slow' });
		const slowToken = (await open(slow, 'r0', 0)).data.sync.token;
		const second = mockWs({ id: 'second' });
		expect((await open(second, 'r0', 0)).ok).toBe(true);

		// The next one is served. The user with 32 copies gives up the newest one.
		const late = mockWs({ id: 'late' });
		const answer = await open(late, 'r0', 0);
		expect(answer.ok).toBe(true);
		expect((await next(late, answer.data.sync.token)).ok).toBe(true);
		expect(await next(hoarder[31], held[31])).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
		// A single copy stays, however long its client takes for the next part.
		expect((await next(slow, slowToken)).ok).toBe(true);
		// Fetching a part of every copy keeps none of the room: the same user gives
		// way again, with the copy that is least far along.
		for (let i = 0; i < 31; i++) expect((await next(hoarder[i], held[i])).ok).toBe(true);
		for (let i = 0; i < 31; i++) if (i !== 7) expect((await next(hoarder[i], held[i], 2)).ok).toBe(true);
		expect((await open(mockWs({ id: 'later' }), 'r0', 0)).ok).toBe(true);
		expect(await next(hoarder[7], held[7], 2)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
		expect((await next(hoarder[0], held[0], 3)).ok).toBe(true);
		expect((await next(slow, slowToken, 2)).ok).toBe(true);
	});

	/** Open a document like the client: part after part over the person's own line, again one second after a refusal. */
	function reader(platform, path, ws, partMs) {
		let line = 0;
		const get = async (args) => {
			const id = 'c' + ++_id;
			handleRpc(ws, toArrayBuffer({ rpc: path, id, args }), platform);
			let at;
			while ((at = platform.sent.findIndex(sent => sent.event === id)) === -1) await new Promise(r => setTimeout(r, 1));
			const answer = platform.sent.splice(at, 1)[0].data;
			line = Math.max(line, Date.now()) + partMs;
			await new Promise(r => setTimeout(r, line - Date.now()));
			return answer;
		};
		return async (room, mount) => {
			for (;;) {
				const first = await get([room, [], mount]);
				let ok = first.ok;
				for (let part = 1; ok && part < first.data.sync.parts; part++) {
					ok = (await get([room, null, mount, { token: first.data.sync.token, part }])).ok;
				}
				if (ok) return Date.now();
				await new Promise(r => setTimeout(r, 1000));
			}
		};
	}

	it.each([[40, 2, 7], [36, 3, 5]])('lets %i people who open %i large documents each at the same time finish', async (people, documents, mib) => {
		const large = new Uint8Array(mib * 1024 * 1024);
		_resetCrdt();
		const chunkRt = fakeRuntime();
		chunkRt.authority.diff = () => large;
		_setCrdtRuntime(chunkRt.mod);
		const { name } = declareBoard();
		const platform = wirePlatform();
		let opened = 0;
		for (let i = 0; i < people; i++) {
			const open = reader(platform, name + '/board/__doc/sync', mockWs({ id: 'u' + i }), 100);
			for (let d = 0; d < documents; d++) open('r' + d, d).then(() => { opened++; });
		}
		for (let s = 0; s < 30 && opened < people * documents; s++) await vi.advanceTimersByTimeAsync(1000);
		expect(opened).toBe(people * documents);
	}, 30000);

	it.each([['never fetch', 0], ['fetch a part every four seconds', 4000]])('opens two documents of one person next to 18 guests who hold two copies each and %s', async (_name, every) => {
		const large = new Uint8Array(7 * 1024 * 1024);
		_resetCrdt();
		const chunkRt = fakeRuntime();
		chunkRt.authority.diff = () => large;
		_setCrdtRuntime(chunkRt.mod);
		const { name } = declareBoard({ guard: () => true });
		const platform = wirePlatform();
		const path = name + '/board/__doc/sync';
		for (let i = 0; i < 18; i++) {
			const ws = mockWs();
			for (let mount = 0; mount < 2; mount++) {
				if (every) reader(platform, path, ws, every / 2)('r' + mount, mount);
				else {
					const hold = async () => { await call(ws, platform, path, ['r' + mount, [], mount]); setTimeout(hold, 20000); };
					hold();
				}
			}
		}
		await vi.advanceTimersByTimeAsync(100);
		const open = reader(platform, path, mockWs({ id: 'ann' }), 100);
		const start = Date.now();
		const times = [];
		for (let d = 0; d < 2; d++) open('r' + d, d).then(at => times.push(at - start));
		await vi.advanceTimersByTimeAsync(8000);
		expect(times).toHaveLength(2);
	}, 30000);

	it('takes no copy away when that would not make enough room', async () => {
		_resetCrdt();
		const chunkRt = fakeRuntime();
		let size = 7.5 * 1024 * 1024;
		chunkRt.authority.diff = () => new Uint8Array(size);
		_setCrdtRuntime(chunkRt.mod);
		const { name } = declareBoard();
		const platform = wirePlatform();
		const open = (ws, room, mount) => call(ws, platform, name + '/board/__doc/sync', [room, [], mount]);
		// 254 MiB in single copies, and one user with two small ones.
		for (let i = 0; i < 34; i++) {
			if (i === 33) size = 6.5 * 1024 * 1024;
			expect((await open(mockWs({ id: 'single' + i }), 'r0', 0)).ok).toBe(true);
		}
		size = 600 * 1024;
		const two = mockWs({ id: 'two' });
		const tokens = [];
		for (let i = 0; i < 2; i++) tokens.push((await open(two, 'r' + i, i)).data.sync.token);
		size = 7.5 * 1024 * 1024;
		expect(await open(mockWs({ id: 'late' }), 'r0', 0)).toMatchObject({ ok: false, code: 'OVERLOADED' });
		for (let i = 0; i < 2; i++) {
			expect((await call(two, platform, name + '/board/__doc/sync', ['r' + i, null, i, { token: tokens[i], part: 1 }])).ok).toBe(true);
		}
	});

	it('refuses an oversized state vector whose metadata alone cannot fit in a sync frame', async () => {
		const giantSv = new Uint8Array(800 * 1024);
		_resetCrdt();
		const chunkRt = fakeRuntime();
		chunkRt.authority.stateVector = () => giantSv;
		_setCrdtRuntime(chunkRt.mod);
		const { name } = declareBoard();
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();

		const res = await call(ws, platform, name + '/board/__doc/sync', ['r1', [], 1]);
		expect(res).toMatchObject({ ok: false, code: 'DOCUMENT_TOO_LARGE' });
		expect(res.params.actual).toBeGreaterThan(res.params.limit);
		expect(chunkRt.calls.release).toHaveLength(1);
	});

	it('still serves a tiny diff when metadata leaves less than 4 KiB but the single frame fits', async () => {
		// 781,000 raw sv bytes -> ~1,041,336 base64 chars; leaves ~2.9 KiB under DOC_SYNC_FRAME_LIMIT.
		// A 3-byte diff fits in one frame and must succeed rather than failing with actual <= limit.
		const tightSv = new Uint8Array(781000);
		_resetCrdt();
		const chunkRt = fakeRuntime();
		chunkRt.authority.stateVector = () => tightSv;
		chunkRt.authority.diff = () => new Uint8Array([1, 2, 3]);
		_setCrdtRuntime(chunkRt.mod);
		const { name } = declareBoard();
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();

		const res = await call(ws, platform, name + '/board/__doc/sync', ['r1', [], 1]);
		expect(res.ok).toBe(true);
		expect(res.data.diff).toBe(Buffer.from([1, 2, 3]).toString('base64'));
		expect(res.data.sync).toBeUndefined();
	});
});

describe('live.doc update path', () => {
	let rt;
	beforeEach(() => {
		vi.useFakeTimers();
		rt = fakeRuntime();
		_setCrdtRuntime(rt.mod);
	});
	afterEach(() => {
		_resetCrdt();
		_setCrdtRuntime(null);
		vi.useRealTimers();
	});

	it('applies an authorized update and fans it out excluding the sender', async () => {
		const { name, topic } = declareBoard();
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		await call(ws, platform, name + '/board/__doc/sync', ['r1', []]);
		await fire(ws, platform, name + '/board/__doc/update', ['r1', [5, 6, 7]]);
		expect(rt.calls.apply).toEqual([{ topic: topic('r1'), bytes: [5, 6, 7] }]);
		expect(platform.wirePublished).toHaveLength(1);
		const pub = platform.wirePublished[0];
		expect(pub.topic).toBe('__crdt:' + topic('r1'));
		expect(pub.event).toBe('crdt');
		expect(pub.data).toEqual({ op: 'update', bytes: [5, 6, 7] });
		expect(pub.options.excludeWs).toBe(ws);
	});

	it('checks bindings and active mounts, owns decoded bytes across awaits and rechecks the resolved route', async () => {
		const registerIngress = vi.fn();
		Object.assign(rt.mod, { features: { ingressBind: true }, registerIngress, CRDT_INGRESS_KIND: 'crdt.update:1', decodeCrdtIngressUpdate });
		_setCrdtRuntime(rt.mod);
		_setCrdtRuntime(rt.mod);
		expect(registerIngress).toHaveBeenCalledTimes(1);
		const [kind, ingress] = registerIngress.mock.calls[0];
		expect(kind).toBe('crdt.update:1');
		let gate = true;
		const { name, topic } = declareBoard({ guard: () => gate });
		const target = { path: name + '/board/__doc/update', room: ['r1'] };
		const ws = mockWs({ id: 'editor' });
		const platform = wirePlatform();
		const beforeExecute = vi.fn(async () => {});
		const hooks = realtime({ message: createMessage({ beforeExecute }) });
		expect(ingress.bind(ws, target, platform)).toBe(false);
		hooks.open(ws, { platform, message: hooks.message });
		expect(ingress.bind(ws, target, platform)).toBe(true);
		expect(ingress.bind(ws, { ...target, room: [] }, platform)).toBe(false);
		expect(ingress.bind(ws, { ...target, path: name + '/board/__doc/sync' }, platform)).toBe(false);
		for (const id of [3, 4]) await call(ws, platform, name + '/board/__doc/sync', ['r1', [], id]);
		const payload = Uint8Array.of(3, 17, 18);
		ingress.route(ws, target, ingress.decode(payload, 1), platform);
		payload.fill(0);
		await vi.advanceTimersByTimeAsync(1);
		const bytes = Uint8Array.of(17, 18);
		expect(beforeExecute).toHaveBeenCalledWith(ws, target.path, ['r1', bytes, 3]);
		expect(rt.calls.apply).toEqual([{ topic: topic('r1'), bytes }]);

		// The guard decides on what a mount sent before it closed. What it sends later does not count.
		const waiting = Promise.withResolvers();
		gate = waiting.promise;
		const route = (mountId) => ingress.route(ws, target, { mountId, bytes }, platform);
		route(3);
		await vi.advanceTimersByTimeAsync(1);
		await fire(ws, platform, name + '/board/__doc/close', ['r1', 3]);
		expect(rt.calls.apply).toHaveLength(1);
		waiting.resolve(true);
		gate = true;
		await vi.advanceTimersByTimeAsync(1);
		expect(rt.calls.apply).toHaveLength(2);
		route(3);
		await vi.advanceTimersByTimeAsync(1);
		expect(rt.calls.apply).toHaveLength(2);
		route(4);
		await vi.advanceTimersByTimeAsync(1);
		expect(rt.calls.apply).toHaveLength(3);
		const replacement = vi.fn();
		__register(target.path, live.volatile(replacement), name);
		route(4);
		await vi.advanceTimersByTimeAsync(1);
		expect(replacement).not.toHaveBeenCalled();
		close(ws, { platform });
	});

	it('keeps raw bytes for binary peers and materializes ordinary JSON for text peers and worker relay', async () => {
		const applied = Uint8Array.of(9, 8, 7);
		rt.authority.applyUpdate = () => applied;
		const encode = vi.fn((_event, data) => data.bytes);
		rt.mod.createCrdtWireCodec = () => ({ capability: 'crdt.protocol:1', schemaVersion: 1, encode });
		const { name } = declareBoard();
		const ws = mockWs({ id: 'editor' });
		const platform = wirePlatform();
		await call(ws, platform, name + '/board/__doc/sync', ['r1', []]);
		await fire(ws, platform, name + '/board/__doc/update', ['r1', [1, 2]]);
		const { event, data, codec } = platform.wirePublished[0];
		expect(codec.encode(event, data, null)).toBe(applied);
		const fallback = { op: 'update', bytes: [9, 8, 7] };
		expect(JSON.parse(JSON.stringify(data))).toEqual(fallback);
		const relayed = structuredClone(data);
		expect(relayed).toEqual(fallback);
		expect(codec.encode(event, relayed, null)).toEqual(fallback.bytes);
	});

	it('refuses an update above the default server budget before reading or copying its bytes', async () => {
		const { name, board, topic } = declareBoard();
		const ws = mockWs({ id: 'editor' });
		const platform = wirePlatform();
		await call(ws, platform, name + '/board/__doc/sync', ['r1', [], 1]);

		const bytes = new Array(262145);
		const readByte = vi.fn(() => 0);
		Object.defineProperty(bytes, 0, { get: readByte });
		await expect(board.__docUpdate({ ws, platform }, 'r1', bytes, 1)).rejects.toMatchObject({
			code: 'UPDATE_TOO_LARGE', params: { limit: 262144, actual: 262145 }
		});
		expect(readByte).not.toHaveBeenCalled();
		expect(rt.calls.apply).toHaveLength(0);
		expect(platform.wirePublished).toHaveLength(0);
		expect(platform.sent.some(packet => packet.event === 'document-refusal' &&
			packet.data.topic === topic('r1') && packet.data.mountId === 1)).toBe(true);
	});

	it('checks the raw update length before handing an array to the authority', async () => {
		rt.authority.admitUpdate = vi.fn();
		const createAuthority = vi.spyOn(rt.mod, 'createCrdtAuthority');
		const { name } = declareBoard({ maxUpdateBytes: 3, maxDocumentBytes: 12 });
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		await call(ws, platform, name + '/board/__doc/sync', ['r1', []]);
		expect(createAuthority).toHaveBeenCalledWith(expect.objectContaining({ maxUpdateBytes: 3, maxDocumentBytes: 12 }));

		expect(await call(ws, platform, name + '/board/__doc/update', ['r1', [1, 2, 3, 4]]))
			.toMatchObject({ ok: false, code: 'UPDATE_TOO_LARGE', params: { limit: 3, actual: 4 } });
		expect(rt.authority.admitUpdate).not.toHaveBeenCalled();
		expect(rt.calls.apply).toHaveLength(0);
		expect(platform.wirePublished).toHaveLength(0);
	});

	it('drops an update from a connection that never synced', async () => {
		const { name } = declareBoard();
		const synced = mockWs({ id: 'u1' });
		const stranger = mockWs({ id: 'u2' });
		const platform = wirePlatform();
		await call(synced, platform, name + '/board/__doc/sync', ['r1', []]);
		await fire(stranger, platform, name + '/board/__doc/update', ['r1', [1]]);
		expect(rt.calls.apply).toHaveLength(0);
		expect(platform.wirePublished).toHaveLength(0);
	});

	it('drops an update from a read-only connection (the current guard gates it)', async () => {
		const { name } = declareBoard({ guard: () => ({ read: true }) });
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		await call(ws, platform, name + '/board/__doc/sync', ['r1', []]);
		await fire(ws, platform, name + '/board/__doc/update', ['r1', [1]]);
		expect(rt.calls.apply).toHaveLength(0);
		expect(platform.wirePublished).toHaveLength(0);
	});

	it('drops an update for a different document than the one synced', async () => {
		const { name } = declareBoard();
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		await call(ws, platform, name + '/board/__doc/sync', ['r1', []]);
		await fire(ws, platform, name + '/board/__doc/update', ['r2', [1]]);
		expect(rt.calls.apply).toHaveLength(0);
	});

	it('does not fan out when the authority rejects the bytes', async () => {
		_resetCrdt();
		const rejecting = fakeRuntime({ applyUpdate: () => null });
		_setCrdtRuntime(rejecting.mod);
		const { name } = declareBoard();
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		await call(ws, platform, name + '/board/__doc/sync', ['r1', []]);
		await fire(ws, platform, name + '/board/__doc/update', ['r1', [255]]);
		expect(rejecting.calls.apply).toHaveLength(1);
		expect(platform.wirePublished).toHaveLength(0);
	});

	it.each([false, true])('uses JSON for documents without declared publishWire (method present: %s)', async (present) => {
		const { name, topic } = declareBoard();
		const ws = mockWs({ id: 'u1' });
		const worker = present ? wirePlatform() : mockPlatform();
		if (!present) enforceClusterPublishPolicy(worker);
		resolvePlatformContract(MOCK_PLATFORM_CONTRACT, 'test').assertWorker(worker);
		const platform = Object.create(worker);
		const readMethod = vi.fn(() => worker.sendCoalesced);
		Object.defineProperty(platform, 'sendCoalesced', { get: readMethod });
		await call(ws, platform, name + '/board/__doc/sync', ['r1', []]);
		await fire(ws, platform, name + '/board/__doc/update', ['r1', [5]]);
		if (present) expect(worker.wirePublished).toHaveLength(0);
		expect(readMethod.mock.calls.length).toBeLessThanOrEqual(1);
		const pub = platform.published.find((p) => p.topic === '__crdt:' + topic('r1'));
		expect(pub).toBeDefined();
		expect(pub.data).toEqual({ op: 'update', bytes: [5] });
	});
});

describe('live.doc close and drain', () => {
	let rt;
	beforeEach(() => {
		vi.useFakeTimers();
		rt = fakeRuntime();
		_setCrdtRuntime(rt.mod);
	});
	afterEach(() => {
		_resetCrdt();
		_setCrdtRuntime(null);
		vi.useRealTimers();
	});

	it('releases one mount on __doc/close and unsubscribes the wire topic', async () => {
		const { name, topic } = declareBoard();
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		await call(ws, platform, name + '/board/__doc/sync', ['r1', []]);
		await fire(ws, platform, name + '/board/__doc/close', ['r1']);
		expect(rt.calls.release).toEqual([topic('r1')]);
		expect(platform.unsubscribed).toEqual(['__crdt:' + topic('r1')]);
		// a second close is a no-op (the reference is already gone)
		await fire(ws, platform, name + '/board/__doc/close', ['r1']);
		expect(rt.calls.release).toHaveLength(1);
		// updates after close are unauthorized again
		await fire(ws, platform, name + '/board/__doc/update', ['r1', [1]]);
		expect(rt.calls.apply).toHaveLength(0);
	});

	it('releases every held document on socket close', async () => {
		const { name, topic } = declareBoard();
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		await call(ws, platform, name + '/board/__doc/sync', ['r1', []]);
		await call(ws, platform, name + '/board/__doc/sync', ['r2', []]);
		close(ws, { platform });
		expect(rt.calls.release.sort()).toEqual([topic('r1'), topic('r2')].sort());
	});

	it('ignores updates arriving after the socket close', async () => {
		const { name } = declareBoard();
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		await call(ws, platform, name + '/board/__doc/sync', ['r1', []]);
		close(ws, { platform });
		await fire(ws, platform, name + '/board/__doc/update', ['r1', [1]]);
		expect(rt.calls.apply).toHaveLength(0);
	});
});

describe('live.doc mount counting (several stores, one connection, one document)', () => {
	let rt;
	beforeEach(() => {
		vi.useFakeTimers();
		rt = fakeRuntime();
		_setCrdtRuntime(rt.mod);
	});
	afterEach(() => {
		_resetCrdt();
		_setCrdtRuntime(null);
		vi.useRealTimers();
	});

	it('matches pre-claim closes by room arguments and normalized mount without running the topic factory', async () => {
		const ctx = { ws: mockWs({ id: 'editor' }), platform: wirePlatform() };
		let resume;
		const guard = vi.fn(() => new Promise(resolve => { resume = resolve; }));
		const topic = vi.fn((_ctx, room) => 'pending:' + room.id);
		const { board } = declareBoard({ topic, guard });
		for (const allowed of [true, false]) {
			const pending = board.__docSync(ctx, { id: 'one', nested: ['two'] }, [], -1);
			await Promise.resolve();
			await board.__docClose(ctx, { nested: ['two'], id: 'one' }, 0);
			resume(allowed);
			await expect(pending).rejects.toMatchObject({ code: allowed ? 'UNAVAILABLE' : 'UNAUTHENTICATED' });
		}
		expect(guard).toHaveBeenCalledTimes(2);
		expect(topic).not.toHaveBeenCalled();
		expect(rt.calls.acquire).toEqual([]);
	});

	it('does not let a close from another tenant or declaration cancel a pending guard', async () => {
		const ctx = { ws: mockWs({ id: 'editor' }), platform: wirePlatform() };
		let resume;
		const pendingGuard = new Promise(resolve => { resume = resolve; });
		const { board } = declareBoard({ guard: () => pendingGuard });
		const other = live.doc({ topic: (_ctx, room) => 'other:' + room });
		const pending = board.__docSync(ctx, 'one', [], 17);
		await board.__docClose({ ...ctx, tenantId: 'other' }, 'one', 17);
		await other.__docClose(ctx, 'one', 17);
		resume(true);
		await expect(pending).resolves.toMatchObject({ access: { read: true } });
		await board.__docClose(ctx, 'one', 17);
		expect(rt.calls.release).toEqual(rt.calls.acquire);
	});

	it('bounds unresolved admissions per socket and releases them on guard failures', async () => {
		const ctx = { ws: mockWs({ id: 'editor' }), platform: wirePlatform() };
		let reject;
		const gate = new Promise((_resolve, fail) => { reject = fail; });
		const { board } = declareBoard({ guard: caller => caller === ctx ? gate : true });
		const requests = Promise.allSettled(Array.from({ length: 1024 }, (_, i) => board.__docSync(ctx, 'one', [], i)));
		try {
			await board.__docClose(ctx, 'one', 3);
			await expect(board.__docSync(ctx, 'one', [], 1024)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		} finally { reject(new Error('guard failed')); }
		const failures = await requests;
		expect(failures.every(result => result.status === 'rejected'
			&& result.reason?.code === 'UNAUTHENTICATED'
			&& result.reason?.cause?.message === 'guard failed')).toBe(true);
		// A new request context on the same socket can reuse the released slot.
		await expect(board.__docSync({ ...ctx }, 'one', [], 3)).resolves.toMatchObject({ access: { read: true } });
		await board.__docClose(ctx, 'one', 3);
	});

	it('holds one reference across two mounts; the first close keeps the survivor live', async () => {
		const { name, topic } = declareBoard();
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		// Two distinct client stores (distinct mount ids) on one connection
		// resolve to the same document.
		await call(ws, platform, name + '/board/__doc/sync', ['r1', [], 11]);
		await call(ws, platform, name + '/board/__doc/sync', ['r1', [], 22]);
		expect(rt.calls.acquire).toEqual([topic('r1')]); // one reference, not two

		// First store closes: the document stays subscribed and authorized.
		await fire(ws, platform, name + '/board/__doc/close', ['r1', 11]);
		expect(rt.calls.release).toHaveLength(0);
		expect(platform.unsubscribed).toHaveLength(0);
		await fire(ws, platform, name + '/board/__doc/update', ['r1', [9]]);
		expect(rt.calls.apply).toHaveLength(1); // the survivor still writes

		// Last store closes: now the reference releases and the topic unsubscribes.
		await fire(ws, platform, name + '/board/__doc/close', ['r1', 22]);
		expect(rt.calls.release).toEqual([topic('r1')]);
		expect(platform.unsubscribed).toEqual(['__crdt:' + topic('r1')]);
	});

	it('releases the surplus reference when two first-syncs race a slow load', async () => {
		const acquires = [];
		const gate = [];
		_resetCrdt();
		const gated = fakeRuntime({ acquire: (t) => new Promise((r) => { acquires.push(t); gate.push(r); }) });
		_setCrdtRuntime(gated.mod);
		const { name, topic } = declareBoard();
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		// Two syncs dispatched before either's acquire resolves: both observe
		// no slot yet, so both acquire.
		handleRpc(ws, toArrayBuffer({ rpc: name + '/board/__doc/sync', id: 'c' + ++_id, args: ['r1', [], 11] }), platform);
		handleRpc(ws, toArrayBuffer({ rpc: name + '/board/__doc/sync', id: 'c' + ++_id, args: ['r1', [], 22] }), platform);
		await vi.advanceTimersByTimeAsync(1);
		expect(acquires.length).toBe(2); // both acquired against the coalesced load
		gate.forEach((r) => r());
		await vi.advanceTimersByTimeAsync(1);
		// Exactly one net reference survives (the second registration released
		// its surplus); both mounts share the one slot.
		expect(gated.calls.release).toHaveLength(1);
		await fire(ws, platform, name + '/board/__doc/close', ['r1', 11]);
		expect(gated.calls.release).toHaveLength(1); // survivor keeps it
		await fire(ws, platform, name + '/board/__doc/close', ['r1', 22]);
		expect(gated.calls.release).toHaveLength(2); // last mount releases
		expect(gated.calls.release[1]).toBe(topic('r1'));
	});
});

describe('live.doc declaration hygiene', () => {
	let rt;
	beforeEach(() => {
		vi.useFakeTimers();
		rt = fakeRuntime();
		_setCrdtRuntime(rt.mod);
	});
	afterEach(() => {
		_resetCrdt();
		_setCrdtRuntime(null);
		vi.useRealTimers();
	});

	it('refuses duplicate declarations in the document family', () => {
		live.doc({ topic: 'shared-topic-xyz' });
		expect(() => live.map({ topic: 'shared-topic-xyz' })).toThrow(/duplicates a document declaration/);
		expect(() => live.array({ topic: 'shared-topic-xyz' })).toThrow(/duplicates a document declaration/);
	});

	it('refuses two resolver declarations with the same replica key', () => {
		const topic = (ctx, id) => 'article:' + id;
		live.doc({ topic });
		expect(() => live.doc({ topic })).toThrow(/same topic function source/);
	});

	it('restores declaration reservations after a failed reload', () => {
		live.doc({ topic: 'original-article' });
		const previous = _prepareHmr();
		live.doc({ topic: 'temporary-article' });
		_restoreHmr(previous);
		expect(() => live.doc({ topic: 'original-article' })).toThrow(/duplicates a document declaration/);
		expect(() => live.doc({ topic: 'temporary-article' })).not.toThrow();
	});

	it('does not leak a reference for a ws-less (direct) sync', async () => {
		const { board } = declareBoard();
		const platform = wirePlatform();
		// A direct server-side invocation has ctx.ws == null (the shape
		// __directCall builds): the exchange snapshot is served but nothing is
		// held, so the just-acquired reference releases instead of leaking.
		const reply = await board.__docSync({ platform, ws: null }, 'r1', []);
		expect(reply.topic).toBe('board' + moduleSeq + ':r1');
		expect(rt.calls.acquire).toHaveLength(1);
		expect(rt.calls.release).toEqual(rt.calls.acquire); // acquired then released
	});
});

describe('live.doc cluster wiring (platform.crdt)', () => {
	let rt;
	beforeEach(() => {
		vi.useFakeTimers();
		rt = fakeRuntime();
		_setCrdtRuntime(rt.mod);
	});
	afterEach(() => {
		_resetCrdt();
		_setCrdtRuntime(null);
		vi.useRealTimers();
	});

	/** A platform carrying a fake cluster coordinator. */
	function clusterPlatform(crdt) {
		const p = wirePlatform();
		p.crdt = crdt;
		return p;
	}

	it('relays an applied update to peers (declKey, topic, bytes as number[])', async () => {
		const { name, topic } = declareBoard();
		const crdt = fakeCrdtCluster();
		const ws = mockWs({ id: 'u1' });
		const platform = clusterPlatform(crdt);
		await call(ws, platform, name + '/board/__doc/sync', ['r1', []]);
		await fire(ws, platform, name + '/board/__doc/update', ['r1', [5, 6, 7]]);
		expect(crdt.calls.relayed).toHaveLength(1);
		const relayed = crdt.calls.relayed[0];
		expect(relayed.topic).toBe(topic('r1'));
		expect(relayed.bytes).toEqual([5, 6, 7]); // number[], not a Uint8Array
		expect(Array.isArray(relayed.bytes)).toBe(true);
	});

	it('requests a cold-join sync once per cold load and wires the relay loop once', async () => {
		const { name, topic } = declareBoard();
		const crdt = fakeCrdtCluster();
		const ws = mockWs({ id: 'u1' });
		const platform = clusterPlatform(crdt);
		await call(ws, platform, name + '/board/__doc/sync', ['r1', [4]]);
		expect(crdt.calls.syncRequested).toHaveLength(1);
		expect(crdt.calls.syncRequested[0]).toMatchObject({ topic: topic('r1') });
		// A re-sync of the same held mount does NOT re-request (not a cold load).
		await call(ws, platform, name + '/board/__doc/sync', ['r1', [4]]);
		expect(crdt.calls.syncRequested).toHaveLength(1);
	});

	// String topics give a predictable declKey ('topic:' + the string), so a
	// test can deliver an inbound relay frame keyed exactly as the record
	// registered it.
	let stringSeq = 0;
	function declareStringBoard(extra = {}) {
		const t = 'sboard' + ++stringSeq;
		const board = live.doc({ topic: t, ...extra });
		const n = 'sdoc' + stringSeq;
		registerDoc(n, board);
		return { name: n, board, topic: t, declKey: 'topic:' + t };
	}

	it('applies a peer-relayed update to the local replica and fans it out (no exclude)', async () => {
		const { name, topic, declKey } = declareStringBoard();
		const crdt = fakeCrdtCluster();
		const ws = mockWs({ id: 'u1' });
		const platform = clusterPlatform(crdt);
		await call(ws, platform, name + '/board/__doc/sync', []);
		const beforeApply = rt.calls.apply.length;
		const beforePub = platform.wirePublished.length;
		crdt.deliverUpdate(declKey, topic, [8, 9]);
		expect(rt.calls.apply).toHaveLength(beforeApply + 1);
		expect(rt.calls.apply[beforeApply]).toEqual({ topic, bytes: [8, 9] });
		// Fanned out locally with no excludeWs (the originator is on a peer).
		expect(platform.wirePublished).toHaveLength(beforePub + 1);
		expect(platform.wirePublished[beforePub].options).toEqual({ seq: false });
	});

	it('ignores a peer-relayed update for a document this instance does not hold', async () => {
		const { name } = declareStringBoard();
		const crdt = fakeCrdtCluster();
		const ws = mockWs({ id: 'u1' });
		const platform = clusterPlatform(crdt);
		await call(ws, platform, name + '/board/__doc/sync', []);
		const beforeApply = rt.calls.apply.length;
		crdt.deliverUpdate('topic:some-other-doc', 'some-other-doc', [1]);
		expect(rt.calls.apply).toHaveLength(beforeApply); // not held: ignored
	});

	it('answers a peer sync request from the local replica when it holds the topic', async () => {
		const { name, topic, declKey } = declareStringBoard();
		const crdt = fakeCrdtCluster();
		const ws = mockWs({ id: 'u1' });
		const platform = clusterPlatform(crdt);
		await call(ws, platform, name + '/board/__doc/sync', []);
		crdt.deliverSyncRequest(declKey, topic, [3], 'peer-1');
		expect(crdt.calls.syncReplied).toHaveLength(1);
		expect(crdt.calls.syncReplied[0]).toMatchObject({ topic, to: 'peer-1', bytes: [1, 2, 3] });
		// A request for an unheld document is a safe no-op.
		crdt.deliverSyncRequest('topic:not-held', 'not-held', [0], 'peer-2');
		expect(crdt.calls.syncReplied).toHaveLength(1);
	});

	it('keeps using the persistence lease when a coordinator appears with a local byte limit', async () => {
		const persist = { load: async () => null, store: vi.fn() };
		const { name, topic } = declareStringBoard({ maxDocumentBytes: 160, persist });
		const platform = wirePlatform();
		await call(mockWs({ id: 'u1' }), platform, name + '/board/__doc/sync', []);
		platform.crdt = fakeCrdtCluster({ acquirePersist: async () => true });
		await rt.authority._persist().store(topic, new Uint8Array([1]));
		expect(platform.crdt.calls.acquirePersist).toEqual([topic]);
		expect(persist.store).toHaveBeenCalledWith(topic, new Uint8Array([1, 2, 3]));
	});

	it('writes under a boolean lease and rejects a refusal so the replica can retry', async () => {
		const stores = [];
		const persist = { load: async () => null, store: (t, b) => { stores.push({ t, b }); } };

		// Lease granted -> the app store runs.
		const granted = declareStringBoard({ persist });
		const crdtYes = fakeCrdtCluster({ acquirePersist: () => Promise.resolve(true) });
		await call(mockWs({ id: 'u1' }), clusterPlatform(crdtYes), granted.name + '/board/__doc/sync', []);
		await rt.authority._persist().store(granted.topic, new Uint8Array([1]));
		expect(crdtYes.calls.acquirePersist).toEqual([granted.topic]);
		// The lease holder writes the replica's state after the lease (the
		// scripted authority's full-state diff), not the bytes handed in.
		expect(stores).toEqual([{ t: granted.topic, b: new Uint8Array([1, 2, 3]) }]);

		// Lease denied (another instance is the writer) -> the app store is skipped.
		stores.length = 0;
		const denied = declareStringBoard({ persist });
		const crdtNo = fakeCrdtCluster({ acquirePersist: () => Promise.resolve(false) });
		await call(mockWs({ id: 'u2' }), clusterPlatform(crdtNo), denied.name + '/board/__doc/sync', []);
		await expect(rt.authority._persist().store(denied.topic, new Uint8Array([2]))).rejects.toThrow();
		expect(crdtNo.calls.acquirePersist).toEqual([denied.topic]);
		expect(stores).toEqual([]);
	});

	it('preserves a decline from a two-argument store under a renewed lease', async () => {
		const { name, topic } = declareStringBoard({ persist: { store: async (t, b) => false } });
		const crdt = fakeCrdtCluster();
		crdt.persistWithLease = vi.fn(async (key, persist, hooks) => {
			await persist.store(key, hooks.getState(), { fence: 7, signal: new AbortController().signal });
			return { acquired: true, stored: true, aborted: false };
		});
		await call(mockWs({ id: 'u1' }), clusterPlatform(crdt), name + '/board/__doc/sync', []);
		expect(await rt.authority._persist().store(topic, new Uint8Array([1]))).toBe(false);
		expect(crdt.persistWithLease).toHaveBeenCalledOnce();
	});

	it('a Redis error from acquirePersist propagates so the schedule retries', async () => {
		const persist = { load: async () => null, store: () => {} };
		const errored = declareStringBoard({ persist });
		const crdt = fakeCrdtCluster({ acquirePersist: () => Promise.reject(new Error('redis down')) });
		await call(mockWs({ id: 'u1' }), clusterPlatform(crdt), errored.name + '/board/__doc/sync', []);
		await expect(rt.authority._persist().store(errored.topic, new Uint8Array([1]))).rejects.toThrow('redis down');
	});
});

describe('live.doc cluster persistence and sync replies (real replica)', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		_setCrdtRuntime({ documentBudget: true, createCrdtAuthority, normalizeCrdtAccess, createCrdtWireCodec, CRDT_TOPIC_PREFIX });
	});
	afterEach(() => {
		_resetCrdt();
		_setCrdtRuntime(null);
		vi.useRealTimers();
	});

	let seq = 0;
	function declare(extra = {}) {
		const t = 'pboard' + ++seq;
		const board = live.doc({ topic: t, ...extra });
		const n = 'pdoc' + seq;
		registerDoc(n, board);
		return { name: n, topic: t, declKey: 'topic:' + t };
	}

	/** One client edit as Yjs update bytes. */
	function edit(key, value, base) {
		const doc = new Y.Doc();
		if (base) Y.applyUpdate(doc, base);
		const sv = Y.encodeStateVector(doc);
		doc.getMap('m').set(key, value);
		return Y.encodeStateAsUpdate(doc, sv);
	}
	function decode(...updates) {
		const doc = new Y.Doc();
		for (const u of updates) Y.applyUpdate(doc, typeof u === 'string' ? Buffer.from(u, 'base64') : new Uint8Array(u));
		return doc.getMap('m').toJSON();
	}

	describe('resolved document topic ownership', () => {
		function routes(topic, extra = {}) {
			const { name } = declareBoard({
				topic, topicArgs: typeof topic === 'string' ? 0 : 1,
				guard: () => true, ...extra
			});
			return { sync: name + '/board/__doc/sync', update: name + '/board/__doc/update' };
		}

		function overlapping(persist) {
			const notes = routes((ctx, id) => 'notes:' + id, { guard: ctx => ctx.user.id === 'editor', persist });
			const named = routes((ctx, name) => name);
			return { notes, named };
		}

		it('reserves an unopened literal name before a dynamic declaration can load it', async () => {
			const platform = wirePlatform();
			const ws = mockWs({ id: 'editor' });
			const literal = routes('notes:one');
			const named = routes((ctx, name) => name);
			expect(await call(ws, platform, named.sync, ['notes:one', []])).toMatchObject({ ok: false, code: 'FORBIDDEN' });
			expect(ws.isSubscribed(CRDT_TOPIC_PREFIX + 'notes:one')).toBe(false);
			expect(await call(ws, platform, literal.sync, [])).toMatchObject({ ok: true, data: { topic: 'notes:one' } });
		});

		it('keeps a held replica with its declaration when two different resolvers overlap', async () => {
			const { notes, named } = overlapping();
			const platform = wirePlatform();
			const editor = mockWs({ id: 'editor' });
			const reader = mockWs({ id: 'reader' });
			expect(await call(editor, platform, notes.sync, ['one', []])).toMatchObject({ ok: true, data: { topic: 'notes:one' } });
			expect(await call(reader, platform, named.sync, ['notes:one', []])).toMatchObject({ ok: false, code: 'FORBIDDEN' });
			expect(reader.isSubscribed(CRDT_TOPIC_PREFIX + 'notes:one')).toBe(false);
			expect(await call(reader, platform, named.sync, ['notes:two', []])).toMatchObject({ ok: true });
			await fire(editor, platform, notes.update, ['one', Array.from(edit('title', 'First'))]);
			expect(platform.wirePublished.map(p => p.topic)).toEqual([CRDT_TOPIC_PREFIX + 'notes:one']);
			const again = await call(editor, platform, notes.sync, ['one', []]);
			expect(decode(again.data.diff)).toEqual({ title: 'First' });
		});

		it('waits for a retired resolver to finish storing edits before a new resolver loads that name', async () => {
			const platform = wirePlatform();
			const editor = mockWs({ id: 'editor' });
			let stored, finish;
			const pending = new Promise(resolve => { finish = resolve; });
			const persist = {
				load: () => stored ?? null,
				store: async (_, bytes) => { await pending; stored = bytes; }
			};
			const notes = routes((ctx, id) => 'notes:' + id, { persist, persistOnEmpty: true });
			expect(await call(editor, platform, notes.sync, ['one', []])).toMatchObject({ ok: true });
			await fire(editor, platform, notes.update, ['one', Array.from(edit('title', 'First'))]);
			const previous = _prepareHmr();
			try {
				const viewer = mockWs({ id: 'viewer' });
				const current = routes((ctx, key) => 'notes:' + key, { persist });
				const sync = () => call(viewer, platform, current.sync, ['one', []]);
				expect(await sync()).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
				close(editor, { platform });
				await vi.advanceTimersByTimeAsync(1);
				expect(await sync()).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
				finish();
				await vi.advanceTimersByTimeAsync(1);
				const result = await sync();
				expect(result.ok).toBe(true);
				expect(decode(result.data.diff)).toEqual({ title: 'First' });
			} finally { finish(); _restoreHmr(previous); }
		});

		it('reserves a dynamic name while its first replica is still loading', async () => {
			let release;
			const pending = new Promise(resolve => { release = resolve; });
			const load = vi.fn(() => pending);
			const { notes, named } = overlapping({ load, store: () => {} });
			const platform = wirePlatform();
			const editor = mockWs({ id: 'editor' });
			const reader = mockWs({ id: 'reader' });
			try {
				handleRpc(editor, toArrayBuffer({ rpc: notes.sync, id: 'opening', args: ['one', []] }), platform);
				await vi.advanceTimersByTimeAsync(1);
				expect(load).toHaveBeenCalledOnce();
				expect(platform.sent).toHaveLength(0);
				expect(await call(reader, platform, named.sync, ['notes:one', []])).toMatchObject({ ok: false, code: 'FORBIDDEN' });
				expect(reader.isSubscribed(CRDT_TOPIC_PREFIX + 'notes:one')).toBe(false);
			} finally {
				release(null);
				await vi.advanceTimersByTimeAsync(1);
			}
			expect(platform.sent.find(p => p.ws === editor)?.data).toMatchObject({ ok: true, data: { topic: 'notes:one' } });
		});

		it('checks a newly registered literal before applying an edit from an existing mount', async () => {
			const named = routes((ctx, name) => name);
			const platform = wirePlatform();
			const editor = mockWs({ id: 'editor' });
			expect(await call(editor, platform, named.sync, ['notes:one', []])).toMatchObject({ ok: true });
			routes('notes:one');
			expect(await call(editor, platform, named.update, ['notes:one', Array.from(edit('title', 'First'))]))
				.toMatchObject({ ok: false, code: 'FORBIDDEN' });
			expect(platform.wirePublished).toHaveLength(0);
		});

		it('keeps matching logical names independent across tenants for both sync and updates', async () => {
			_setTenantResolver(user => user.org);
			try {
				const { notes, named } = overlapping();
				const platform = wirePlatform();
				const a = mockWs({ id: 'editor', org: 'acme' });
				const b = mockWs({ id: 'writer', org: 'beta' });
				expect(await call(a, platform, notes.sync, ['one', []])).toMatchObject({ ok: true, data: { topic: '@t/acme/notes:one' } });
				expect(await call(b, platform, named.sync, ['notes:one', []])).toMatchObject({ ok: true, data: { topic: '@t/beta/notes:one' } });
				await fire(a, platform, notes.update, ['one', Array.from(edit('title', 'First'))]);
				await fire(b, platform, named.update, ['notes:one', Array.from(edit('title', 'Second'))]);
				expect(platform.wirePublished.map(p => p.topic)).toEqual([
					CRDT_TOPIC_PREFIX + '@t/acme/notes:one', CRDT_TOPIC_PREFIX + '@t/beta/notes:one'
				]);
				expect(decode((await call(a, platform, notes.sync, ['one', []])).data.diff)).toEqual({ title: 'First' });
				expect(decode((await call(b, platform, named.sync, ['notes:one', []])).data.diff)).toEqual({ title: 'Second' });
			} finally {
				_resetTenantResolver();
			}
		});
	});

	/** A lease whose first grant the test releases by hand. */
	function heldLease() {
		let grant;
		const first = new Promise((resolve) => { grant = resolve; });
		let calls = 0;
		const crdt = fakeCrdtCluster({ acquirePersist: () => (++calls === 1 ? first : Promise.resolve(true)) });
		return { crdt, grant: () => grant(true) };
	}

	it('persists the replica state after the lease, including what merged while waiting for it', async () => {
		const stores = [];
		const { name, topic, declKey } = declare({
			snapshotEvery: 1,
			persist: { load: async () => null, store: (t, b) => { stores.push(Array.from(b)); } }
		});
		const { crdt, grant } = heldLease();
		const platform = wirePlatform();
		platform.crdt = crdt;
		const ws = mockWs({ id: 'u1' });
		await call(ws, platform, name + '/board/__doc/sync', []);
		await fire(ws, platform, name + '/board/__doc/update', [Array.from(edit('a', 1))]);
		expect(crdt.calls.acquirePersist).toEqual([topic]);
		// A peer's edit lands while the first write waits for the lease.
		crdt.deliverUpdate(declKey, topic, Array.from(edit('b', 2)));
		grant();
		await vi.advanceTimersByTimeAsync(1);
		expect(stores.length).toBeGreaterThanOrEqual(1);
		expect(decode(stores[0])).toEqual({ a: 1, b: 2 });
	});

	it('prints a failed store without onError under its stable error ID', async () => {
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const { name, topic } = declare({
				snapshotEvery: 1,
				persist: { load: async () => null, store: () => { throw new Error('disk full'); } }
			});
			const { crdt, grant } = heldLease();
			const platform = wirePlatform();
			platform.crdt = crdt;
			const ws = mockWs({ id: 'u1' });
			await call(ws, platform, name + '/board/__doc/sync', []);
			await fire(ws, platform, name + '/board/__doc/update', [Array.from(edit('a', 1))]);
			grant();
			await vi.advanceTimersByTimeAsync(1);
			const definition = realtimeErrorDefinition(REALTIME_ERROR_IDS.DOC_PERSIST);
			const line = errSpy.mock.calls.find(([message]) => String(message).includes('event=' + definition.event));
			expect(line, 'persist failure line').toBeDefined();
			expect(line).toHaveLength(1);
			expect(line[0]).toContain(definition.messagePrefix);
			expect(line[0]).toContain('"op":"store"');
			expect(line[0]).not.toContain(topic);
			expect(line[0]).not.toContain('disk full');
			expect(line[0]).toContain('[' + definition.id + '] See: https://github.com/lanteanio/svelte-realtime/blob/main/' + definition.help);
		} finally {
			errSpy.mockRestore();
		}
	});

	it('does not persist a document erased while its write waited for the lease', async () => {
		const stores = [];
		const { name, topic } = declare({
			snapshotEvery: 1,
			persist: { load: async () => null, store: (t, b) => { stores.push(Array.from(b)); } }
		});
		const { crdt, grant } = heldLease();
		const platform = wirePlatform();
		platform.crdt = crdt;
		const ws = mockWs({ id: 'u1' });
		await call(ws, platform, name + '/board/__doc/sync', []);
		await fire(ws, platform, name + '/board/__doc/update', [Array.from(edit('secret', 1))]);
		expect(crdt.calls.acquirePersist).toEqual([topic]);
		expect(await _purgeCrdtDocs([topic])).toBe(1);
		grant();
		await vi.advanceTimersByTimeAsync(1);
		expect(stores).toEqual([]);
	});

	/**
	 * A document whose stored snapshot the test can replace, as the previous
	 * lease holder would, and a detailed lease that reports the scripted
	 * results in order (the last one repeats).
	 */
	async function handover(leases, { storeImpl, onError } = {}) {
		const state = { stored: null, loads: 0, stores: [], signals: [], loadGate: null, loadError: null };
		const { name, topic, declKey } = declare({
			snapshotEvery: 1,
			...(onError ? { onError } : {}),
			persist: {
				load: async (t, info) => {
					state.loads++;
					state.signals.push(info && info.signal);
					if (state.loadGate) await state.loadGate;
					if (state.loadError) throw state.loadError;
					return state.stored;
				},
				store: (t, b) => {
					if (storeImpl) storeImpl(state);
					state.stored = new Uint8Array(b);
					state.stores.push(Array.from(b));
				}
			}
		});
		let n = 0;
		const crdt = fakeCrdtCluster({ acquirePersistDetailed: async () => leases[Math.min(n++, leases.length - 1)] });
		const platform = wirePlatform();
		platform.crdt = crdt;
		const ws = mockWs({ id: 'u1' });
		await call(ws, platform, name + '/board/__doc/sync', []);
		return { state, crdt, platform, ws, name, topic, declKey };
	}

	it('a fresh lease merges the stored snapshot, so an edit only the previous writer held survives the handover', async () => {
		const { state, crdt, platform, ws, name, topic } = await handover([{ acquired: true, fresh: true }, { acquired: true, fresh: false }]);
		expect(state.loads).toBe(1);
		// The previous writer stored an edit whose relay never reached this replica.
		const lost = edit('x', 1);
		state.stored = lost;
		const published = platform.wirePublished.length;
		await fire(ws, platform, name + '/board/__doc/update', [Array.from(edit('y', 2))]);
		await vi.advanceTimersByTimeAsync(1);
		expect(state.loads).toBe(2);
		expect(decode(state.stored)).toEqual({ x: 1, y: 2 });
		// Local subscribers and peers receive what the merge added.
		const merged = platform.wirePublished.slice(published).map((p) => decode(p.data.bytes));
		expect(merged).toContainEqual({ x: 1 });
		expect(crdt.calls.relayed.map((r) => decode(r.bytes))).toContainEqual({ x: 1 });
		expect(crdt.calls.acquirePersistDetailed).toContain(topic);
		expect(crdt.calls.acquirePersist).toEqual([]);
		// The merge load gets the write's abort signal.
		expect(state.signals[1]).toBeInstanceOf(AbortSignal);
		expect(state.signals[1].aborted).toBe(false);
		// A renewal of the same lease does not reload the snapshot.
		await fire(ws, platform, name + '/board/__doc/update', [Array.from(edit('z', 3, state.stored))]);
		await vi.advanceTimersByTimeAsync(1);
		expect(state.loads).toBe(2);
		expect(decode(state.stored)).toEqual({ x: 1, y: 2, z: 3 });
	});

	it('a renewed lease writes the replica state without reloading the snapshot', async () => {
		const { state, platform, ws, name } = await handover([{ acquired: true, fresh: false }]);
		state.stored = edit('x', 1);
		await fire(ws, platform, name + '/board/__doc/update', [Array.from(edit('y', 2))]);
		await vi.advanceTimersByTimeAsync(1);
		expect(state.loads).toBe(1);
		expect(decode(state.stored)).toEqual({ y: 2 });
	});

	it('keeps a fresh lease pending when the flush timed out before acquisition', async () => {
		const first = Promise.withResolvers();
		const { state, platform, ws, name, topic, declKey } = await handover([first.promise, { acquired: true, fresh: false }]);
		await fire(ws, platform, name + '/board/__doc/update', [Array.from(edit('local', 1))]);
		const flush = _crdtDecls.get(declKey).authority.persistNow(topic, { timeout: 10 });
		await vi.advanceTimersByTimeAsync(10);
		expect((await flush).timedOut).toEqual([topic]);
		state.stored = edit('remote', 2);
		first.resolve({ acquired: true, fresh: true });
		await vi.advanceTimersByTimeAsync(1);
		expect(state.stores).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(decode(state.stores[0])).toEqual({ local: 1, remote: 2 });
	});

	it('keeps the merge pending after a failed write, though the lease reports fresh only once', async () => {
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const lost = edit('x', 1);
			let fail = true;
			const { state, platform, ws, name } = await handover(
				[{ acquired: true, fresh: true }, { acquired: true, fresh: false }],
				{
					storeImpl: (s) => {
						if (!fail) return;
						fail = false;
						// The previous writer stores once more before this write fails.
						s.stored = edit('w', 4, lost);
						throw new Error('disk full');
					}
				}
			);
			state.stored = lost;
			await fire(ws, platform, name + '/board/__doc/update', [Array.from(edit('y', 2))]);
			await vi.advanceTimersByTimeAsync(10_000);
			expect(state.loads).toBe(3);
			expect(decode(state.stored)).toEqual({ w: 4, x: 1, y: 2 });
		} finally {
			errSpy.mockRestore();
		}
	});

	it('a failed merge load blocks the write, names the read, and merges once the read recovers', async () => {
		const errors = [];
		const { state, platform, ws, name } = await handover(
			[{ acquired: true, fresh: true }, { acquired: true, fresh: false }],
			{ onError: (err, info) => errors.push({ err, info }) }
		);
		state.stored = edit('x', 1);
		const cause = new Error('replica read timeout');
		state.loadError = cause;
		await fire(ws, platform, name + '/board/__doc/update', [Array.from(edit('y', 2))]);
		await vi.advanceTimersByTimeAsync(1);
		expect(state.stores).toEqual([]);
		expect(errors.length).toBeGreaterThanOrEqual(1);
		expect(errors[0].err.message).toContain('Could not load the stored snapshot');
		expect(errors[0].err.cause).toBe(cause);
		state.loadError = null;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(decode(state.stored)).toEqual({ x: 1, y: 2 });
	});

	it('an erasure during the merge load aborts the load and writes nothing', async () => {
		const { state, platform, ws, name, topic } = await handover([{ acquired: true, fresh: true }]);
		state.stored = edit('x', 1);
		let release;
		state.loadGate = new Promise((resolve) => { release = resolve; });
		await fire(ws, platform, name + '/board/__doc/update', [Array.from(edit('secret', 2))]);
		await vi.advanceTimersByTimeAsync(1);
		expect(state.loads).toBe(2);
		expect(await _purgeCrdtDocs([topic])).toBe(1);
		expect(state.signals[1].aborted).toBe(true);
		release();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(state.stores).toEqual([]);
		expect(platform.wirePublished.map((p) => p.data && p.data.bytes).filter(Boolean).map((b) => decode(b))).not.toContainEqual({ x: 1 });
	});

	it('an erasure drops a pending merge, so the document joined again does not reload for it', async () => {
		const { state, platform, name, topic } = await handover([{ acquired: true, fresh: true }, { acquired: true, fresh: false }]);
		const ws = mockWs({ id: 'u1' });
		state.loadError = new Error('read down');
		await call(ws, platform, name + '/board/__doc/sync', []);
		await fire(ws, platform, name + '/board/__doc/update', [Array.from(edit('y', 2))]);
		await vi.advanceTimersByTimeAsync(1);
		expect(await _purgeCrdtDocs([topic])).toBe(1);
		state.loadError = null;
		state.stored = null;
		const loadsBefore = state.loads;
		const again = mockWs({ id: 'u2' });
		await call(again, platform, name + '/board/__doc/sync', []);
		expect(state.loads).toBe(loadsBefore + 1);
		await fire(again, platform, name + '/board/__doc/update', [Array.from(edit('z', 3))]);
		await vi.advanceTimersByTimeAsync(1);
		expect(state.loads).toBe(loadsBefore + 1);
		expect(decode(state.stored)).toEqual({ z: 3 });
	});

	it('does not merge or write when the detailed lease is denied', async () => {
		const { state, platform, ws, name } = await handover([{ acquired: false, fresh: false }]);
		state.stored = edit('x', 1);
		await fire(ws, platform, name + '/board/__doc/update', [Array.from(edit('y', 2))]);
		await vi.advanceTimersByTimeAsync(1);
		expect(state.loads).toBe(1);
		expect(state.stores).toEqual([]);
	});

	async function saveOnClose(crdt, persist, onError) {
		const { name, topic, declKey } = declare({ persist, onError });
		const platform = wirePlatform();
		platform.crdt = crdt;
		const ws = mockWs({ id: 'editor' });
		await call(ws, platform, name + '/board/__doc/sync', []);
		await fire(ws, platform, name + '/board/__doc/update', [Array.from(edit('local', 1))]);
		await fire(ws, platform, name + '/board/__doc/close', []);
		return { name, topic, declKey, platform };
	}

	// Like the Redis coordinator, report whether the callback completed,
	// regardless of its return value. The lease can expire in either hook.
	function renewedLease(controller = new AbortController()) {
		return vi.fn(async (topic, persist, hooks) => {
			const { signal } = controller;
			const loaded = await persist.load?.(topic, { signal });
			if (!signal.aborted && loaded != null) await hooks.merge(loaded);
			const bytes = !signal.aborted ? await hooks.getState() : null;
			if (bytes != null) await persist.store(topic, bytes, { fence: 7000000000000001, signal });
			return { acquired: true, stored: bytes != null, aborted: signal.aborted };
		});
	}

	it('merges under the renewed lease, relays recovered edits and shares the read signal with the fenced write', async () => {
		const crdt = fakeCrdtCluster({ acquirePersistDetailed: vi.fn() });
		crdt.persistWithLease = renewedLease();
		const load = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(edit('other', 2));
		const store = vi.fn();
		const { topic } = await saveOnClose(crdt, { load, store });
		expect(crdt.calls.acquirePersistDetailed).toBeUndefined();
		expect(crdt.calls.acquirePersist).toEqual([]);
		// The merge can dirty the replica again. Check the first write.
		const { signal } = load.mock.calls[1][1];
		expect(signal).toBeInstanceOf(AbortSignal);
		expect(store.mock.calls[0][0]).toBe(topic);
		expect(decode(store.mock.calls[0][1])).toEqual({ local: 1, other: 2 });
		expect(store.mock.calls[0][2].signal).toBe(signal);
		expect(store.mock.calls[0][2].fence).toBe(7000000000000001);
		expect(crdt.calls.relayed.map(r => decode(r.bytes))).toContainEqual({ other: 2 });
	});

	it('merges the stored snapshot under a renewed lease only when another worker wrote it', async () => {
		const crdt = fakeCrdtCluster();
		crdt.persistWithLease = renewedLease();
		let stored = null;
		const persist = { load: vi.fn(() => stored), store: (_topic, bytes) => { stored = Array.from(bytes); } };
		const { name, topic, declKey } = declare({ persist });
		const platform = wirePlatform();
		platform.crdt = crdt;
		const ws = mockWs({ id: 'editor' });
		await call(ws, platform, name + '/board/__doc/sync', []);
		const { authority } = _crdtDecls.get(declKey);
		const merge = vi.spyOn(authority, 'admitUpdate');
		const save = async (key) => {
			await fire(ws, platform, name + '/board/__doc/update', [Array.from(edit(key, 1))]);
			merge.mockClear();
			expect((await authority.persistNow(topic)).failed).toEqual([]);
			return merge.mock.calls.length;
		};
		expect(await save('one')).toBe(0);
		expect(await save('two')).toBe(0);
		expect(persist.load).toHaveBeenCalledTimes(3);
		stored = Array.from(edit('other', 2));
		expect(await save('three')).toBe(1);
		expect(decode(stored)).toEqual({ one: 1, two: 1, three: 1, other: 2 });
	});

	it.each(['acquirePersist', 'acquirePersistDetailed', 'persistWithLease'])('retries %s contention quietly after the last visitor leaves', async (method) => {
		const crdt = fakeCrdtCluster();
		const boolean = method === 'acquirePersist';
		crdt[method] = method === 'persistWithLease' ? renewedLease() : vi.fn().mockResolvedValue(boolean ? true : { acquired: true, fresh: true });
		crdt[method].mockResolvedValueOnce(boolean ? false : { acquired: false });
		const onError = vi.fn();
		const store = vi.fn();
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const { declKey, topic } = await saveOnClose(crdt, { store }, onError);
			expect(crdt[method]).toHaveBeenCalledOnce();
			expect(store).not.toHaveBeenCalled();
			expect(crdt.hasTopic(declKey, topic)).toBe(true);
			expect(onError).not.toHaveBeenCalled();
			expect(log).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(10_000);
			expect(store).toHaveBeenCalledOnce();
			expect(decode(store.mock.calls[0][1])).toEqual({ local: 1 });
			expect(crdt.hasTopic(declKey, topic)).toBe(false);
		} finally {
			log.mockRestore();
		}
	});

	it.each(['load', 'store'])('keeps unsaved edits after losing a lease during %s', async (phase) => {
		const crdt = fakeCrdtCluster();
		const lease = new AbortController();
		crdt.persistWithLease = renewedLease(lease);
		const gate = Promise.withResolvers();
		const load = vi.fn().mockResolvedValueOnce(null).mockImplementation(() => phase === 'load' ? gate.promise : null);
		const store = vi.fn(() => gate.promise);
		const onError = vi.fn();
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const { declKey, topic } = await saveOnClose(crdt, { load, store }, onError);
			const signal = phase === 'load' ? load.mock.calls[1][1].signal : store.mock.calls[0][2].signal;
			expect(signal.aborted).toBe(false);
			lease.abort();
			expect(signal.aborted).toBe(true);
			gate.resolve();
			await vi.advanceTimersByTimeAsync(1);
			expect(store).toHaveBeenCalledTimes(phase === 'load' ? 0 : 1);
			expect(crdt.hasTopic(declKey, topic)).toBe(true);
			expect(onError).toHaveBeenCalledOnce();
			expect(log.mock.calls[0][0]).toContain('doc.persist.failed');
			crdt.persistWithLease = renewedLease();
			await vi.advanceTimersByTimeAsync(10_000);
			expect(store).toHaveBeenCalledTimes(phase === 'load' ? 1 : 2);
			expect(decode(store.mock.calls.at(-1)[1])).toEqual({ local: 1 });
			expect(crdt.hasTopic(declKey, topic)).toBe(false);
		} finally {
			log.mockRestore();
		}
	});

	it.each(['load', 'store'])('gives the lease back and tries again when %s never answers', async (phase) => {
		const crdt = fakeCrdtCluster();
		crdt.persistWithLease = renewedLease();
		const silent = new Promise(() => {});
		const load = vi.fn().mockResolvedValue(null).mockResolvedValueOnce(null);
		const store = vi.fn();
		(phase === 'load' ? load : store).mockReturnValueOnce(silent);
		const onError = vi.fn();
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const { declKey, topic } = await saveOnClose(crdt, { load, store }, onError);
			const { signal } = load.mock.calls[1][1];
			await vi.advanceTimersByTimeAsync(59_000);
			expect(signal.aborted).toBe(false);
			expect(crdt.persistWithLease).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(1_000);
			expect(signal.aborted).toBe(true);
			expect(onError).toHaveBeenCalledOnce();
			expect(onError.mock.calls[0][0].message).toContain('within 60 seconds');
			await expect(crdt.persistWithLease.mock.results[0].value).rejects.toThrow();
			expect(crdt.hasTopic(declKey, topic)).toBe(true);
			await vi.advanceTimersByTimeAsync(10_000);
			expect(store).toHaveBeenCalledTimes(phase === 'load' ? 1 : 2);
			expect(decode(store.mock.calls.at(-1)[1])).toEqual({ local: 1 });
			expect(crdt.hasTopic(declKey, topic)).toBe(false);
			const timers = vi.getTimerCount();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(vi.getTimerCount()).toBe(timers);
		} finally {
			log.mockRestore();
		}
	});

	it.each(['load', 'store'])('erasure aborts a pending fenced %s and prevents a late merge or write', async (phase) => {
		const crdt = fakeCrdtCluster();
		crdt.persistWithLease = renewedLease();
		const gate = Promise.withResolvers();
		const load = vi.fn().mockResolvedValueOnce(null).mockImplementationOnce(() => phase === 'load' ? gate.promise : null);
		const store = vi.fn(() => gate.promise);
		const { name, topic, platform } = await saveOnClose(crdt, { load, store });
		const signal = phase === 'load' ? load.mock.calls[1][1].signal : store.mock.calls[0][2].signal;
		let erased = false;
		const erasure = _purgeCrdtDocs([topic]).then((count) => { erased = true; return count; });
		expect(signal.aborted).toBe(true);
		const ws = mockWs({ id: 'reader' });
		await call(ws, platform, name + '/board/__doc/sync', []);
		// A write that was sent can still land, a read cannot.
		expect(erased).toBe(phase === 'load');
		gate.resolve(edit('secret', 2));
		expect(await erasure).toBe(1);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(store).toHaveBeenCalledTimes(phase === 'load' ? 0 : 1);
		const again = await call(mockWs({ id: 'later' }), platform, name + '/board/__doc/sync', []);
		expect(decode(again.data.diff)).toEqual({});
	});

	it('fans out only what a peer sync reply adds and nothing for a reply it already holds', async () => {
		const { name, topic, declKey } = declare();
		const crdt = fakeCrdtCluster();
		const platform = wirePlatform();
		platform.crdt = crdt;
		const ws = mockWs({ id: 'u1' });
		await call(ws, platform, name + '/board/__doc/sync', []);
		const a = edit('a', 1);
		await fire(ws, platform, name + '/board/__doc/update', [Array.from(a)]);
		const published = platform.wirePublished.length;

		// The peer answers with state this replica already has.
		crdt.deliverSyncReply(declKey, topic, Array.from(a));
		expect(platform.wirePublished).toHaveLength(published);

		// A reply carrying old and new state fans out only the new part.
		const b = edit('b', 2, a);
		const both = new Y.Doc();
		Y.applyUpdate(both, a);
		Y.applyUpdate(both, b);
		crdt.deliverSyncReply(declKey, topic, Array.from(Y.encodeStateAsUpdate(both)));
		expect(platform.wirePublished).toHaveLength(published + 1);
		const sent = platform.wirePublished.at(-1);
		expect(sent.options).toEqual({ seq: false });
		expect(decode(sent.data.bytes)).toEqual({ b: 2 });
		expect(decode(a, sent.data.bytes)).toEqual({ a: 1, b: 2 });

		// A reply that only deletes still reaches local subscribers.
		const editor = new Y.Doc();
		Y.applyUpdate(editor, Y.encodeStateAsUpdate(both));
		const sv = Y.encodeStateVector(editor);
		editor.getMap('m').delete('a');
		crdt.deliverSyncReply(declKey, topic, Array.from(Y.encodeStateAsUpdate(editor, sv)));
		expect(platform.wirePublished).toHaveLength(published + 2);
		expect(decode(Y.encodeStateAsUpdate(both), platform.wirePublished.at(-1).data.bytes)).toEqual({ b: 2 });
	});
});

describe('live.doc HMR survival', () => {
	let rt;
	beforeEach(() => {
		vi.useFakeTimers();
		rt = fakeRuntime();
		_setCrdtRuntime(rt.mod);
	});
	afterEach(() => {
		_resetCrdt();
		_setCrdtRuntime(null);
		vi.useRealTimers();
	});

	it('keeps the live replicas across a hot reload and re-attaches by key', async () => {
		const topicString = 'hmr-board' + ++moduleSeq;
		const name = 'docHmr' + moduleSeq;
		const board = live.doc({ topic: topicString });
		registerDoc(name, board);
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		await call(ws, platform, name + '/board/__doc/sync', [[]]);
		expect(rt.calls.acquire).toEqual([topicString]);

		// Hot reload: registries clear, the document records survive.
		_prepareHmr();
		expect(rt.calls.destroyed).toBe(0);

		// The re-imported module re-declares the same topic: the new export
		// re-attaches to the surviving record - same authority instance, no
		// second authority construction, and the held reference still drains.
		const board2 = live.doc({ topic: topicString });
		registerDoc(name, board2);
		await fire(ws, platform, name + '/board/__doc/update', [[5]]);
		expect(rt.calls.apply).toHaveLength(1); // the ORIGINAL authority applied it
		close(ws, { platform });
		expect(rt.calls.release).toEqual([topicString]);
	});
});

describe('crdt load-error classification', () => {
	it('a missing module surfaces as a plugin installation fault', () => {
		for (const code of ['ERR_MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED']) {
			const e = _crdtLoadError(Object.assign(new Error('not found'), { code }));
			expect(e).toBeInstanceOf(LiveError);
			expect(e.code).toBe('INTERNAL_ERROR');
			expect(e.message).toContain('could not load the CRDT replica plugin');
		}
	});

	it('keeps an unexpected failure as a server-only cause', () => {
		const cause = new Error('syntax error in plugin');
		const e = _crdtLoadError(cause);
		expect(e).not.toBeInstanceOf(LiveError);
		expect(e.cause).toBe(cause);
		expect(e.message).not.toContain('syntax error in plugin');
		expect(e.message).not.toContain('could not load the CRDT replica plugin');
	});
});

// ---------------------------------------------------------------------------
// Codegen: the vite plugin detects live.doc/map/array exports and emits the
// client namespace, the SSR stub, the registry lines, and the typegen entry.
// ---------------------------------------------------------------------------

const testRoot = resolve(import.meta.dirname, '__doc_fixtures__');
const liveDir = resolve(testRoot, 'src/live');

function setup(files = {}) {
	mkdirSync(liveDir, { recursive: true });
	for (const [name, content] of Object.entries(files)) {
		writeFileSync(resolve(liveDir, name), content);
	}
}

function teardown() {
	if (existsSync(testRoot)) rmSync(testRoot, { recursive: true, force: true });
}

function createPlugin(opts = {}) {
	const plugin = svelteRealtime({ dir: 'src/live', ...opts });
	plugin.configResolved({ root: testRoot, build: {} });
	return plugin;
}

const DOC_SOURCE = `
import { live } from 'svelte-realtime/server';
export const board = live.doc({
  topic: (ctx, boardId) => 'board:' + boardId,
  topicArgs: 1
});
export const cards = live.map({ topic: 'cards' });
export const todos = live.array({ topic: 'todos' });
`;

describe('live.doc vite integration', () => {
	afterEach(teardown);

	it('generates the doc namespaces with send paths and kind-named factories', () => {
		setup({ 'board.js': DOC_SOURCE });
		const plugin = createPlugin();
		const code = plugin.load('\0live:board', {});
		expect(code).toContain("import { _acquireDoc } from 'svelte-realtime/doc';");
		expect(code).toContain("import { createCrdtChannel } from 'svelte-adapter-uws/plugins/crdt/channel';");
		expect(code).toContain('_sync: __rpc("board/board/__doc/sync")');
		expect(code).toContain('_update: __rpc("board/board/__doc/update")');
		expect(code).toContain('_close: __rpc("board/board/__doc/close")');
		expect(code).toContain('doc(...args)');
		expect(code).toContain('map(...args)');
		expect(code).toContain('array(...args)');
		// updates ride the reliable no-reply send, never the volatile drop tier
		expect(code).toContain('roomArgs, bytes, mountId, board._update.send)');
		expect(code).toContain('bindMount(reply?.topic, id, reply)');
		expect(code).not.toContain('_update.fireAndForget');
	});

	it('registers the three send paths in the build registry', () => {
		setup({ 'board.js': DOC_SOURCE });
		const plugin = createPlugin();
		const registry = plugin.load('\0live:__registry', { ssr: true });
		for (const exp of ['board', 'cards', 'todos']) {
			expect(registry).toContain('board/' + exp + '/__doc/sync');
			expect(registry).toContain('board/' + exp + '/__doc/update');
			expect(registry).toContain('board/' + exp + '/__doc/close');
		}
		expect(registry).toContain('__docSync');
		expect(registry).toContain('__docUpdate');
		expect(registry).toContain('__docClose');
	});

	it('emits an inert SSR namespace per kind', () => {
		setup({ 'board.js': DOC_SOURCE });
		const plugin = createPlugin();
		const code = plugin.load('\0live:board', { ssr: true });
		expect(code).toContain('doc: () => __ssrDocHandle()');
		expect(code).toContain('map: () => __ssrDocMap()');
		expect(code).toContain('array: () => __ssrDocArray()');
		expect(code).not.toContain('createCrdtChannel');
	});
});
