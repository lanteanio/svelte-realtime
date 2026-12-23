// After a whole-document erasure the copies in open pages must not come back:
// pages that are connected discard them at once, pages that were away when
// they sync again. Real server, real client connection and channel, the
// shipped document runes and the generated client.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileModule } from 'svelte/compiler';
import * as Y from 'yjs';
import { installLossyWebSocket } from './helpers/lossy-websocket.js';

const lossy = installLossyWebSocket();
const Lossy = globalThis.WebSocket;
/** Where the client connects next, so that a new server can take over. */
let address = null;
globalThis.WebSocket = class extends Lossy {
	constructor(url, protocols) { super(address ?? url, protocols); }
};

const { createTestServer } = await import('svelte-adapter-uws/testing');
const { connect } = await import('svelte-adapter-uws/client');
const { createCrdtChannel } = await import('svelte-adapter-uws/plugins/crdt/channel');
const { live, realtime, configureForget, __register, _prepareHmr, _resetCrdt } = await import('../src/server.js');
const { shareDocErasures } = await import('../src/server/doc-erasure.js');
const { __rpc, status } = await import('../src/client.js');
const { _generateClientStubs } = await import('../src/vite/codegen-client.js');

const dir = mkdtempSync(resolve(import.meta.dirname, '.doc-erasure-'));
const sleep = ms => new Promise(done => setTimeout(done, ms));
const ERASED = { code: 'UNAVAILABLE', message: 'Reopen the document after erasure' };

async function loadRunes() {
	mkdirSync(resolve(dir, 'client'));
	writeFileSync(resolve(dir, 'client/health.js'), 'export function _setCrdtDegraded() {}\n');
	const at = path => JSON.stringify(pathToFileURL(resolve(import.meta.dirname, path)).href);
	const { js } = compileModule(readFileSync(resolve(import.meta.dirname, '../src/client-doc.svelte.js'), 'utf8'), { filename: 'client-doc.svelte.js', generate: 'client' });
	const out = resolve(dir, 'client-doc.js');
	writeFileSync(out, js.code
		.replace("'svelte/reactivity'", at('../node_modules/svelte/src/reactivity/index-client.js'))
		.replace("'./client-runtime.js'", at('../src/client-runtime.js'))
		.replace("'./shared/doc-refusal.js'", at('../src/shared/doc-refusal.js')));
	return import(pathToFileURL(out).href);
}

/** The generated client of `export const notes = live.doc(...)`. */
function generatedClient(path) {
	const file = resolve(dir, 'notes.js');
	writeFileSync(file, "import { live } from 'svelte-realtime/server';\nexport const notes = live.doc({ topic: (ctx, id) => 'doc:' + id });\n");
	const code = _generateClientStubs(file, path, 'src/live', 0)
		.replace(/^(?:import |export \{).*;$/gm, '').replace(/^export const /gm, 'const ').replaceAll('import.meta.hot', 'undefined');
	return new Function('__rpc', 'status', '_acquireDoc', 'createCrdtChannel', code + '\nreturn notes;')(__rpc, status, runes._acquireDoc, createCrdtChannel);
}

let server, page, runes, count = 0;
const opened = [];

beforeAll(async () => {
	runes = await loadRunes();
	server = await createTestServer({ handler: realtime() });
	page = connect({ url: server.wsUrl });
});
afterEach(() => {
	lossy.link.inbound = null;
	lossy.link.sent.length = 0;
	for (const close of opened.splice(0)) close();
	runes._resetDocCache();
	_resetCrdt();
	configureForget(null);
	page.resumeOnline();
});
afterAll(async () => {
	page.close();
	await server.close();
	_prepareHmr();
	globalThis.WebSocket = lossy.Native;
	rmSync(dir, { recursive: true, force: true });
});

const text = (bytes) => {
	const doc = new Y.Doc();
	try {
		if (bytes?.length) Y.applyUpdate(doc, Uint8Array.from(bytes));
		return doc.getText('body').toString();
	} finally { doc.destroy(); }
};

/** Both ways to store a document, in a map that stands for the database. */
const stores = {
	persist: (stored) => ({ persist: { load: name => stored.get(name) ?? null, store: (name, bytes) => { stored.set(name, Uint8Array.from(bytes)); } } }),
	admissionStore: (stored) => {
		const revisions = new Map();
		return { admissionStore: {
			load: name => stored.has(name) ? { revision: revisions.get(name), updates: [stored.get(name)], complete: true } : null,
			commit(name, { expected, revision, snapshot }) {
				if ((stored.has(name) ? revisions.get(name) : null) !== expected) return false;
				revisions.set(name, revision);
				stored.set(name, snapshot());
				return true;
			}
		} };
	}
};

/** @param {keyof typeof stores} [kind] */
function setup(kind = 'persist', options = {}) {
	const prefix = 'erasure' + ++count, stored = new Map();
	const declare = () => {
		const notes = live.doc({
			topic: new Function('_ctx', 'id', `return '${prefix}:' + id`), guard: () => true,
			debounceWait: 10, debounceMaxWait: 20, snapshotEvery: 1, ...stores[kind](stored), ...options
		});
		for (const [name, fn] of [['sync', notes.__docSync], ['update', notes.__docUpdate], ['close', notes.__docClose]]) __register(`${prefix}/notes/__doc/${name}`, fn, prefix);
	};
	declare();
	const client = generatedClient(prefix);
	const topic = (id = 'd') => prefix + ':' + id;
	return {
		client, declare, topic,
		lose: (id) => stored.delete(topic(id)),
		stored: (id) => stored.get(topic(id)),
		/** The document in the page. */
		async open(id = 'd') {
			const doc = client.doc(id);
			opened.push(() => doc.destroy());
			const body = doc.text('body');
			await expect.poll(() => doc.synced).toBe(true);
			return { doc, get text() { return body.value; }, type: value => body.insert(body.length, value) };
		},
		/** What an app does: delete the stored copies, then erase. */
		async erase(...ids) {
			const names = (ids.length ? ids : ['d']).map(topic);
			for (const name of names) stored.delete(name);
			return live.forget('ann', { tenantId: null, cascade: { crdt: names } });
		},
		visit: (id = 'd', url = server.wsUrl) => visit(`${prefix}/notes/__doc/`, id, url)
	};
}

/** Somebody else, on a connection of their own that speaks the wire protocol. */
async function visit(base, id, url) {
	const ws = new lossy.Native(url);
	const frames = [], doc = new Y.Doc();
	let calls = 0;
	ws.addEventListener('message', ({ data }) => { if (typeof data === 'string') frames.push(JSON.parse(data)); });
	await new Promise((done, fail) => { ws.addEventListener('open', done, { once: true }); ws.addEventListener('error', fail, { once: true }); });
	opened.push(() => { ws.close(); doc.destroy(); });
	async function call(method, ...args) {
		const call = 'v' + ++calls;
		ws.send(JSON.stringify({ rpc: base + method, id: call, args: [id, ...args] }));
		const reply = () => frames.find(frame => frame.topic === '__rpc' && frame.event === call)?.data;
		await expect.poll(reply, { timeout: 8000 }).toBeDefined();
		return reply();
	}
	return {
		ws, doc, call,
		refusals: () => frames.filter(frame => frame.event === 'document-refusal').map(frame => frame.data),
		async sync(mount = 1, ...rest) {
			const reply = await call('sync', Array.from(Y.encodeStateVector(doc)), mount, ...rest);
			if (reply.ok) Y.applyUpdate(doc, Buffer.from(reply.data.diff, 'base64'));
			return reply;
		},
		/** Uploads all it has, as a page does after a sync. */
		type(value, mount = 1) {
			doc.getText('body').insert(doc.getText('body').length, value);
			return call('update', Array.from(Y.encodeStateAsUpdate(doc)), mount);
		},
		text: () => doc.getText('body').toString()
	};
}

/** Ann writes, the page of Bob shows it and it is stored. */
async function written(board, id) {
	const bob = await board.open(id), ann = await board.visit(id);
	await ann.sync();
	await ann.type('secret');
	await expect.poll(() => bob.text).toBe('secret');
	await expect.poll(() => text(board.stored(id))).toBe('secret');
	return { bob, ann };
}

/** Nothing of the old content is stored, and a new reader sees `value`. */
async function clean(board, value = '') {
	await sleep(80);
	expect(text(board.stored())).toBe(value);
	const reader = await board.visit();
	await reader.sync();
	expect(reader.text()).toBe(value);
}

async function offline(bob) {
	page.simulateOffline();
	await expect.poll(() => bob.doc.synced).toBe(false);
}
async function online(bob) {
	page.resumeOnline();
	await expect.poll(() => bob.doc.synced).toBe(true);
}

describe.each(/** @type {const} */ (['persist', 'admissionStore']))('an erased document with %s', (kind) => {
	it('leaves an open page at once and does not come back when it reconnects', async () => {
		const board = setup(kind);
		const { bob, ann } = await written(board);
		expect(await board.erase()).toMatchObject({ ok: true, surfaces: { crdtDocs: 1 } });
		await expect.poll(() => bob.text).toBe('');
		expect(ann.refusals()).toEqual([{ topic: board.topic(), mountId: 1, ...ERASED }]);
		await offline(bob);
		await online(bob);
		await clean(board);
		bob.type('new');
		await expect.poll(() => text(board.stored())).toBe('new');
	});

	it.each(['open', 'closed'])('is refused from a page that was offline, the document %s on the server', async (state) => {
		const board = setup(kind);
		const { bob, ann } = await written(board);
		await offline(bob);
		bob.type(' and mine');
		if (state === 'closed') { ann.ws.close(); await sleep(60); }
		await board.erase();
		await online(bob);
		await expect.poll(() => bob.text).toBe('');
		await clean(board);
		// What the page writes offline from now on arrives.
		await offline(bob);
		bob.type('new');
		await online(bob);
		await expect.poll(() => text(board.stored())).toBe('new');
	});
});

it('does not come back after a restart through a page that was open at the erasure', async () => {
	const board = setup();
	const { bob } = await written(board);
	await board.erase();
	await expect.poll(() => bob.text).toBe('');
	page.simulateOffline();
	await server.close();
	_resetCrdt();
	server = await createTestServer({ handler: realtime() });
	address = server.wsUrl;
	board.declare();
	await online(bob);
	await clean(board);
});

it('is refused again after each further erasure, and other documents keep offline edits', async () => {
	const board = setup();
	const { bob } = await written(board);
	const { bob: other } = await written(board, 'other');
	await board.erase();
	await expect.poll(() => bob.text).toBe('');
	bob.type('second');
	await expect.poll(() => text(board.stored())).toBe('second');
	await offline(bob);
	other.type(' offline');
	await board.erase();
	await online(bob);
	await expect.poll(() => bob.text).toBe('');
	await expect.poll(() => text(board.stored('other'))).toBe('secret offline');
	expect(other.text).toBe('secret offline');
	await clean(board);
});

/** Lose the refusal the server sends at the erasure. */
function loseRefusal() {
	const lost = Promise.withResolvers();
	lossy.link.inbound = (event, deliver) => {
		if (typeof event.data === 'string' && event.data.includes('document-refusal')) { lossy.link.inbound = null; lost.resolve(); }
		else deliver();
	};
	return lost.promise;
}

it('leaves a page that missed the notice when it syncs, without a retry loop', async () => {
	const board = setup();
	const { bob } = await written(board);
	const lost = loseRefusal();
	await board.erase();
	await lost;
	expect(bob.text).toBe('secret');
	const syncs = () => lossy.link.sent.filter(frame => frame.rpc?.endsWith('/sync')).length;
	const before = syncs();
	bob.doc.resync();
	await expect.poll(() => bob.text).toBe('');
	await expect.poll(() => bob.doc.synced).toBe(true);
	await sleep(1200);
	expect(syncs()).toBe(before + 2);
	await clean(board);
});

it('leaves a page that missed the notice when it writes, also over the binary lane', async () => {
	const board = setup();
	let bound = false;
	lossy.link.inbound = (event, deliver) => {
		if (typeof event.data === 'string' && event.data.includes('"ingress-bound"')) bound = true;
		deliver();
	};
	const { bob } = await written(board);
	await expect.poll(() => bound).toBe(true);
	const lost = loseRefusal();
	await board.erase();
	await lost;
	bob.type(' and mine');
	await expect.poll(() => bob.text).toBe('');
	expect(lossy.link.sent.filter(frame => frame.rpc?.endsWith('/update'))).toEqual([]);
	await clean(board);
});

describe('what a sync says about its last one', () => {
	it.each([
		['nothing, as an older build', []], ['no number', [null, 'later']], ['a list', [null, [Number.MAX_SAFE_INTEGER]]], ['a time before the erasure', [null, 1]]
	])('refuses a copy that brings %s', async (_name, rest) => {
		const board = setup();
		await written(board);
		await board.erase();
		const old = await board.visit();
		old.doc.getText('body').insert(0, 'secret');
		expect(await old.sync(7, ...rest)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
		expect(old.refusals()).toEqual([{ topic: board.topic(), mountId: 7, ...ERASED }]);
		expect(await old.type(' and mine', 7)).toMatchObject({ ok: true });
		await clean(board);
	});

	it('accepts an empty copy, a first sync and one after the erasure', async () => {
		const board = setup();
		await written(board);
		await board.erase();
		const old = await board.visit(), draft = await board.visit(), later = await board.visit();
		expect(await old.sync(7)).toMatchObject({ ok: true });
		draft.doc.getText('body').insert(0, 'draft');
		expect(await draft.sync(7, null, null)).toMatchObject({ ok: true });
		const { data } = await later.sync();
		later.ws.close();
		const again = await board.visit();
		again.doc.getText('body').insert(0, 'offline');
		expect(await again.sync(7, null, data.syncedAt)).toMatchObject({ ok: true });
		expect(await again.type('!', 7)).toMatchObject({ ok: true });
		await expect.poll(() => text(board.stored())).toBe('offline!');
	});
});

it('tells nobody about an erasure who may not open the document', async () => {
	const board = setup('persist', { guard: ctx => ctx.user?.id === 'ann' });
	await board.erase();
	const stranger = await board.visit();
	stranger.doc.getText('body').insert(0, 'x');
	const before = await stranger.sync(1, null, 1);
	expect(before).toMatchObject({ ok: false });
	expect(before.code).not.toBe('UNAVAILABLE');
	await stranger.type('y');
	expect(stranger.refusals()).toEqual([]);
});

it.each(['before', 'after'])('opens only after the erasure has deleted the stored copy, when it begins %s the sync', async (order) => {
	const board = setup();
	const { bob, ann } = await written(board);
	const deleting = Promise.withResolvers(), started = Promise.withResolvers();
	let deleted = false;
	const reader = await board.visit();
	const asked = Promise.withResolvers(), answer = Promise.withResolvers();
	let early;
	if (order === 'after') {
		bob.doc.destroy();
		ann.ws.close();
		await sleep(100);
		shareDocErasures({ markErased: async () => true, erasure: () => { asked.resolve(); return answer.promise; } });
		early = reader.sync();
		await asked.promise;
	}
	configureForget({ store: { async purgeUser() { started.resolve(); await deleting.promise; deleted = true; return 1; } } });
	const erased = live.forget('ann', { tenantId: null, cascade: { crdt: [board.topic()] } });
	await started.promise;
	answer.resolve(null);
	let answered = false;
	const synced = (early ?? reader.sync()).then((reply) => { answered = true; return reply; });
	await sleep(100);
	expect({ answered, deleted }).toEqual({ answered: false, deleted: false });
	deleting.resolve();
	expect(await synced).toMatchObject({ ok: true });
	expect(deleted).toBe(true);
	await erased;
	if (order === 'before') await expect.poll(() => bob.doc.synced).toBe(true);
});

it('keeps what was typed into a large document that is erased while it loads', async () => {
	const board = setup('persist', { maxDocumentBytes: 4_000_000 });
	const ann = await board.visit();
	await ann.sync();
	for (let i = 0; i < 45; i++) {
		const before = Y.encodeStateVector(ann.doc);
		ann.doc.getText('body').insert(0, 'x'.repeat(30_000));
		await ann.call('update', Array.from(Y.encodeStateAsUpdate(ann.doc, before)), 1);
	}
	await expect.poll(() => text(board.stored()).length).toBe(1_350_000);
	const loading = Promise.withResolvers(), erased = Promise.withResolvers();
	lossy.link.inbound = (event, deliver) => {
		if (typeof event.data !== 'string' || !event.data.includes('"part":1')) return deliver();
		lossy.link.inbound = null;
		loading.resolve();
		void erased.promise.then(() => deliver({ data: event.data.replace('"part":1', '"part":9') }));
	};
	const doc = board.client.doc('d');
	opened.push(() => doc.destroy());
	const body = doc.text('body');
	body.insert(0, 'draft');
	await loading.promise;
	await board.erase();
	erased.resolve();
	await expect.poll(() => doc.synced, { timeout: 5000 }).toBe(true);
	expect(body.value).toBe('draft');
	await expect.poll(() => text(board.stored())).toBe('draft');
}, 20_000);

it('also leaves an idle page whose document the store has lost before', async () => {
	const board = setup('admissionStore');
	const { bob, ann } = await written(board);
	board.lose();
	await ann.type(' and more');
	await sleep(200);
	expect({ text: bob.text, stored: board.stored() }).toEqual({ text: 'secret', stored: undefined });
	await board.erase();
	await expect.poll(() => bob.text).toBe('');
	await clean(board);
});

it('leaves the copy in a page alone when only the store lost the document', async () => {
	const board = setup('admissionStore');
	const { bob } = await written(board);
	board.lose();
	bob.type(' and');
	await sleep(300);
	bob.type(' mine');
	await sleep(1500);
	expect({ text: bob.text, refusal: bob.doc.lastRefusal, stored: board.stored() }).toEqual({ text: 'secret and mine', refusal: null, stored: undefined });
	page.simulateOffline();
	await sleep(100);
	await online(bob);
	await expect.poll(() => text(board.stored())).toBe('secret and mine');
}, 20_000);
