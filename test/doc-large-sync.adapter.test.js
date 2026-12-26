// Large shared document sync over the real adapter WebSocket, real client
// connection (with its 1 MiB incoming frame drop limit), real CRDT channel,
// and compiled document runes. Verifies base64 sync replies, multi-part
// snapshots above 512 KiB up to the 1 MiB default document limit, reconnect
// recovery, replica replacement after a refused edit, mid-transfer faults,
// security boundaries, and immediate DOCUMENT_TOO_LARGE without retry loops.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileModule } from 'svelte/compiler';
import * as Y from 'yjs';
import { installLossyWebSocket } from './helpers/lossy-websocket.js';

const lossy = installLossyWebSocket();
const { createTestServer } = await import('svelte-adapter-uws/testing');
const { connect } = await import('svelte-adapter-uws/client');
const { createCrdtChannel } = await import('svelte-adapter-uws/plugins/crdt/channel');
const { live, LiveError, realtime, __register, _prepareHmr, _resetCrdt } = await import('../src/server.js');
const { __rpc, status } = await import('../src/client.js');

const SHIPPED_RUNE_PATH = resolve(import.meta.dirname, '../src/client-doc.svelte.js');
const CLIENT_REACTIVITY = resolve(import.meta.dirname, '../node_modules/svelte/src/reactivity/index-client.js');
const runeProbeRoot = resolve(import.meta.dirname, '__doc_large_sync_rune__');

async function loadDocRunes() {
	mkdirSync(runeProbeRoot, { recursive: true });
	const probeDir = mkdtempSync(resolve(runeProbeRoot, 'probe-'));
	mkdirSync(resolve(probeDir, 'client'));
	writeFileSync(resolve(probeDir, 'client', 'health.js'), 'export function _setCrdtDegraded() {}\n');
	const { js } = compileModule(readFileSync(SHIPPED_RUNE_PATH, 'utf8'), { filename: 'client-doc.svelte.js', generate: 'client' });
	const out = resolve(probeDir, 'client-doc.js');
	writeFileSync(out, js.code
		.replace("'svelte/reactivity'", JSON.stringify(pathToFileURL(CLIENT_REACTIVITY).href))
		.replace("'./client-runtime.js'", JSON.stringify(pathToFileURL(resolve(import.meta.dirname, '../src/client-runtime.js')).href))
		.replace("'./shared/doc-refusal.js'", JSON.stringify(pathToFileURL(resolve(import.meta.dirname, '../src/shared/doc-refusal.js')).href)));
	return import(pathToFileURL(out).href);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, timeoutMs = 20000) {
	const end = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() >= end) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

/**
 * Build a deterministic Y.Doc map snapshot of at least `minBytes` and at most
 * `maxBytes` encoded bytes using realistic chunked entries.
 */
function buildMapSnapshot(targetBytes) {
	const doc = new Y.Doc();
	const root = doc.getMap('root');
	const chunkSize = 4096;
	let i = 0;
	while (true) {
		const current = Y.encodeStateAsUpdate(doc);
		const remaining = targetBytes - current.byteLength;
		if (remaining <= 64) {
			if (remaining > 16) {
				root.set('tail', 't'.repeat(remaining - 12));
			}
			break;
		}
		const len = Math.min(chunkSize, remaining - 24);
		if (len <= 0) break;
		const ch = String.fromCharCode(97 + (i % 26));
		root.set('k' + String(i).padStart(4, '0'), ch.repeat(len));
		i++;
	}
	const snapshot = Y.encodeStateAsUpdate(doc);
	const expectedSize = root.size;
	const firstKey = 'k0000';
	const firstVal = root.get(firstKey);
	const lastKey = 'k' + String(i - 1).padStart(4, '0');
	const lastVal = root.get(lastKey);
	doc.destroy();
	return { snapshot, expectedSize, firstKey, firstVal, lastKey, lastVal };
}

let server, conn, runes;
let docSeq = 0;
const views = [];
const rawSockets = [];

beforeAll(async () => {
	_resetCrdt();
	runes = await loadDocRunes();
	server = await createTestServer({ handler: realtime() });
	conn = connect({ url: server.wsUrl });
});

afterEach(() => {
	lossy.link.inbound = null;
	for (const v of views.splice(0)) v.destroy();
	for (const s of rawSockets.splice(0)) s.close();
});

afterAll(async () => {
	conn?.close();
	await server?.close();
	_resetCrdt();
	_prepareHmr();
	lossy.restore();
	if (existsSync(runeProbeRoot)) rmSync(runeProbeRoot, { recursive: true, force: true });
});

function declare(options = {}) {
	const n = ++docSeq;
	const board = live.map({ topic: 'large-sync-' + n, guard: () => true, ...options });
	const name = 'largedoc' + n;
	__register(name + '/board/__doc/sync', board.__docSync, name);
	__register(name + '/board/__doc/update', board.__docUpdate, name);
	__register(name + '/board/__doc/close', board.__docClose, name);
	return name + '/board';
}

function mountView(base, { reconcileIntervalMs = 0, negotiatedUpdates = true, beforePart } = {}) {
	const sync = __rpc(base + '/__doc/sync');
	const updatePath = base + '/__doc/update';
	const update = __rpc(updatePath);
	const close = __rpc(base + '/__doc/close');
	const syncCalls = [];
	const view = runes._acquireDoc(base, 'map', (bindMount, sendUpdate, canSendBinaryUpdate, syncDoc) => {
		let mountId;
		return createCrdtChannel({
			reconcileIntervalMs,
			transport: {
				...(negotiatedUpdates && { ingress: { path: updatePath, room: [] }, canSendBinaryUpdate }),
				sendUpdate: (bytes) => sendUpdate(updatePath, [], bytes, mountId, (...args) => update.send(...args)),
				sync: async (sv, id) => {
					mountId = id;
					const reply = await syncDoc(sv, id, async (...args) => {
						syncCalls.push(args);
						if (args[2]) await beforePart?.();
						return sync(...args);
					});
					bindMount(reply?.topic, id, reply);
					return reply;
				},
				close: (id) => close.send(id)
			}
		});
	}, status);
	views.push(view);
	return { view, syncCalls };
}

async function openRawSocket() {
	const ws = new lossy.Native(server.wsUrl);
	ws.binaryType = 'arraybuffer';
	const replies = new Map();
	ws.addEventListener('message', (e) => {
		if (typeof e.data !== 'string') return;
		const msg = JSON.parse(e.data);
		if (msg.topic === '__rpc') replies.set(msg.event, msg.data);
	});
	await new Promise((done, fail) => {
		ws.addEventListener('open', done, { once: true });
		ws.addEventListener('error', fail, { once: true });
	});
	rawSockets.push(ws);
	let seq = 0;
	return {
		ws,
		async rpc(path, args) {
			const id = 'raw-' + ++seq;
			ws.send(JSON.stringify({ rpc: path, id, args }));
			await until(() => replies.has(id), 'rpc reply ' + id);
			return replies.get(id);
		}
	};
}

// CI measures coverage in one of its runs, which makes a large document six times as slow.
describe('large shared document sync', { timeout: 60000 }, () => {
	it('opens a 900 KiB document in parts with every frame below 1 MiB and frees the snapshot', async () => {
		const built = buildMapSnapshot(900 * 1024);
		expect(built.snapshot.byteLength).toBeGreaterThanOrEqual(900 * 1024 - 64);
		expect(built.snapshot.byteLength).toBeLessThan(1024 * 1024);

		const receivedFrameBytes = [];
		lossy.link.inbound = (event, deliver) => {
			if (typeof event.data === 'string' && event.data.includes('"__rpc"')) {
				receivedFrameBytes.push(Buffer.byteLength(event.data));
			}
			deliver();
		};

		const base = declare({ persist: { load: () => built.snapshot } });
		const { view, syncCalls } = mountView(base);
		await until(() => view.synced, '900 KiB document to open');

		expect(view.degraded).toBe(false);
		expect(view.lastRefusal).toBeNull();
		expect(view.size).toBe(built.expectedSize);
		expect(view.get(built.firstKey)).toBe(built.firstVal);
		expect(view.get(built.lastKey)).toBe(built.lastVal);

		// Part 0, part 1 and the sync for later changes, each well under 1 MiB.
		await until(() => syncCalls.length === 3, 'the sync after the last part');
		expect(syncCalls[2][2]).toBeNull();
		expect(syncCalls[1][2]).toMatchObject({ token: expect.any(String), part: 1 });
		expect(receivedFrameBytes.length).toBeGreaterThanOrEqual(2);
		for (const bytes of receivedFrameBytes) {
			expect(bytes).toBeLessThan(800 * 1024);
		}

		// The server cleared the mount snapshot right after serving the final part.
		const replayPart = __rpc(base + '/__doc/sync');
		await expect(replayPart(null, syncCalls[0][1], syncCalls[1][2])).rejects.toMatchObject({
			code: 'UNAVAILABLE'
		});
	});

	it('opens a document right at the 1 MiB default limit, survives reconnect, and recovers after a refused edit', async () => {
		const target = 1048576 - 1024; // the last 512 bytes can be kept free for other instances, a small edit fits before them
		const built = buildMapSnapshot(target);
		expect(built.snapshot.byteLength).toBeGreaterThan(1020 * 1024);
		expect(built.snapshot.byteLength).toBeLessThanOrEqual(1048576);

		let stored = built.snapshot;
		const base = declare({
			persist: {
				load: () => stored,
				store: (_topic, bytes) => { stored = bytes; }
			}
		});
		const { view, syncCalls } = mountView(base);
		await until(() => view.synced, '1 MiB document to open');
		expect(view.size).toBe(built.expectedSize);
		expect(view.get(built.firstKey)).toBe(built.firstVal);
		expect(view.get(built.lastKey)).toBe(built.lastVal);
		await until(() => syncCalls.length === 3, 'the sync after the last part');

		// Reconnect: go offline, make a small edit, resume online, verify convergence.
		conn.simulateOffline();
		await until(() => !view.synced, 'offline transition');
		view.set('small', 'ok');
		conn.resumeOnline();
		await until(() => view.synced, 'reconnect sync on 1 MiB doc');
		expect(view.degraded).toBe(false);
		expect(view.get('small')).toBe('ok');
		expect(view.size).toBe(built.expectedSize + 1);

		// Refused edit: exceed maxDocumentBytes (1 MiB) on the single mount;
		// the view must discard the refused edit and reload the full 1 MiB state in parts.
		const callsBeforeRefusal = syncCalls.length;
		view.set('tooBig', 'z'.repeat(8000));
		expect(view.has('tooBig')).toBe(true);
		await until(() => view.lastRefusal?.code === 'DOCUMENT_TOO_LARGE' && view.synced, 'replacement after refused edit');
		expect(view.has('tooBig')).toBe(false);
		expect(view.get('small')).toBe('ok');
		expect(view.get(built.firstKey)).toBe(built.firstVal);
		expect(view.get(built.lastKey)).toBe(built.lastVal);
		expect(view.size).toBe(built.expectedSize + 1);
		// Replacement channel started empty and fetched both parts of the ~1 MiB snapshot.
		await until(() => syncCalls.length - callsBeforeRefusal === 3, 'the sync after the last part');
		expect(syncCalls.slice(callsBeforeRefusal).map(args => args[2]?.part)).toEqual([undefined, 1, undefined]);

		// Subsequent valid edit still commits cleanly.
		view.set('small', 'v2');
		expect(view.get('small')).toBe('v2');
	});

	it('shows an edit that others made between two parts when its frame does not reach the view', async () => {
		const built = buildMapSnapshot(900 * 1024);
		const base = declare({ persist: { load: () => built.snapshot } });
		const writer = await openRawSocket();
		expect((await writer.rpc(base + '/__doc/sync', [[], 21])).ok).toBe(true);
		const doc = new Y.Doc();
		doc.getMap('root').set('meanwhile', 'seen');
		const update = Array.from(Y.encodeStateAsUpdate(doc));
		doc.destroy();
		// The channel has no listener for JSON envelopes before its first sync is
		// complete, and drops the oldest of more than 256 binary frames.
		let lost = 0;
		lossy.link.inbound = (event, deliver) => {
			if (typeof event.data === 'string') deliver();
			else lost++;
		};
		const { view } = mountView(base, { beforePart: () => writer.rpc(base + '/__doc/update', [update, 21]) });
		await until(() => view.synced, 'document to open');
		await until(() => view.get('meanwhile') === 'seen', 'the edit made between two parts', 2000);
		expect(lost).toBe(1);
		expect(view.size).toBe(built.expectedSize + 1);
	});

	it('preserves a non-persistent 900 KiB document across replica replacement after a refused edit', async () => {
		const built = buildMapSnapshot(900 * 1024);
		let rejectNext = false;
		const base = declare({
			validate(_ctx, doc, { source }) {
				if (source === 'load') return true;
				return !rejectNext || !doc.getMap('root').has('forbidden');
			},
			persist: { load: () => built.snapshot }
		});
		const { view } = mountView(base);
		await until(() => view.synced, '900 KiB validated document to open');

		// Make an accepted edit (exists only in memory: no persist.store).
		view.set('liveOnly', 'kept');
		await sleep(40);

		// Trigger a validation refusal: replacement must keep old mount until
		// both parts of the replacement sync finish so the in-memory replica survives.
		rejectNext = true;
		view.set('forbidden', true);
		await until(() => view.lastRefusal?.code === 'VALIDATION' && view.synced, 'replacement after validation refusal');
		expect(view.has('forbidden')).toBe(false);
		expect(view.get('liveOnly')).toBe('kept');
		expect(view.size).toBe(built.expectedSize + 1);
	});

	it('recovers cleanly when a continuation part fails transiently', async () => {
		const built = buildMapSnapshot(900 * 1024);
		const base = declare({ persist: { load: () => built.snapshot } });
		const sync = __rpc(base + '/__doc/sync');
		const updatePath = base + '/__doc/update';
		const update = __rpc(updatePath);
		const close = __rpc(base + '/__doc/close');

		let failedPartOnce = false;
		let attempts = 0;
		const view = runes._acquireDoc(base, 'map', (bindMount, sendUpdate, canSendBinaryUpdate, syncDoc) => {
			let mountId;
			return createCrdtChannel({
				reconcileIntervalMs: 0,
				transport: {
					ingress: { path: updatePath, room: [] },
					canSendBinaryUpdate,
					sendUpdate: (bytes) => sendUpdate(updatePath, [], bytes, mountId, (...args) => update.send(...args)),
					sync: async (sv, id) => {
						mountId = id;
						const reply = await syncDoc(sv, id, (...args) => {
							attempts++;
							if (args[2]?.part === 1 && !failedPartOnce) {
								failedPartOnce = true;
								return Promise.reject(Object.assign(new Error('Send buffer full'), { code: 'OVERLOADED' }));
							}
							return sync(...args);
						});
						bindMount(reply?.topic, id, reply);
						return reply;
					},
					close: (id) => close.send(id)
				}
			});
		}, status);
		views.push(view);

		await until(() => view.synced, 'recovery after transient part 1 failure');
		expect(failedPartOnce).toBe(true);
		// Part 0 and the failed part 1, then part 0, part 1 and the sync after the last part.
		await until(() => attempts === 5, 'the sync after the last part');
		expect(view.degraded).toBe(false);
		expect(view.lastRefusal).toBeNull();
		expect(view.size).toBe(built.expectedSize);
		expect(view.get(built.lastKey)).toBe(built.lastVal);
	});

	it('reports DOCUMENT_TOO_LARGE immediately without 1-second retries and recovers on explicit resync', async () => {
		const oversized = buildMapSnapshot(128 * 1024);
		const small = buildMapSnapshot(8 * 1024);
		let current = oversized.snapshot;
		const base = declare({
			maxDocumentBytes: 64 * 1024,
			persist: { load: () => current }
		});
		const { view, syncCalls } = mountView(base);
		await until(() => view.lastRefusal?.code === 'DOCUMENT_TOO_LARGE', 'immediate DOCUMENT_TOO_LARGE refusal');
		expect(view.synced).toBe(false);
		expect(view.degraded).toBe(true);
		expect(view.lastRefusal.params).toEqual({ limit: 64 * 1024, actual: oversized.snapshot.byteLength });
		expect(syncCalls).toHaveLength(1);

		// Wait longer than two 1-second retry intervals: no automatic polling may occur.
		await sleep(2300);
		expect(syncCalls).toHaveLength(1);

		// Once the stored snapshot fits again, an explicit resync recovers cleanly.
		current = small.snapshot;
		view.resync();
		await until(() => view.synced, 'recovery after explicit resync');
		expect(view.degraded).toBe(false);
		expect(view.size).toBe(small.expectedSize);
		expect(syncCalls).toHaveLength(2);
	});

	it('rejects a document above the chunked sync transfer ceiling with DOCUMENT_TOO_LARGE and stops retrying', async () => {
		// 9 MiB snapshot on a declaration with maxDocumentBytes: 12 MiB exceeds the 8 MiB chunked transfer cap.
		const doc = new Y.Doc();
		const root = doc.getMap('root');
		const block = 'm'.repeat(256 * 1024);
		for (let i = 0; i < 36; i++) root.set('b' + i, block);
		const huge = Y.encodeStateAsUpdate(doc);
		doc.destroy();
		expect(huge.byteLength).toBeGreaterThan(8 * 1024 * 1024);

		const base = declare({
			maxDocumentBytes: 12 * 1024 * 1024,
			persist: { load: () => huge }
		});
		const { view, syncCalls } = mountView(base);
		await until(() => view.lastRefusal?.code === 'DOCUMENT_TOO_LARGE', 'transfer ceiling refusal');
		expect(view.synced).toBe(false);
		expect(view.degraded).toBe(true);
		expect(view.lastRefusal.params).toEqual({
			limit: 8 * 1024 * 1024,
			actual: huge.byteLength
		});
		expect(syncCalls).toHaveLength(1);

		await sleep(1400);
		expect(syncCalls).toHaveLength(1);
	});

	it('enforces guard revocation, token validation, and mount close between parts', async () => {
		const built = buildMapSnapshot(700 * 1024);
		let allowRead = true;
		const base = declare({
			guard: () => allowRead,
			persist: { load: () => built.snapshot }
		});
		const peer = await openRawSocket();
		const first = await peer.rpc(base + '/__doc/sync', [[], 11]);
		expect(first.ok).toBe(true);
		expect(first.data.sync).toMatchObject({ token: expect.any(String), parts: 2, bytes: built.snapshot.byteLength });

		// Invalid part parameters fail with INVALID_REQUEST.
		expect(await peer.rpc(base + '/__doc/sync', [null, 11, { token: first.data.sync.token, part: 0 }]))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await peer.rpc(base + '/__doc/sync', [null, 11, 'bad']))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST' });

		// Wrong token or out-of-range part fails with UNAVAILABLE without revealing data.
		expect(await peer.rpc(base + '/__doc/sync', [null, 11, { token: 'wrong-token', part: 1 }]))
			.toMatchObject({ ok: false, code: 'UNAVAILABLE' });
		expect(await peer.rpc(base + '/__doc/sync', [null, 11, { token: first.data.sync.token, part: 2 }]))
			.toMatchObject({ ok: false, code: 'UNAVAILABLE' });

		// Revoking read permission blocks continuation part 1 and immediately evicts the snapshot.
		allowRead = false;
		expect(await peer.rpc(base + '/__doc/sync', [null, 11, { token: first.data.sync.token, part: 1 }]))
			.toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });

		// Even after restoring read without closing the mount, the revoked snapshot is already gone.
		allowRead = true;
		expect(await peer.rpc(base + '/__doc/sync', [null, 11, { token: first.data.sync.token, part: 1 }]))
			.toMatchObject({ ok: false, code: 'UNAVAILABLE' });

		// Closing a mount mid-transfer also drops its snapshot.
		const second = await peer.rpc(base + '/__doc/sync', [[], 12]);
		expect(second.ok).toBe(true);
		peer.ws.send(JSON.stringify({ rpc: base + '/__doc/close', args: [12] }));
		await sleep(30);
		expect(await peer.rpc(base + '/__doc/sync', [null, 12, { token: second.data.sync.token, part: 1 }]))
			.toMatchObject({ ok: false, code: 'UNAVAILABLE' });
	});
});
