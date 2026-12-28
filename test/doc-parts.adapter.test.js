// Shared documents in parts, in both directions: edits that together are too
// large for one update, made while the store is down, while the connection is
// gone, or faster than the server decides them, and a document that a page
// builds in pieces, because one update would keep it busy for seconds. Real
// client connection, real document channel, compiled document runes, and the
// real server on a real socket.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileModule } from 'svelte/compiler';
import * as Y from 'yjs';
import { installLossyWebSocket } from './helpers/lossy-websocket.js';

const lossy = installLossyWebSocket();
const { createTestServer } = await import('svelte-adapter-uws/testing');
const { connect } = await import('svelte-adapter-uws/client');
const { createCrdtChannel } = await import('svelte-adapter-uws/plugins/crdt/channel');
const { live, LiveError, realtime, __register, _prepareHmr, _resetCrdt, _setCrdtRuntime } = await import('../src/server.js');
const { __rpc, status } = await import('../src/client.js');

const sources = resolve(import.meta.dirname, '../src');
const probes = resolve(import.meta.dirname, '__doc_parts_rune__');
// The channel cuts. One that does not know how sends and builds all as one update.
const cuts = existsSync(resolve(import.meta.dirname, '../node_modules/svelte-adapter-uws/src/plugins/crdt/parts.js'));

/** Compile the shipped document runes for the browser and import them. */
async function loadDocRunes() {
	mkdirSync(probes, { recursive: true });
	const dir = mkdtempSync(resolve(probes, 'probe-'));
	mkdirSync(resolve(dir, 'client'));
	writeFileSync(resolve(dir, 'client', 'health.js'), 'export function _setCrdtDegraded() {}\n');
	const { js } = compileModule(readFileSync(resolve(sources, 'client-doc.svelte.js'), 'utf8'), { filename: 'client-doc.svelte.js', generate: 'client' });
	const url = (...path) => JSON.stringify(pathToFileURL(resolve(...path)).href);
	const out = resolve(dir, 'client-doc.js');
	writeFileSync(out, js.code
		.replace("'svelte/reactivity'", url(import.meta.dirname, '../node_modules/svelte/src/reactivity/index-client.js'))
		.replace("'./client-runtime.js'", url(sources, 'client-runtime.js'))
		.replace("'./shared/doc-refusal.js'", url(sources, 'shared/doc-refusal.js')));
	return import(pathToFileURL(out).href);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check, what, timeoutMs = 10_000) {
	const end = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() >= end) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}
const busy = (ms) => { for (const end = performance.now() + ms; performance.now() < end;); };

let server, conn, runes, docs = 0;
const cleanups = [];

beforeAll(async () => {
	_resetCrdt();
	runes = await loadDocRunes();
	server = await createTestServer({ handler: realtime() });
	conn = connect({ url: server.wsUrl });
	await until(() => conn && lossy.link.sockets.at(-1)?.readyState === 1, 'the connection');
});

afterEach(() => {
	lossy.link.inbound = lossy.link.outbound = null;
	for (const cleanup of cleanups.splice(0)) cleanup();
});

afterAll(async () => {
	conn?.close();
	await server?.close();
	_resetCrdt();
	_prepareHmr();
	lossy.restore();
	rmSync(probes, { recursive: true, force: true });
});

function declare(options = {}) {
	const n = ++docs, name = 'partsdoc' + n;
	const doc = live.doc({ topic: 'parts-' + n, guard: () => true, ...options });
	__register(name + '/doc/__doc/sync', doc.__docSync, name);
	__register(name + '/doc/__doc/update', doc.__docUpdate, name);
	__register(name + '/doc/__doc/close', doc.__docClose, name);
	return name + '/doc';
}

/** Mount a document the way the generated client stub does. */
async function mount(base, key = base) {
	const [sync, update, close] = ['sync', 'update', 'close'].map((name) => __rpc(base + '/__doc/' + name));
	const path = base + '/__doc/update';
	const view = runes._acquireDoc(key, 'doc', (bindMount, sendUpdate, canSendBinaryUpdate, syncDoc) => {
		let mountId;
		return createCrdtChannel({
			reconcileIntervalMs: 0,
			transport: {
				ingress: { path, room: [] }, canSendBinaryUpdate,
				sendUpdate: (bytes) => sendUpdate(path, [], bytes, mountId, update.send),
				sync: async (sv, id) => {
					mountId = id;
					const reply = await syncDoc(sv, id, sync);
					bindMount(reply?.topic, id, reply);
					return reply;
				},
				close: (id) => close.send(id)
			}
		});
	}, status);
	cleanups.push(() => view.destroy());
	await until(() => view.synced, 'the first sync');
	return view;
}

const read = (doc) => ({ cards: doc.getMap('cards').toJSON(), order: doc.getArray('order').toArray(), body: doc.getText('body').toString() });
const mine = (view) => ({ cards: view.map('cards').toJSON(), order: view.array('order').toJSON(), body: view.text('body').toString() });

/** What somebody gets who opens the document now, on a connection of their own. */
async function reopened(base) {
	const ws = new lossy.Native(server.wsUrl);
	const replies = new Map();
	ws.addEventListener('message', ({ data }) => {
		if (typeof data !== 'string') return;
		const message = JSON.parse(data);
		if (message.topic === '__rpc') replies.set(message.event, message.data);
	});
	await new Promise((done) => ws.addEventListener('open', done, { once: true }));
	const bytes = [];
	for (let part = 0, parts = 1, token; part < parts; part++) {
		const id = 'reopen-' + part;
		ws.send(JSON.stringify({ rpc: base + '/__doc/sync', id, args: part ? [null, 1, { token, part }] : [[0], 1] }));
		await until(() => replies.has(id), 'the document to open');
		const { ok, data } = replies.get(id);
		expect(ok).toBe(true);
		if (data.sync) ({ token, parts } = data.sync);
		bytes.push(Buffer.from(data.diff, 'base64'));
	}
	ws.close();
	const doc = new Y.Doc();
	Y.applyUpdate(doc, new Uint8Array(Buffer.concat(bytes)));
	expect(doc.store.pendingStructs ?? doc.store.pendingDs).toBeNull();
	return read(doc);
}

/** Wait until a reload shows it all, and compare. */
async function saved(base, view, expected = mine(view)) {
	const size = ({ cards, order, body }) => Object.keys(cards).length + order.length + body.length;
	let now;
	const end = Date.now() + 20_000;
	do now = await reopened(base); while (size(now) !== size(expected) && view.lastRefusal === null && Date.now() < end);
	expect(view.lastRefusal).toBeNull();
	expect(now).toEqual(expected);
	view.resync();
	await until(() => view.synced && !view.degraded && size(mine(view)) === size(expected), 'the view to say so');
	expect(mine(view)).toEqual(expected);
}

/** A store that fails while `down` is set, and keeps every commit. */
function memoryStore() {
	const log = [];
	return {
		down: false, log,
		async load(_topic, { since }) {
			if (this.down) throw new Error('Storage offline');
			if (log.length === 0) return null;
			const at = log.findIndex(({ revision }) => revision === since);
			return { revision: log.at(-1).revision, updates: log.slice(at + 1).map(({ update }) => update), complete: at === -1 };
		},
		async commit(_topic, { expected, revision, update }) {
			if (this.down) throw new Error('Storage offline');
			if ((log.at(-1)?.revision ?? null) !== expected) return false;
			log.push({ revision, update });
			return true;
		}
	};
}

const letters = (i, length) => String.fromCharCode(97 + i % 26).repeat(length);

describe.runIf(cuts)('edits that are too large for one update together', () => {
	it.each([[300, 1000], [4, 100_000], [6, 60_000]])('arrive when the store was down for at least 3 s: %s edits of %s characters', async (count, length) => {
		const store = memoryStore();
		const base = declare({ admissionStore: store });
		const view = await mount(base), body = view.text('body');
		body.insert(0, 'before ');
		await until(() => store.log.length === 1, 'the first edit');
		store.down = true;
		// On a coarse timer the edit loop alone can take longer than three seconds.
		const outage = sleep(3000);
		for (let i = 0; i < count; i++) {
			body.insert(body.length, letters(i, length));
			await sleep(1500 / count);
		}
		const expected = 'before ' + Array.from({ length: count }, (_, i) => letters(i, length)).join('');
		await outage;
		expect(view.degraded).toBe(true);
		expect(body.toString()).toBe(expected);
		store.down = false;
		await saved(base, view, { cards: {}, order: [], body: expected });
	}, 40_000);

	it('arrive when they are pasted faster than the server decides them', async () => {
		// One turn for each piece, so most of them find a full queue.
		const base = declare({ maxDocumentBytes: 8 << 20, validate: () => { busy(25); } });
		const view = await mount(base), body = view.text('body');
		for (let i = 0; i < 24; i++) body.insert(body.length, letters(i, 150_000));
		const typed = mine(view);
		await saved(base, view, typed);
	}, 40_000);

	it('arrive when they were made without a connection', async () => {
		const base = declare();
		const view = await mount(base), body = view.text('body');
		body.insert(0, 'before ');
		conn.simulateOffline();
		await until(() => !view.synced, 'the connection to break');
		for (let i = 0; i < 3; i++) body.insert(body.length, letters(i, 100_000));
		body.insert(0, 'typed offline ');
		const typed = mine(view);
		conn.resumeOnline();
		await saved(base, view, typed);
	}, 40_000);

	it('arrive from two mounts of one document at once', async () => {
		const base = declare({ maxDocumentBytes: 4 << 20, validate: () => true });
		const first = await mount(base), second = await mount(base, base + '#2');
		conn.simulateOffline();
		await until(() => !first.synced && !second.synced, 'the connection to break');
		for (let i = 0; i < 6; i++) {
			first.map('cards').set('a' + i, letters(i, 100_000));
			second.map('cards').set('b' + i, letters(i, 100_000));
		}
		const cards = { ...first.map('cards').toJSON(), ...second.map('cards').toJSON() };
		conn.resumeOnline();
		await until(() => first.synced && second.synced, 'both uploads');
		// Neither gets the edits of its own connection before it asks for them.
		await saved(base, first, { cards, order: [], body: '' });
		await saved(base, second, { cards, order: [], body: '' });
	}, 40_000);

	it('are checked in states that the user had', async () => {
		const seen = [], states = new Set();
		let watch = false;
		// The order names exactly the cards there are.
		const base = declare({ maxUpdateBytes: 8192, validate(_ctx, candidate) {
			const state = read(candidate);
			if (watch) seen.push(JSON.stringify(state));
			return state.order.length === Object.keys(state.cards).length && state.order.every((id) => id in state.cards);
		} });
		const view = await mount(base), cards = view.map('cards'), order = view.array('order');
		conn.simulateOffline();
		await until(() => !view.synced, 'the connection to break');
		watch = true;
		for (let i = 0; i < 400; i++) {
			const at = i * 7 % (order.length + 1), id = order.at(at);
			if (id === undefined || i % 4 === 0) view.transact(() => { cards.set('c' + i, { note: letters(i, 100) }); order.insert(at, 'c' + i); });
			else if (i % 4 === 1) cards.set(id, { note: letters(i, 300) });
			else if (i % 4 === 2) view.transact(() => { order.delete(at); order.insert(0, id); });
			else if (i % 8 === 3) view.transact(() => { order.delete(at); cards.delete(id); });
			states.add(JSON.stringify(mine(view)));
		}
		conn.resumeOnline();
		await saved(base, view);
		expect(seen.length).toBeGreaterThan(4);
		expect(seen.filter((state) => !states.has(state))).toEqual([]);
	}, 40_000);

	it('keep the parts before one that is refused', async () => {
		const base = declare({ maxUpdateBytes: 8192, validate(_ctx, candidate) {
			if (candidate.getMap('cards').has('locked')) throw new LiveError('CARD_LOCKED', 'That card is locked');
		} });
		const view = await mount(base), cards = view.map('cards');
		conn.simulateOffline();
		await until(() => !view.synced, 'the connection to break');
		for (let i = 0; i < 40; i++) cards.set(i === 30 ? 'locked' : 'c' + i, letters(i, 1000));
		conn.resumeOnline();
		await until(() => view.lastRefusal !== null && view.synced, 'the refusal');
		expect(view.lastRefusal.code).toBe('CARD_LOCKED');
		// The seven edits of a part are decided together.
		expect(cards.size).toBeGreaterThanOrEqual(23);
		expect([...cards.keys()]).toEqual(Array.from({ length: cards.size }, (_, i) => 'c' + i));
		expect((await reopened(base)).cards).toEqual(cards.toJSON());
	}, 40_000);

	const later = async () => { await sleep(20); return true; };
	it.each([
		['', {}],
		[' and the guard takes a moment', { guard: later }],
		[' and guard and validator decide', { guard: later, validate: () => true }]
	])('still arrive when the view closes on the way%s', async (_name, options) => {
		const base = declare({ maxDocumentBytes: 4 << 20, ...options });
		// Keeps the document open.
		const other = await mount(base, base + '#2');
		const view = await mount(base), body = view.text('body');
		let updates = 0;
		lossy.link.outbound = (data, send) => {
			if (data.length > 100_000 || data.byteLength > 100_000) updates++;
			send();
			// A click right after the second part.
			if (updates === 2) { updates++; view.destroy(); }
		};
		conn.simulateOffline();
		await until(() => !view.synced, 'the connection to break');
		for (let i = 0; i < 10; i++) body.insert(body.length, letters(i, 100_000));
		const typed = body.toString();
		conn.resumeOnline();
		await until(() => updates > 2, 'the second part');
		await saved(base, other, { cards: {}, order: [], body: typed });
	}, 40_000);
});

describe.runIf(cuts)('one edit that is too large for an update', () => {
	it('goes up in parts, with what is typed meanwhile behind it', async () => {
		const base = declare({ validate: () => true });
		const view = await mount(base), body = view.text('body');
		const paste = 'a' + '\u{1f600}'.repeat(100_000) + letters(1, 200_000);
		body.insert(0, 'before ');
		body.insert(7, paste);
		expect(view.synced).toBe(true);
		expect(view.degraded).toBe(true);
		for (let i = 0; i < 5; i++) {
			body.insert(body.length, ' word ' + i);
			await sleep(2);
		}
		await saved(base, view, { cards: {}, order: [], body: 'before ' + paste + ' word 0 word 1 word 2 word 3 word 4' });
	}, 40_000);

	it('is refused as a whole when the document has no room for it, and nothing before it is lost', async () => {
		const store = memoryStore();
		const base = declare({ admissionStore: store });
		const view = await mount(base), body = view.text('body');
		store.down = true;
		for (let i = 0; i < 4; i++) view.map('cards').set('c' + i, letters(i, 100_000));
		await until(() => view.degraded, 'the store to fail');
		body.insert(0, letters(5, 800_000));
		store.down = false;
		await until(() => view.lastRefusal !== null && view.synced && !view.degraded, 'the refusal', 20_000);
		expect(view.lastRefusal).toMatchObject({ code: 'UPDATE_TOO_LARGE', params: { limit: 262144 } });
		expect(view.map('cards').size).toBe(4);
		expect(body.toString()).toBe('');
		expect(await reopened(base)).toEqual(mine(view));
	}, 40_000);

	it('is refused alone when one value of it cannot be cut', async () => {
		const base = declare();
		const view = await mount(base), cards = view.map('cards');
		conn.simulateOffline();
		await until(() => !view.synced, 'the connection to break');
		for (let i = 0; i < 4; i++) cards.set('c' + i, letters(i, 100_000));
		view.transact(() => { view.array('order').push('large'); cards.set('large', letters(4, 300_000)); });
		conn.resumeOnline();
		await until(() => view.lastRefusal !== null && view.synced, 'the refusal');
		expect(view.lastRefusal.code).toBe('UPDATE_TOO_LARGE');
		expect(view.lastRefusal.params.actual).toBeLessThan(301_000);
		expect([...cards.keys()]).toEqual(['c0', 'c1', 'c2', 'c3']);
		expect(view.array('order').length).toBe(0);
		expect(await reopened(base)).toEqual(mine(view));
	}, 40_000);
});

it.each(['a validator', 'a guard that takes a moment'])('answers a sync only when the edits that the mount sent before are decided, with %s', async (kind) => {
	let guards = 0;
	const base = declare(kind === 'a validator' ? { validate: () => { busy(25); } } : {
		// Each sync asks twice. The twelve edits between the two take longer.
		guard: () => { const slow = ++guards > 2 && guards < 15; return sleep(slow ? 100 : 5).then(() => true); }
	});
	const ws = new lossy.Native(server.wsUrl);
	cleanups.push(() => ws.close());
	const replies = new Map();
	ws.addEventListener('message', ({ data }) => {
		if (typeof data !== 'string') return;
		const message = JSON.parse(data);
		if (message.topic === '__rpc') replies.set(message.event, message.data);
	});
	await new Promise((done) => ws.addEventListener('open', done, { once: true }));
	const sync = async (id) => {
		ws.send(JSON.stringify({ rpc: base + '/__doc/sync', id, args: [[0], 7] }));
		await until(() => replies.has(id), 'a sync answer');
		return Y.decodeStateVector(Buffer.from(replies.get(id).data.sv, 'base64'));
	};
	await sync('open');
	const doc = new Y.Doc();
	doc.on('update', (update) => ws.send(JSON.stringify({ rpc: base + '/__doc/update', args: [Array.from(update), 7] })));
	// Each of them takes a turn of the server.
	for (let i = 0; i < 12; i++) doc.getText('body').insert(0, 'x');
	expect((await sync('after')).get(doc.clientID)).toBe(12);
}, 20_000);

describe.runIf(cuts)('a document that takes long to build from one update', () => {
	/**
	 * 3,000 visitors of a guestbook, each with an entry in front of the first one
	 * it sees. Four in ten do not see the last one or two.
	 */
	function guestbook() {
		let seed = 4242;
		const random = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
		const replicas = [0, 1, 2].map((behind) => ({ behind, doc: new Y.Doc(), waiting: [] }));
		for (let visitor = 0; visitor < 3000; visitor++) {
			const own = replicas[random(100) < 43 ? 1 + random(2) : 0];
			while (own.waiting.length > own.behind) Y.applyUpdate(own.doc, own.waiting.shift());
			own.doc.clientID = 1000 + visitor * 7919 % 100003;
			own.doc.once('update', (update) => { for (const replica of replicas) if (replica !== own) replica.waiting.push(update); });
			own.doc.getArray('order').insert(0, [visitor]);
		}
		const [{ doc, waiting }] = replicas;
		for (const update of waiting) Y.applyUpdate(doc, update);
		return doc;
	}

	const add = Set.prototype.add;
	/** How many items Yjs compares meanwhile. It puts each of them into two sets. */
	async function compared(run) {
		let items = 0;
		Set.prototype.add = function (value) { if (value instanceof Y.Item) items++; return add.call(this, value); };
		try { await run(); } finally { Set.prototype.add = add; }
		return items / 2;
	}

	it.each([['one answer', 0], ['several answers', 700_000]])('opens in pieces from %s and takes further edits', async (_name, filler) => {
		const book = guestbook();
		if (filler > 0) book.getText('body').insert(0, 'x'.repeat(filler));
		const snapshot = Y.encodeStateAsUpdate(book);
		const asOne = await compared(() => Y.applyUpdate(new Y.Doc(), snapshot));
		expect(asOne).toBeGreaterThan(1_000_000);
		const base = declare({ persist: { load: () => snapshot } });
		let view;
		// For the server that loads the document and the page that opens it.
		expect(await compared(async () => { view = await mount(base); })).toBeLessThan(asOne / 10);
		expect(mine(view)).toEqual(read(book));
		view.array('order').insert(0, 'mine');
		view.text('body').insert(0, 'typed ');
		await saved(base, view);
	}, 40_000);

	const stores = [
		['persist', (snapshot) => ({ persist: { load: () => snapshot } })],
		['admissionStore', (snapshot) => {
			const store = memoryStore();
			store.log.push({ revision: 'first.1', update: snapshot });
			return { admissionStore: store };
		}]
	];
	it.each(stores)('comes to a validator in pieces too, with %s', async (_name, stored) => {
		const book = guestbook(), snapshot = Y.encodeStateAsUpdate(book);
		const asOne = await compared(() => Y.applyUpdate(new Y.Doc(), snapshot));
		/** What the validator got, as bytes. */
		const checked = [];
		const base = declare({
			...stored(snapshot),
			validate(_ctx, doc) {
				expect([doc.gc, doc.store.pendingStructs, doc.store.pendingDs]).toEqual([true, null, null]);
				checked.push(Buffer.from(Y.encodeStateAsUpdate(doc)));
				return !doc.getMap('cards').has('refused');
			}
		});
		let view;
		expect(await compared(async () => {
			view = await mount(base);
			const cards = view.map('cards');
			cards.set('first', 1);
			await until(() => checked.at(-1)?.includes('first'), 'the first edit to be checked');
			// A refused edit spoils the copies, so the next one needs new ones.
			for (let i = 1; i <= 3; i++) {
				view.map('cards').set('refused', i);
				await until(() => view.lastRefusal !== null && view.synced && !view.map('cards').has('refused'), 'the refusal');
				view.map('cards').set('after ' + i, i);
				await until(() => checked.at(-1).includes('after ' + i), 'the next edit to be checked');
			}
		})).toBeLessThan(asOne / 2);
		// Each time it was the whole document, the same bytes as from one update.
		const loaded = new Y.Doc();
		Y.applyUpdate(loaded, snapshot);
		if (_name === 'persist') expect(checked[0].equals(Y.encodeStateAsUpdate(loaded))).toBe(true);
		const last = new Y.Doc(), again = new Y.Doc();
		Y.applyUpdate(last, checked.at(-1));
		Y.applyUpdate(again, Y.encodeStateAsUpdate(last));
		expect(checked.at(-1).equals(Y.encodeStateAsUpdate(again))).toBe(true);
		expect(read(last).order).toEqual(book.getArray('order').toArray());
		expect(await reopened(base)).toEqual(read(last));
		expect(read(last).cards).toEqual({ first: 1, 'after 1': 1, 'after 2': 2, 'after 3': 3 });
	}, 60_000);

	it('comes to a validator as one update when the adapter has another copy of yjs', async () => {
		const book = guestbook(), snapshot = Y.encodeStateAsUpdate(book);
		const [codec, replica] = await Promise.all(['', '/replica'].map((entry) => import('svelte-adapter-uws/plugins/crdt' + entry)));
		// What the adapter does with a document of another copy, before it changes anything.
		const applySyncAnswer = vi.fn(() => { throw new TypeError('crdt: applySyncAnswer needs a Y.Doc of the yjs that svelte-adapter-uws uses'); });
		const checked = [];
		_setCrdtRuntime({ ...codec, ...replica, documentBudget: true, applySyncAnswer });
		try {
			const view = await mount(declare({ persist: { load: () => snapshot }, validate: (_ctx, doc) => { checked.push(read(doc)); } }));
			expect(mine(view)).toEqual(read(book));
		} finally { _setCrdtRuntime(null); }
		expect(applySyncAnswer).toHaveBeenCalledOnce();
		expect(checked).toEqual([read(book)]);
	}, 40_000);
});
