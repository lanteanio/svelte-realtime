// Document work that takes long, on a real server with real connections. The
// authority is the adapter's own, and each edit, answer or load also keeps the
// thread busy for a fixed time, so that a fast machine sees the same as a slow one.

import * as Y from 'yjs';
import { live, realtime, __register, _prepareHmr, _resetCrdt, _setCrdtRuntime } from '../src/server.js';
import { _purgeCrdtDocs } from '../src/server/crdt.js';
import { _waitingDocBytes, docWorkWaits, expectDocWork, queueDocWork } from '../src/server/doc-turns.js';

// Run the same suite under Bun with its own server and event loop.
const bun = !!process.versions.bun;
const { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } = bun ? await import('bun:test') : await import('vitest');
const { createTestServer } = bun ? await import('svelte-adapter-bunserve/testing') : await import('svelte-adapter-uws/testing');
const replica = bun ? await import('svelte-adapter-bunserve/plugins/crdt/replica') : await import('svelte-adapter-uws/plugins/crdt/replica');
const codec = bun ? await import('svelte-adapter-bunserve/plugins/crdt') : await import('svelte-adapter-uws/plugins/crdt');

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const busy = (ms) => { for (const end = performance.now() + ms; performance.now() < end;); };
async function until(check, what, timeoutMs = 15_000) {
	const end = Date.now() + timeoutMs;
	while (!await check()) {
		if (Date.now() >= end) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

/** What the thread is busy for with each piece of work, and how many there were. */
const cost = { edit: 0, sync: 0, load: 0 };
const count = { edit: 0, sync: 0, load: 0 };
function work(kind) {
	count[kind]++;
	if (cost[kind] > 0) busy(cost[kind]);
}

const runtime = {
	createCrdtAuthority(options) {
		const { persist } = options;
		const authority = replica.createCrdtAuthority({
			...options,
			// The document is built as soon as its bytes are there.
			persist: persist && { ...persist, async load(...args) { const bytes = await persist.load(...args); if (bytes) work('load'); return bytes; } }
		});
		const slow = (name) => typeof authority[name] === 'function' && {
			[name](...args) { work('sync'); return authority[name](...args); }
		};
		return {
			...authority,
			...(slow('answerSync') || slow('diff')),
			admitUpdate(...args) { work('edit'); return authority.admitUpdate(...args); }
		};
	},
	normalizeCrdtAccess: replica.normalizeCrdtAccess,
	createCrdtWireCodec: codec.createCrdtWireCodec,
	CRDT_TOPIC_PREFIX: codec.CRDT_TOPIC_PREFIX,
	documentBudget: replica.features?.documentBudget === true,
	samePositionInsertLimit: replica.features?.samePositionInsertLimit === true,
	CrdtAuthorityError: replica.CrdtAuthorityError
};

let server, docs = 0;
const sockets = [];

beforeAll(async () => {
	_setCrdtRuntime(runtime);
	__register('turns/ping', live(async () => 1));
	server = await createTestServer({ handler: realtime() });
});
beforeEach(() => { for (const kind in cost) cost[kind] = count[kind] = 0; });
afterEach(async () => {
	for (const ws of sockets.splice(0)) ws.close();
	await sleep(20);
	// Whatever a test did, nothing stays counted that no longer waits.
	try { await until(() => _waitingDocBytes() === 0, 'an empty line, still counted: ' + _waitingDocBytes(), 3000); }
	finally { _resetCrdt(); }
});
afterAll(async () => {
	await server?.close();
	_setCrdtRuntime(null);
	_prepareHmr();
});

/** Declare a document and return the path of its handlers. The declarations of earlier tests are gone. */
function declare(options = {}) {
	const path = 'turns/doc' + ++docs, topic = 'turns' + docs;
	const doc = live.doc({ topic: (ctx, room) => topic + ':' + room, topicArgs: 1, guard: () => true, ...options });
	__register(path + '/__doc/sync', doc.__docSync);
	__register(path + '/__doc/update', doc.__docUpdate);
	__register(path + '/__doc/close', doc.__docClose);
	return path;
}

async function open() {
	const ws = new WebSocket(server.wsUrl);
	sockets.push(ws);
	const calls = new Map();
	let id = 0;
	const self = {
		ws, notices: [], updates: [],
		call(rpc, ...args) {
			return new Promise((done) => {
				calls.set('c' + ++id, done);
				ws.send(JSON.stringify({ rpc, id: 'c' + id, args }));
			});
		},
		send(rpc, ...args) { ws.send(JSON.stringify({ rpc, args })); }
	};
	ws.addEventListener('message', ({ data }) => {
		if (typeof data !== 'string') return;
		const message = JSON.parse(data);
		if (message.topic === '__rpc') { calls.get(message.event)?.(message.data); calls.delete(message.event); }
		else if (message.topic === '__realtime') self.notices.push([message.event, message.data.code]);
		else if (message.event === 'crdt') self.updates.push(Uint8Array.from(message.data.bytes));
	});
	await new Promise((done, failed) => { ws.addEventListener('open', done); ws.addEventListener('error', failed); });
	return self;
}

/** A connection with a document open. `edit` changes its copy, `flush` sends every change as an update of its own. */
async function editor(path, room = 'a', mount = 1) {
	const conn = await open();
	const doc = new Y.Doc();
	const answer = await conn.call(path + '/__doc/sync', room, [0], mount);
	expect(answer).toMatchObject({ ok: true });
	Y.applyUpdate(doc, new Uint8Array(Buffer.from(answer.data.diff, 'base64')), 'server');
	const made = [];
	doc.on('update', (bytes, origin) => { if (origin !== 'server') made.push(bytes); });
	return {
		...conn, doc, made, list: doc.getArray('list'),
		flush() { for (const bytes of made.splice(0)) conn.send(path + '/__doc/update', room, Array.from(bytes), mount); }
	};
}

/** What the server holds, read by somebody new. */
async function stored(path, room = 'a') {
	const reader = await editor(path, room);
	reader.ws.close();
	return reader.doc;
}

/** Let a connection use up its time, so that what it sends next waits for a while. */
async function exhaust(one, path) {
	cost.edit = 120;
	for (let i = 0; i < 2; i++) {
		one.doc.getMap('before').set('n', i);
		expect(await one.call(path + '/__doc/update', 'a', Array.from(one.made.pop()), 1)).toMatchObject({ ok: true });
	}
	cost.edit = 15;
	count.edit = 0;
}

/** The longest time without an answer for a visitor who calls something trivial, until `stop` is called. */
async function visit() {
	const visitor = await open();
	const waits = [];
	let going = true;
	const done = (async () => {
		// Counted from the last answer. The visitor lives on the same thread and could
		// not ask while that is busy.
		for (let last = performance.now(); going;) {
			await visitor.call('turns/ping');
			const now = performance.now();
			waits.push(now - last);
			last = now;
			await sleep(2);
		}
	})();
	await sleep(20);
	waits.length = 0;
	return async () => { going = false; await done; return Math.max(...waits); };
}

describe('document work that takes long', () => {
	it('lets others through while one connection sends many edits, and applies all of them in order', async () => {
		const path = declare();
		const one = await editor(path), other = await editor(path);
		// Some servers deliver one frame per turn. At 18 ms per edit, even
		// with the allowance and recovery, a dozen back-to-back edits use
		// up the 200 ms budget. Leave room for the merged update below.
		cost.edit = 18;
		const stop = await visit();
		for (let i = 0; i < 100; i++) one.list.push([i]);
		one.flush();
		await until(async () => (await stored(path)).getArray('list').length === 100, 'the last edit');
		const slowest = await stop();
		// One after the other they take 1,800 ms.
		expect(slowest).toBeLessThan(300);
		expect(count.edit).toBeLessThan(15);
		const seen = new Y.Doc();
		for (const bytes of other.updates) Y.applyUpdate(seen, bytes);
		expect(seen.getArray('list').toArray()).toEqual(one.list.toArray());
		expect(one.notices).toEqual([]);
	});

	it('lets others through while ten connections do', async () => {
		const path = declare();
		const all = [];
		for (let i = 0; i < 10; i++) all.push(await editor(path));
		cost.edit = 40;
		const stop = await visit();
		for (const one of all) { for (let i = 0; i < 20; i++) one.list.push([i]); one.flush(); }
		await until(async () => (await stored(path)).getArray('list').length === 200, 'the last edit');
		// One update for each connection takes 400 ms together, one for each edit 8,000 ms.
		expect(await stop()).toBeLessThan(300);
	});

	it('lets others through while one connection asks for the document again and again', async () => {
		const path = declare();
		const one = await editor(path);
		cost.sync = 25;
		const stop = await visit();
		const answers = [];
		for (let i = 0; i < 30; i++) answers.push(one.call(path + '/__doc/sync', 'a', [0], 1));
		const refused = (await Promise.all(answers)).filter(({ ok }) => !ok);
		expect(await stop()).toBeLessThan(300);
		// Those that wait hold permits that others need, so only a few may. The client asks again.
		expect(refused.length).toBeGreaterThan(0);
		expect(refused.length).toBeLessThan(25);
		expect(new Set(refused.map(({ code }) => code))).toEqual(new Set(['OVERLOADED']));
		expect(await one.call(path + '/__doc/sync', 'a', [0], 1)).toMatchObject({ ok: true });
	});

	it('lets others through while many documents are opened at once', async () => {
		const filled = new Y.Doc();
		filled.getMap('m').set('text', 'x'.repeat(300_000));
		const bytes = Y.encodeStateAsUpdate(filled);
		// The store answers all of them in the same moment.
		const answered = sleep(100).then(() => bytes);
		const path = declare({ persist: { load: () => answered, store: async () => {} } });
		const readers = [];
		for (let i = 0; i < 14; i++) readers.push(await open());
		cost.load = 50;
		const stop = await visit();
		const answers = await Promise.all(readers.map((reader, i) => reader.call(path + '/__doc/sync', 'room' + i, [0], 1)));
		expect(answers.every(({ ok }) => ok)).toBe(true);
		expect(count.load).toBe(14);
		// One after the other they take 700 ms.
		expect(await stop()).toBeLessThan(350);
	});

	it('does not hold up the edits of others', async () => {
		const path = declare();
		const typist = await editor(path, 'b'), reader = await editor(path, 'b'), others = [];
		for (let i = 0; i < 20; i++) others.push(await editor(path));
		const waits = [];
		cost.sync = 40;
		let going = true;
		const calls = others.map(async (one) => { while (going) await one.call(path + '/__doc/sync', 'a', [0], 1); });
		for (let i = 0; i < 15; i++) {
			const sent = performance.now();
			typist.list.push([i]);
			typist.flush();
			await until(() => reader.updates.length > i, 'the edit of somebody else');
			waits.push(performance.now() - sent);
			await sleep(20);
		}
		going = false;
		// Finish the pending calls before teardown resets the document queue.
		await Promise.all(calls);
		// One answer for each of them takes 800 ms together.
		expect(Math.max(...waits)).toBeLessThan(500);
	});

	it('refuses only the edit that is refused', async () => {
		const path = declare({ maxDocumentBytes: 8192 });
		const one = await editor(path);
		one.doc.getMap('first').set('text', 'x'.repeat(5000));
		one.flush();
		cost.edit = 15;
		for (let i = 0; i < 40; i++) {
			if (i === 25) one.doc.getMap('large').set('text', 'x'.repeat(5000));
			else one.list.push([i]);
		}
		one.flush();
		await until(() => one.notices.length > 0, 'the refusal');
		await one.call('turns/ping');
		expect(new Set(one.notices.map(String))).toEqual(new Set(['document-refusal,DOCUMENT_TOO_LARGE']));
		// What the page sent behind it builds on an edit that does not exist.
		const kept = await stored(path);
		expect(kept.getArray('list').toArray()).toEqual(Array.from({ length: 25 }, (_, i) => i));
		expect(kept.getMap('large').size).toBe(0);
	});

	it('applies what waits when the connection closes', async () => {
		const saved = [];
		const path = declare({ persist: { load: async () => null, store: async (topic, bytes) => { saved.push(bytes); } } });
		const one = await editor(path);
		await exhaust(one, path);
		for (let i = 0; i < 40; i++) one.list.push([i]);
		one.flush();
		await one.call('turns/ping');
		expect(count.edit).toBe(0);
		one.ws.close();
		await until(() => saved.length > 0, 'the save');
		const doc = new Y.Doc();
		Y.applyUpdate(doc, saved.at(-1));
		expect(doc.getArray('list').length).toBe(40);
	});

	it('applies what waits before the page leaves the document and opens it again', async () => {
		let saved = null;
		const path = declare({ persist: { load: async () => saved, store: async (topic, bytes) => { saved = bytes; } } });
		const one = await editor(path);
		await exhaust(one, path);
		for (let i = 0; i < 40; i++) one.list.push([i]);
		one.flush();
		one.send(path + '/__doc/close', 'a', 1);
		const answer = await one.call(path + '/__doc/sync', 'a', [0], 2);
		const doc = new Y.Doc();
		Y.applyUpdate(doc, new Uint8Array(Buffer.from(answer.data.diff, 'base64')));
		expect(doc.getArray('list').length).toBe(40);
	});

	it('asks the guard again after a sync has waited', async () => {
		let asked = 0, limit = Infinity;
		const path = declare({ guard: () => asked++ < limit });
		const one = await editor(path);
		cost.edit = 15;
		for (let i = 0; i < 40; i++) one.list.push([i]);
		// Once for each edit, and twice for the sync before it waits.
		limit = asked + 42;
		one.flush();
		expect(await one.call(path + '/__doc/sync', 'a', [0], 1)).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
	});

	it('lets a slow guard hold up only the connection it is asked for', async () => {
		let slow = false;
		const path = declare({ guard: async () => { if (slow) await sleep(150); return true; } });
		const one = await editor(path), other = await editor(path);
		cost.edit = 30;
		for (const who of [one, other]) { for (let i = 0; i < 6; i++) { who.list.push([i]); who.flush(); await sleep(5); } }
		slow = true;
		const answers = [];
		for (const who of [one, other]) for (let i = 0; i < 4; i++) answers.push(who.call(path + '/__doc/sync', 'a', [0], 1));
		expect((await Promise.all(answers)).every(({ ok }) => ok)).toBe(true);
	});

	it('drops what waits for a document that is erased meanwhile', async () => {
		const path = declare();
		const one = await editor(path);
		await exhaust(one, path);
		for (let i = 0; i < 40; i++) one.list.push([i]);
		one.flush();
		await one.call('turns/ping');
		await _purgeCrdtDocs(['turns' + docs + ':a']);
		await sleep(500);
		expect(count.edit).toBe(0);
		expect((await stored(path)).getArray('list').length).toBe(0);
	});

	it('asks for a sync when more waits than it keeps, and loses nothing', async () => {
		const path = declare({ maxDocumentBytes: 8 * 1024 * 1024 });
		const one = await editor(path);
		cost.edit = 40;
		for (let i = 0; i < 600; i++) one.list.push([i + 'x'.repeat(6000)]);
		const edits = [...one.made];
		one.flush();
		await one.call('turns/ping');
		expect(one.notices).toEqual([['document-resync', 'OVERLOADED']]);
		// The page asks what is missing, which is answered after all that waits, and sends it.
		cost.edit = 0;
		expect(await one.call(path + '/__doc/sync', 'a', Array.from(Y.encodeStateVector(one.doc)), 1)).toMatchObject({ ok: true });
		for (const bytes of edits) expect(await one.call(path + '/__doc/update', 'a', Array.from(bytes), 1)).toMatchObject({ ok: true });
		const kept = new Y.Doc();
		const reader = await open();
		const answer = await reader.call(path + '/__doc/sync', 'a', [0], 1);
		const parts = [answer.data.diff];
		for (let part = 1; part < answer.data.sync.parts; part++) {
			parts.push((await reader.call(path + '/__doc/sync', 'a', [0], 1, { token: answer.data.sync.token, part })).data.diff);
		}
		Y.applyUpdate(kept, new Uint8Array(Buffer.concat(parts.map((part) => Buffer.from(part, 'base64')))));
		expect(kept.getArray('list').toArray()).toEqual(one.list.toArray());
	}, 20_000);

	it('keeps to its limit for all connections together, and still takes a small edit of somebody new', async () => {
		let applied = 0;
		const put = (owner, bytes) => queueDocWork(owner, { mount: owner, mountId: 1, bytes: new Uint8Array(bytes), limit: bytes, apply: () => { applied++; return true; }, settle() {} });
		expectDocWork(1e9);
		const people = Array.from({ length: 80 }, () => ({}));
		const taken = people.filter((one) => put(one, 1_000_000));
		expect(taken).toHaveLength(67);
		expect(put(taken[0], 100)).toBe(true);
		expect(put(taken[1], 1_000_000)).toBe(false);
		expect(put({}, 60_000)).toBe(true);
		await until(() => applied === 69, 'the edits');
	});

	it('holds edits that arrive as numbers as bytes while they wait, and refuses what is not bytes', async () => {
		const path = declare();
		const one = await editor(path);
		expect(await one.call(path + '/__doc/sync', 'a', [0], 2)).toMatchObject({ ok: true });
		await exhaust(one, path);
		const other = new Y.Doc();
		other.getArray('list').push(['never']);
		for (let i = 0; i < 10; i++) one.list.push([i]);
		one.flush();
		// Cut to bytes these would be an update that can be applied.
		one.send(path + '/__doc/update', 'a', Array.from(Y.encodeStateAsUpdate(other), (byte) => byte + 256), 2);
		one.list.push([10]);
		one.flush();
		await until(() => one.notices.length > 0, 'the refusal');
		await until(async () => (await stored(path)).getArray('list').length === 11, 'the last edit');
		expect(one.notices).toEqual([['document-refusal', 'MALFORMED_UPDATE']]);
		expect((await stored(path)).getArray('list').toArray()).toEqual(one.list.toArray());

		expectDocWork(1e9);
		let applied = false;
		const edit = { mount: one, mountId: 1, bytes: [0, 7, 255], limit: 10, apply: () => applied = true, settle() {} };
		expect(queueDocWork({}, edit)).toBe(true);
		expect(edit.bytes).toBeInstanceOf(Uint8Array);
		expect(Array.from(edit.bytes)).toEqual([0, 7, 255]);
		await until(() => applied, 'the edit');
	});

	it('takes off what it counted, however an edit leaves the line', async () => {
		const owner = {}, left = [];
		const put = (bytes, apply) => {
			const edit = { mount: owner, mountId: left.length, bytes, limit: 1e6, apply, settle: (error) => { left.push(error); } };
			expect(queueDocWork(owner, edit)).toBe(true);
		};
		expectDocWork(1e9);
		put([1, 2, 3], () => true);
		put(new Array(5000).fill(256), () => { throw new Error('refused'); });
		put(new Uint8Array(3000), () => { throw new Error('a fault in the work'); });
		// Together these are refused, and then one by one.
		put(new Uint8Array(100), (_bytes, alone) => alone);
		put([4, 256], (_bytes, alone) => alone);
		expect(_waitingDocBytes()).toBe(3 + 5000 + 3000 + 100 + 2 + 5 * 256);
		await until(() => left.length === 5, 'the edits');
		expect(_waitingDocBytes()).toBe(0);
		expect(docWorkWaits()).toBe(false);
	});

	it.each([[1008, false], [4401, false], [4403, false], [1000, true]])('after a close with %i an edit whose guard answers then is written: %s, also while other edits wait', async (code, written) => {
		let hold = false, answer;
		const path = declare({ guard: () => hold ? new Promise((done) => { answer = done; }) : true });
		await editor(path);
		const one = await editor(path);
		__register('turns/end', live(async (ctx) => { ctx.ws.end(code, ''); answer(true); }));
		await exhaust(one, path);
		hold = true;
		one.list.push(['guarded']);
		one.flush();
		await until(() => answer, 'the guard');
		hold = false;
		for (let i = 0; i < 3; i++) one.list.push([i]);
		one.flush();
		const closed = new Promise((done) => one.ws.addEventListener('close', done));
		one.send('turns/end');
		await closed;
		await until(() => _waitingDocBytes() === 0, 'the edits');
		await sleep(50);
		const seen = (await stored(path)).getArray('list').toArray();
		// What the guard had allowed before the close is written, as if it had not waited.
		expect(seen.includes('guarded')).toBe(written);
	});

	it('gives a connection that has to share the time nobody else needs, and only that', async () => {
		const path = declare();
		const one = await editor(path), others = [await open(), await open()];
		await exhaust(one, path);
		cost.edit = 0;
		cost.sync = 15;
		const syncs = async () => {
			const started = performance.now();
			const answers = await Promise.all(Array.from({ length: 12 }, () => one.call(path + '/__doc/sync', 'a', [0], 1)));
			expect(answers.every(({ ok }) => ok)).toBe(true);
			return performance.now() - started;
		};
		// 180 ms of work. With all the pauses it takes 720.
		const alone = await syncs();
		let going = true;
		const calls = others.map(async (other) => { while (going) await other.call('turns/ping'); });
		const shared = await syncs();
		going = false;
		await Promise.all(calls);
		expect(shared).toBeGreaterThan(550);
		// Compared with each other, because a busy machine makes both slower.
		expect(alone).toBeLessThan(0.75 * shared);
	});
});
