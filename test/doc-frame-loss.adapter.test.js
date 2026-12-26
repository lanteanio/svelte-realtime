// A document replica that loses, repeats or reorders update frames converges
// on the server's document. CRDT merges are idempotent and commutative, so a
// repeated or reordered update needs no sequence check; a lost one is
// recovered by the state-vector exchange, either when a later update arrives
// that depends on it or, for a lost update nothing depends on, by the
// background reconcile. Runs the real client, the adapter's document channel
// and the adapter's test server, with a second raw connection as the writer
// and a socket in front of the reader that drops, repeats and holds frames.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync, readdirSync } from 'fs';
import { resolve } from 'path';
import { pathToFileURL } from 'url';
import { compileModule } from 'svelte/compiler';
import * as Y from 'yjs';
import { installLossyWebSocket, frameTopic } from './helpers/lossy-websocket.js';

const lossy = installLossyWebSocket();
const { createTestServer } = await import('svelte-adapter-uws/testing');
const { connect } = await import('svelte-adapter-uws/client');
const { createCrdtChannel } = await import('svelte-adapter-uws/plugins/crdt/channel');
const { live, LiveError, realtime, __register, _prepareHmr, _resetCrdt } = await import('../src/server.js');
const { __rpc, status } = await import('../src/client.js');

const SHIPPED_RUNE_PATH = resolve(import.meta.dirname, '../src/client-doc.svelte.js');
const CLIENT_REACTIVITY = resolve(import.meta.dirname, '../node_modules/svelte/src/reactivity/index-client.js');
const runeProbeRoot = resolve(import.meta.dirname, '__doc_frame_loss_rune__');
// A channel that sends a large upload in parts syncs once before it gives up an
// edit, so that all edits before it arrive.
const asksFirst = existsSync(resolve(import.meta.dirname, '../node_modules/svelte-adapter-uws/src/plugins/crdt/parts.js')) ? 1 : 0;

/** Compile the shipped document runes for the browser and import them. */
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
async function until(check, what) {
	const end = Date.now() + 3000;
	while (!check()) {
		if (Date.now() >= end) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

/** A document update frame on its way to the reader: binary, or the JSON fallback. */
const isDocFrame = (event) => typeof event.data !== 'string' || (frameTopic(event) || '').startsWith('__crdt:');

const testFrameBytes = 1024;
let server, conn, runes;
let docSeq = 0;
const writers = [];
const views = [];

beforeAll(async () => {
	_resetCrdt();
	runes = await loadDocRunes();
	server = await createTestServer({ handler: realtime(), maxPayloadLength: testFrameBytes });
	conn = connect({ url: server.wsUrl });
});

afterEach(() => {
	lossy.link.inbound = lossy.link.outbound = null;
	for (const v of views.splice(0)) v.destroy();
	for (const w of writers.splice(0)) w.close();
});

afterAll(async () => {
	conn?.close();
	await server?.close();
	_resetCrdt();
	_prepareHmr();
	lossy.restore();
	if (existsSync(runeProbeRoot)) rmSync(runeProbeRoot, { recursive: true, force: true });
});

/** Register a fresh document and return its RPC base path. */
function declare(options = {}, lazy = false) {
	const n = ++docSeq;
	const board = live.doc({ topic: 'frame-loss-' + n, ...options });
	const name = 'lossdoc' + n;
	// Match the registry generator. Each route resolves independently.
	const entry = (fn) => lazy ? Object.assign(async () => fn, { __lazy: true }) : fn;
	__register(name + '/board/__doc/sync', entry(board.__docSync), name);
	__register(name + '/board/__doc/update', entry(board.__docUpdate), name);
	__register(name + '/board/__doc/close', entry(board.__docClose), name);
	return name + '/board';
}

/**
 * Mount the document the way the generated client stub does. `synced()`
 * counts the sync exchanges that have answered.
 */
async function mount(base, reconcileIntervalMs, negotiatedUpdates = false, kind = 'map') {
	const call = __rpc(base + '/__doc/sync');
	let answered = 0;
	const sync = (...args) => call(...args);
	const updatePath = base + '/__doc/update';
	const update = __rpc(updatePath);
	const close = __rpc(base + '/__doc/close');
	const view = runes._acquireDoc(base, kind, (bindMount, sendUpdate, canSendBinaryUpdate, syncDoc) => {
		let mountId;
		return createCrdtChannel({
			reconcileIntervalMs,
			transport: {
				...(negotiatedUpdates && { ingress: { path: updatePath, room: [] }, canSendBinaryUpdate }),
				sendUpdate: (bytes) => sendUpdate(updatePath, [], bytes, mountId, (...args) => {
					// Keep the test local if a regression hands us an oversized send.
					expect(Buffer.byteLength(JSON.stringify({ rpc: updatePath, args }))).toBeLessThanOrEqual(testFrameBytes);
					update.send(...args);
				}),
				sync: async (sv, id) => {
					mountId = id;
					const reply = await syncDoc(sv, id, (...args) => sync(...args)).finally(() => { answered++; });
					bindMount(reply?.topic, id, reply);
					return reply;
				},
				close: (id) => close.send(id)
			}
		});
	}, status);
	views.push(view);
	await until(() => view.synced, 'the reader to sync');
	return { view, synced: () => answered };
}

function observeBindings(base) {
	const binding = frame => frame.type === 'ingress-bind' && frame.target?.path === base + '/__doc/update';
	const bound = new Set();
	lossy.link.inbound = (event, deliver, socket) => {
		if (typeof event.data === 'string') {
			const message = JSON.parse(event.data);
			if (message.type === 'ingress-bound' && lossy.link.sent.some(frame =>
				binding(frame) && frame.id === message.id)) bound.add(socket);
		}
		deliver();
	};
	return { binding, bound };
}

/** A second connection, outside the lossy socket, that edits the document. */
async function writer(base) {
	const ws = new lossy.Native(server.wsUrl);
	ws.binaryType = 'arraybuffer';
	const replies = new Map();
	const updates = [];
	ws.addEventListener('message', (e) => {
		if (typeof e.data !== 'string') return;
		const msg = JSON.parse(e.data);
		if (msg.topic === '__rpc') replies.set(msg.event, msg.data);
		if (msg.event === 'crdt' && msg.data?.op === 'update') updates.push(msg.data.bytes);
	});
	await new Promise((done, fail) => {
		ws.addEventListener('open', done, { once: true });
		ws.addEventListener('error', fail, { once: true });
	});
	writers.push(ws);
	const doc = new Y.Doc();
	ws.send(JSON.stringify({ rpc: base + '/__doc/sync', id: 'w-sync', args: [Array.from(Y.encodeStateVector(doc)), 1] }));
	await until(() => replies.has('w-sync'), 'the writer to sync');
	const diff = replies.get('w-sync').data?.diff;
	if (diff && diff.length > 0) Y.applyUpdate(doc, typeof diff === 'string' ? Buffer.from(diff, 'base64') : Uint8Array.from(diff));
	return {
		updates,
		/** Send a change of a document of its own. */
		send(change) {
			const other = new Y.Doc();
			change(other);
			ws.send(JSON.stringify({ rpc: base + '/__doc/update', args: [Array.from(Y.encodeStateAsUpdate(other)), 1] }));
			other.destroy();
		},
		set(key, value) {
			const before = Y.encodeStateVector(doc);
			doc.getMap('root').set(key, value);
			ws.send(JSON.stringify({ rpc: base + '/__doc/update', args: [Array.from(Y.encodeStateAsUpdate(doc, before))] }));
		}
	};
}

/** A reader and a writer that already agree on `{ a: 1 }`. */
async function agreed(reconcileIntervalMs) {
	const base = declare();
	const { view, synced } = await mount(base, reconcileIntervalMs);
	const w = await writer(base);
	w.set('a', 1);
	await until(() => view.get('a') === 1, 'the first edit');
	return { view, w, synced };
}

/** Lose the next document frame; the result reads the sync count at the loss, or null before it. */
function loseNext(synced) {
	let at = null;
	lossy.link.inbound = (event, deliver) => {
		if (at === null && isDocFrame(event)) { at = synced(); return; }
		deliver();
	};
	return () => at;
}

describe.each(['JSON', 'negotiated'])('document validation over %s updates', mode => {
	function readMap(bytes) {
		const copy = new Y.Doc();
		try {
			Y.applyUpdate(copy, typeof bytes === 'string' ? Buffer.from(bytes, 'base64') : Uint8Array.from(bytes));
			return copy.getMap('root').toJSON();
		} finally { copy.destroy(); }
	}

	it.each(['VALIDATION', 'CARD_LOCKED', 'INTERNAL_ERROR'])(
		'replaces the only optimistic writer after %s and accepts the next edit', async code => {
			const snapshots = [];
			const candidates = [];
			const errors = [];
			const guarded = new Set();
			const persistent = code === 'CARD_LOCKED';
			const base = declare({
				guard(ctx) { guarded.add(ctx.ws); return true; },
				onError(error) { errors.push(error); },
				...(persistent && { persist: {
					load: () => null,
					store: (_topic, bytes) => { snapshots.push(readMap(bytes)); }
				} }),
				validate(ctx, doc, { topic, source }) {
					if (source === 'load') return;
					const row = doc.getMap('root').toJSON();
					candidates.push({ row, source, topic, guarded: guarded.has(ctx.ws) });
					if (!row.locked) return;
					doc.getMap('root').set('previewOnly', true);
					if (code === 'VALIDATION') return false;
					if (code === 'CARD_LOCKED') throw new LiveError(code, 'Card is locked');
					throw new TypeError('Private validation detail');
				}
			});
			const binary = mode === 'negotiated';
			const { bound } = observeBindings(base);
			const { view, synced } = await mount(base, 0, mode === 'negotiated', 'doc');
			if (binary) await until(() => bound.size === 1, 'the writer to bind');
			const sockets = lossy.link.sockets.length;
			const cards = view.map();
			cards.set('title', 'First');
			await until(() => candidates.length === 1, 'the original edit to reach validation');
			view.transact(() => {
				cards.set('title', 'Draft');
				cards.set('locked', true);
			});
			expect(cards.toJSON()).toEqual({ title: 'Draft', locked: true });
			await until(() => view.lastRefusal && view.synced && synced() >= 2, 'the rejected writer to recover');
			expect(view.lastRefusal.code).toBe(code);
			if (code === 'CARD_LOCKED') expect(view.lastRefusal.message).toBe('Card is locked');
			if (code === 'INTERNAL_ERROR') expect(errors).toContainEqual(new TypeError('Private validation detail'));
			expect(view.lastRefusal.message).not.toContain('Private validation detail');
			expect(cards.toJSON()).toEqual({ title: 'First' });
			expect(lossy.link.sent.filter(f => f.rpc === base + '/__doc/update')).toHaveLength(binary ? 0 : 2);

			// Read back from the same mount. A second mount would keep the
			// authority alive and conceal a lost last reference during recovery.
			cards.set('later', true);
			await until(() => candidates.length >= 3, 'the edit following recovery to reach validation');
			const syncPath = base + '/__doc/sync';
			const mountId = lossy.link.sent.findLast(f => f.rpc === syncPath).args[1];
			const final = await __rpc(syncPath)([], mountId);
			expect(candidates).toEqual([
				{ title: 'First' }, { title: 'Draft', locked: true }, { title: 'First', later: true }
			].map(row => ({ row, topic: final.topic, source: 'client', guarded: true })));
			expect(synced()).toBe(2);
			expect(lossy.link.sockets.length).toBe(sockets);
			expect(readMap(final.diff)).toEqual({ title: 'First', later: true });
			view.destroy();
			if (persistent) {
				await until(() => snapshots.at(-1)?.later, 'the accepted state to persist');
				for (const state of snapshots) {
					expect([{ title: 'First' }, { title: 'First', later: true }]).toContainEqual(state);
				}
			}
		});
});

describe('document authority byte budgets', () => {
	it.each(['online', 'offline'])('recovers locally from a default-declaration %s edit over the negotiated frame limit', async (mode) => {
		let snapshot = null;
		const base = declare({ guard: () => true, persist: {
			load: () => snapshot,
			store: (_topic, bytes) => { snapshot = bytes; }
		} });
		const { view, synced } = await mount(base, 0);
		const sync = __rpc(base + '/__doc/sync');
		const updatePath = base + '/__doc/update';
		view.set('accepted', 'first');
		const baseline = await sync([], 2);
		expect(baseline).toMatchObject({ maxUpdateBytes: 262144, maxFrameBytes: testFrameBytes });

		const editCount = () => lossy.link.sent.filter(frame => frame.rpc === updatePath).length;
		const accepted = editCount();
		const sockets = lossy.link.sockets.length;
		const offline = mode === 'offline';
		if (offline) conn.simulateOffline();
		view.set('draft', 'é'.repeat(220));
		view.set('dependent', 'second edit');
		expect(editCount()).toBe(accepted);
		if (offline) {
			await until(() => snapshot !== null, 'the accepted document to persist after disconnect');
			conn.resumeOnline();
		}

		await until(() => view.lastRefusal?.code === 'UPDATE_TOO_LARGE' && view.synced, 'replacement after local frame refusal');
		expect(view.lastRefusal).toMatchObject({
			message: expect.stringContaining('WebSocket frame byte limit'),
			params: { limit: testFrameBytes, actual: expect.any(Number) }
		});
		expect(view.lastRefusal.params.actual).toBeGreaterThan(testFrameBytes);
		expect(view.toJSON()).toEqual({ accepted: 'first' });
		expect(editCount()).toBe(accepted);
		expect(lossy.link.sockets.length).toBe(sockets + (offline ? 1 : 0));
		expect(synced()).toBe(offline ? 3 : 2 + asksFirst);
		view.set('later', true);
		expect(editCount()).toBe(accepted + 1);
		const final = await sync([], 2);
		const doc = new Y.Doc();
		try {
			Y.applyUpdate(doc, Buffer.from(final.diff, 'base64'));
			expect(doc.getMap('root').toJSON()).toEqual({ accepted: 'first', later: true });
		} finally { doc.destroy(); }
	});

	it('updates a lazy document across reconnect using negotiated bytes', async () => {
		const base = declare({}, true);
		const { binding, bound } = observeBindings(base);
		const { view } = await mount(base, 0, true);
		await until(() => bound.size === 1, 'the document update binding');
		const peer = await writer(base);
		const shared = await mount(base, 0, true);
		view.destroy();
		// Exercise bytes beyond the JSON budget.
		const value = 'x'.repeat(660);
		shared.view.set('value', value);
		await until(() => peer.updates.length === 1, 'the JSON subscriber to receive the edit');
		conn.simulateOffline();
		await until(() => !shared.view.synced, 'disconnect');
		conn.resumeOnline();
		await until(() => bound.size === 2 && shared.view.synced, 'the shared document to rebind');
		shared.view.set('second', value);
		await until(() => peer.updates.length === 2, 'the next edit after reconnect');
		const copy = new Y.Doc();
		try {
			for (const bytes of peer.updates) {
				expect(Array.isArray(bytes)).toBe(true);
				Y.applyUpdate(copy, Uint8Array.from(bytes));
			}
			expect(copy.getMap('root').toJSON()).toEqual({ value, second: value });
		} finally { copy.destroy(); }
		const writes = lossy.link.sent.filter(frame => frame.rpc === base + '/__doc/update');
		expect(writes).toHaveLength(0);
		const ids = () => new Set(lossy.link.sent.filter(binding).map(frame => frame.id));
		expect(ids().size).toBe(1);
		shared.view.destroy();
		await mount(base, 0, true);
		await until(() => ids().size === 2, 'a fresh binding after the last view was released');
	});

	it('does not upload or reset a clean replica when the shared delete set exceeds the update limit', async () => {
		const doc = new Y.Doc();
		const root = doc.getMap('root');
		for (let i = 0; i < 80; i++) {
			root.set('old' + i, i);
			root.set('live' + i, i);
			root.delete('old' + i);
		}
		const snapshot = Y.encodeStateAsUpdate(doc);
		expect(Y.encodeStateAsUpdate(doc, Y.encodeStateVector(doc)).length).toBeGreaterThan(128);
		doc.destroy();
		const base = declare({ maxUpdateBytes: 128, maxDocumentBytes: 16384, persist: { load: () => snapshot } });
		const { view, synced } = await mount(base, 0);
		expect(view.lastRefusal).toBeNull();
		expect(view.size).toBe(80);
		view.set('accepted', true);
		view.resync();
		await until(() => synced() >= 2 && view.synced, 'second sync with shared delete set');
		expect(view.lastRefusal).toBeNull();
		expect(view.get('accepted')).toBe(true);
		expect(synced()).toBe(2);
	});

	it.each([false, true])('preserves the only mount through a 400 KiB refusal (negotiated %s)', async negotiated => {
		const base = declare({ guard: () => true });
		const { view, synced } = await mount(base, 0, negotiated);
		const sockets = lossy.link.sockets.length;
		view.set('accepted', 'first');
		// An extra sync as a barrier would hold a second mount and hide
		// loss of the server replica when the original channel closes.
		view.set('draft', 'x'.repeat(400 * 1024));
		await until(() => view.lastRefusal?.code === 'UPDATE_TOO_LARGE' && view.synced && synced() === 2 + asksFirst, 'replacement after a 400 KiB edit');
		expect(view.lastRefusal.params.limit).toBe(262144);
		expect(view.lastRefusal.params.actual).toBeGreaterThan(400 * 1024);
		expect(view.toJSON()).toEqual({ accepted: 'first' });
		expect(lossy.link.sockets.length).toBe(sockets);
		view.set('later', true);
		const final = await __rpc(base + '/__doc/sync')([], 2);
		const doc = new Y.Doc();
		try {
			Y.applyUpdate(doc, Buffer.from(final.diff, 'base64'));
			expect(doc.getMap('root').toJSON()).toEqual({ accepted: 'first', later: true });
		} finally { doc.destroy(); }
	});

	it('discards optimistic edits refused by the update or retained-state budget', async () => {
		const base = declare({ maxUpdateBytes: 128, maxDocumentBytes: 128 });
		const sync = __rpc(base + '/__doc/sync');
		const { view, synced } = await mount(base, 0);
		const committed = 'a'.repeat(65);
		view.set('committed', committed);
		// The RPC on the same connection follows the accepted edit on the wire.
		const baseline = await sync([], 2);
		const readback = new Y.Doc();
		try {
			Y.applyUpdate(readback, Buffer.from(baseline.diff, 'base64'));
			expect(readback.getMap('root').get('committed')).toBe(committed);
		} finally { readback.destroy(); }

		view.set('oversize-update', 'b'.repeat(190));
		expect(view.has('oversize-update')).toBe(true);
		await until(() => view.lastRefusal?.code === 'UPDATE_TOO_LARGE' && view.synced, 'replacement after update refusal');
		expect(view.lastRefusal.params.limit).toBe(128);
		expect(view.toJSON()).toEqual({ committed });

		view.set('oversize-document', 'c'.repeat(63));
		await until(() => view.lastRefusal?.code === 'DOCUMENT_TOO_LARGE' && view.synced, 'replacement after document refusal');
		expect(view.lastRefusal.params.limit).toBe(128);
		expect(view.toJSON()).toEqual({ committed });

		view.set('later', 1);
		await sleep(35);
		expect(synced()).toBe(3 + asksFirst);
		expect(view.toJSON()).toEqual({ committed, later: 1 });
	});

	it.each([false, true])('keeps edits through a failing shared store and uploads them on the same mount (negotiated %s)', async negotiated => {
		let stored = null;
		let failures = 2;
		const commits = [];
		const base = declare({ guard: () => true, admissionStore: {
			load: () => stored && { revision: stored.revision, updates: [stored.bytes], complete: true },
			commit(_topic, { expected, revision, snapshot }) {
				if (failures-- > 0) throw new Error('Storage offline');
				if ((stored?.revision ?? null) !== expected) return false;
				stored = { revision, bytes: snapshot() };
				commits.push(stored.bytes);
				return true;
			}
		} });
		const { bound } = observeBindings(base);
		const { view, synced } = await mount(base, 0, negotiated);
		if (negotiated) await until(() => bound.size === 1, 'the writer to bind');
		const sockets = lossy.link.sockets.length;
		view.set('a', 1);
		view.set('b', 2);
		await until(() => view.degraded, 'the view to show that the server is behind');
		view.set('c', 3);
		await until(() => !view.degraded && view.synced, 'the server to catch up');
		expect(view.toJSON()).toEqual({ a: 1, b: 2, c: 3 });
		expect(view.lastRefusal).toBeNull();
		expect(lossy.link.sockets.length).toBe(sockets);
		const copy = new Y.Doc();
		try {
			Y.applyUpdate(copy, commits.at(-1));
			expect(copy.getMap('root').toJSON()).toEqual({ a: 1, b: 2, c: 3 });
		} finally { copy.destroy(); }
		const answered = synced();
		await sleep(150);
		expect(synced()).toBe(answered);
	});

	it('loads trusted snapshots against the document ceiling instead of the update ceiling', async () => {
		const doc = new Y.Doc();
		doc.getMap('root').set('persisted', 'p'.repeat(85));
		const snapshot = Y.encodeStateAsUpdate(doc);
		doc.destroy();
		expect(snapshot.byteLength).toBeGreaterThan(32);
		expect(snapshot.byteLength).toBeLessThan(256);

		const store = async () => { throw new Error('Rejected snapshots must never be written'); };
		const persist = { load: async () => snapshot, store };
		const admissible = declare({ maxUpdateBytes: 32, maxDocumentBytes: 256, persist });
		const refused = declare({ maxUpdateBytes: 32, maxDocumentBytes: 64, persist });
		const { view } = await mount(admissible, 0);
		expect(view.get('persisted')).toBe('p'.repeat(85));
		await expect(__rpc(refused + '/__doc/sync')([], 3)).rejects.toMatchObject({
			code: 'DOCUMENT_TOO_LARGE', params: { limit: 64, actual: snapshot.byteLength }
		});
	});
});

describe('document frames lost, repeated or reordered on the way to a reader', () => {
	it('a lost update that a later one depends on is fetched by the state-vector exchange', async () => {
		const { view, w, synced } = await agreed(0);
		const lost = loseNext(synced);
		w.set('b', 2);
		await until(() => lost() !== null, 'the update frame to be lost');
		// No background reconcile runs here, so nothing else can bring it.
		await sleep(30);
		expect(view.has('b')).toBe(false);
		w.set('c', 3);
		await until(() => view.get('b') === 2 && view.get('c') === 3, 'the lost update to be recovered');
		expect(view.toJSON()).toEqual({ a: 1, b: 2, c: 3 });
	});

	it('a lost update nothing depends on is fetched by the background reconcile', async () => {
		const { view, w, synced } = await agreed(150);
		const lost = loseNext(synced);
		w.set('b', 2);
		await until(() => lost() !== null, 'the update frame to be lost');
		await until(() => view.get('b') === 2, 'the reconcile to recover the update');
		// The frame never arrived, so only a sync answered after the loss brought it.
		expect(synced()).toBeGreaterThan(/** @type {number} */ (lost()));
		expect(view.toJSON()).toEqual({ a: 1, b: 2 });
	});

	it('a repeated update applies once', async () => {
		const { view, w, synced } = await agreed(0);
		const syncsBefore = synced();
		let repeated = 0;
		lossy.link.inbound = (event, deliver) => {
			deliver();
			if (isDocFrame(event)) { repeated++; deliver(); }
		};
		w.set('a', 2);
		w.set('b', 1);
		await until(() => view.get('b') === 1, 'both edits');
		await sleep(30);
		expect(repeated).toBe(2);
		expect(synced()).toBe(syncsBefore);
		expect(view.toJSON()).toEqual({ a: 2, b: 1 });
	});

	it('an update that overtakes the one it depends on waits for it and both apply', async () => {
		const { view, w } = await agreed(0);
		let held = null;
		let swapped = false;
		lossy.link.inbound = (event, deliver) => {
			if (swapped || !isDocFrame(event)) return deliver();
			if (held === null) { held = deliver; return; }
			swapped = true;
			deliver();
			held();
		};
		w.set('b', 2);
		w.set('c', 3);
		await until(() => swapped && view.get('c') === 3, 'both edits');
		expect(view.toJSON()).toEqual({ a: 1, b: 2, c: 3 });
	});
});

describe('an editor who types on over a slow line', () => {
	const roundTrip = 200;

	it.each(['one edit is lost', 'one store write fails'])('keeps reaching the others after %s', async what => {
		let stored = [];
		let fail = false;
		const base = declare({ guard: () => true, validate: () => true, admissionStore: {
			load(_topic, { since }) {
				const at = stored.findIndex(entry => entry.revision === since);
				return stored.length ? { revision: stored.at(-1).revision, updates: stored.slice(at + 1).map(entry => entry.update), complete: at === -1 } : null;
			},
			commit(_topic, { expected, revision, update }) {
				if (fail) { fail = false; throw new Error('Storage offline'); }
				if ((stored.at(-1)?.revision ?? null) !== expected) return false;
				stored.push({ revision, update });
				return true;
			}
		} });
		const { view } = await mount(base, 0);
		const reader = await writer(base);
		const seen = new Y.Doc();
		let read = 0;
		const arrived = () => {
			for (; read < reader.updates.length; read++) Y.applyUpdate(seen, Uint8Array.from(reader.updates[read]));
			return seen.getMap('root').size;
		};
		view.set('first', 0);
		await until(() => arrived() === 1, 'the first edit');

		lossy.link.inbound = (_event, deliver) => { setTimeout(deliver, roundTrip / 2); };
		let lose = what === 'one edit is lost';
		if (!lose) fail = true;
		lossy.link.outbound = (data, send) => {
			if (lose && data.includes(base + '/__doc/update')) lose = false;
			else setTimeout(send, roundTrip / 2);
		};
		// No pause is as long as a round trip.
		const behind = [];
		for (let i = 0; i < 40; i++) {
			view.set('key' + i, i);
			await sleep(50);
			behind.push(view.size - arrived());
		}
		// The server lacks something at first, and has it after one more exchange.
		expect(Math.max(...behind.slice(0, 10))).toBeGreaterThan(3);
		expect(Math.max(...behind.slice(20))).toBeLessThan(12);
		// Nothing is missing for good when the tab closes now.
		const typed = view.toJSON();
		view.destroy();
		await until(() => arrived() === Object.keys(typed).length, 'everything that was typed');
		expect(seen.getMap('root').toJSON()).toEqual(typed);
		const copy = new Y.Doc();
		for (const { update } of stored) Y.applyUpdate(copy, update);
		expect(copy.getMap('root').toJSON()).toEqual(typed);
	}, 20000);
});

it('serves everybody else while one connection sends edits that are refused', async () => {
	const base = declare({ guard: () => true, validate(_ctx, doc) {
		if (!doc.getMap('root').has('bad')) return true;
		// A refusal has a cost that does not depend on the machine.
		for (const end = performance.now() + 20; performance.now() < end;);
		return false;
	} });
	const bad = await writer(base);
	const { view } = await mount(base, 0);
	const peer = await writer(base);
	const call = __rpc(base + '/__doc/sync');
	for (let i = 0; i < 60; i++) bad.send(update => update.getMap('root').set('bad', i));
	let slowest = 0;
	for (let i = 0; i < 20; i++) {
		const start = performance.now();
		view.set('key' + i, i);
		await until(() => peer.updates.length > i, 'the edit to reach the other visitor');
		await call([], 2);
		slowest = Math.max(slowest, performance.now() - start);
	}
	expect(slowest).toBeLessThan(600);
	expect(view.lastRefusal).toBeNull();
}, 20000);
