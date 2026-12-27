// A shared document whose guard takes a moment: every edit is applied, or the
// page is told. Two views of one page can have different arguments that lead to
// the same topic. Real server, client connection, document channel and compiled
// document runes.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileModule } from 'svelte/compiler';
import * as Y from 'yjs';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { connect } from 'svelte-adapter-uws/client';
import { createCrdtChannel } from 'svelte-adapter-uws/plugins/crdt/channel';
import { live, realtime, __register, _prepareHmr, _resetCrdt } from '../src/server.js';
import { _crdtDecls } from '../src/server/crdt.js';
import { __rpc, status } from '../src/client.js';

const sources = resolve(import.meta.dirname, '../src');
const probes = resolve(import.meta.dirname, '__doc_async_guard_rune__');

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
async function until(check, what, timeoutMs = 4000) {
	const end = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() >= end) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

let server, conn, runes, docs = 0;
const views = [];

beforeAll(async () => {
	_resetCrdt();
	runes = await loadDocRunes();
	server = await createTestServer({ handler: realtime() });
	conn = connect({ url: server.wsUrl });
});
afterEach(async () => {
	for (const view of views.splice(0)) view.destroy();
	await sleep(50);
	_resetCrdt();
	_prepareHmr();
});
afterAll(async () => {
	conn?.close();
	await server?.close();
	_resetCrdt();
	_prepareHmr();
	rmSync(probes, { recursive: true, force: true });
});

/** A document whose topic is the same for `Plan` and `plan`, open in a view for each of them. */
async function open(guard, options = {}) {
	const path = 'views/doc' + ++docs, topic = 'views' + docs + '-';
	const doc = live.doc({ topic: (_ctx, room) => topic + room.toLowerCase(), topicArgs: 1, guard, ...options });
	const [sync, update, close] = [['sync', doc.__docSync], ['update', doc.__docUpdate], ['close', doc.__docClose]].map(([suffix, handler]) => {
		__register(path + '/__doc/' + suffix, live.public(handler));
		return __rpc(path + '/__doc/' + suffix);
	});
	const target = path + '/__doc/update';
	const view = (room) => {
		const opened = runes._acquireDoc(path + ':' + room, 'doc', (bindMount, sendUpdate, canSendBinaryUpdate, syncDoc) => {
			let mountId;
			return createCrdtChannel({ transport: {
				ingress: { path: target, room: [room] }, canSendBinaryUpdate,
				sendUpdate: (bytes) => sendUpdate(target, [room], bytes, mountId, (...args) => update.send(...args)),
				async sync(vector, id) {
					mountId = id;
					const reply = await syncDoc(vector, id, (...args) => sync(room, ...args));
					bindMount(reply?.topic, id, reply);
					return reply;
				},
				close: (id) => close.send(room, id)
			} });
		}, status);
		views.push(opened);
		return opened;
	};
	const writer = view('Plan'), other = view('plan');
	await until(() => writer.synced && other.synced, 'both views');
	return {
		writer, other,
		stored() {
			const copy = new Y.Doc();
			for (const { authority } of _crdtDecls.values()) {
				const bytes = authority.has(topic + 'plan') && authority.diff(topic + 'plan', null);
				if (bytes) Y.applyUpdate(copy, bytes);
			}
			return copy.getMap('words').toJSON();
		}
	};
}

const options = /** @type {Array<[string, any]>} */ ([['a guard', {}], ['a guard and a validator', { validate: () => true }]]);

describe.each(options)('two views of one document, with %s', (_kind, extra) => {
	it('keep every edit of one while the other syncs', async () => {
		const { writer, other, stored } = await open(async () => { await sleep(10); return true; }, extra);
		for (let i = 0; i < 12; i++) {
			other.resync();
			await sleep(i);
			writer.map('words').set('w' + i, i);
			// The reconcile that repairs a lost edit comes after 30 seconds.
			await until(() => stored()['w' + i] === i, 'word ' + i, 1000);
		}
		expect(writer).toMatchObject({ synced: true, degraded: false, lastRefusal: null });
	});

	it('take no edit on a permission that ended while it waited, and tell the page', async () => {
		let write = true, delay = 1;
		const { writer, other, stored } = await open(async () => { const answer = { read: true, write }; await sleep(delay); return answer; }, extra);
		writer.map('words').set('kept', 1);
		await until(() => stored().kept === 1, 'the first word');
		delay = 80;
		writer.map('words').set('late', 1);
		await sleep(20);
		write = false;
		delay = 1;
		other.resync();
		await until(() => other.readOnly, 'the other view');
		await until(() => writer.readOnly && writer.synced, 'the page to know', 1000);
		// The refused word may have been on its way for as long as the first check took.
		await sleep(100);
		expect(stored()).toEqual({ kept: 1 });
		expect(writer.readOnly).toBe(true);
	});

	it('tell the page when the guard refuses an edit', async () => {
		let write = true;
		const { writer, stored } = await open(async () => { await sleep(5); return { read: true, write }; }, extra);
		write = false;
		writer.map('words').set('refused', 1);
		await until(() => writer.lastRefusal !== null, 'the refusal', 1000);
		expect(writer.lastRefusal.code).toBe('UNAUTHENTICATED');
		await until(() => writer.synced && writer.readOnly, 'the accepted version');
		expect(writer.map('words').has('refused')).toBe(false);
		expect(stored()).toEqual({});
	});

	it('send an edit again when its guard fails', async () => {
		let failures = 0;
		const { writer, stored } = await open(async () => {
			await sleep(5);
			if (failures > 0) { failures--; throw new Error('The database is down'); }
			return true;
		}, extra);
		failures = 1;
		writer.map('words').set('again', 1);
		await until(() => stored().again === 1, 'the edit', 3000);
		expect(writer.lastRefusal).toBeNull();
	});

	// More edits at once than calls may run and wait. The rest is refused and goes
	// up with a sync, while the page types on.
	it.each([[25, 35], [3, 10], [120, 60]])('bring back what the call limits refused, with a guard of %i ms and a paste every %i ms', async (guardMs, every) => {
		const { writer, stored } = await open(async () => { await sleep(guardMs); return true; }, extra);
		const words = writer.map('words');
		for (let paste = 0; paste < 12; paste++) {
			for (let i = 0; i < 100; i++) words.set(paste + '-' + i, i);
			await sleep(every);
		}
		// Notices are on their way for as long as a guard may take, twice.
		await sleep(2 * guardMs + 50);
		await until(() => writer.synced && !writer.degraded, 'the page to say that it is in step', 15_000);
		expect(Object.keys(stored()).length).toBe(1200);
		expect(writer.lastRefusal).toBeNull();
	}, 25_000);

	it('says that something is missing until it has arrived', async () => {
		const { writer, stored } = await open(async () => { await sleep(300); return true; }, extra);
		for (let i = 0; i < 200; i++) writer.map('words').set('w' + i, i);
		await until(() => writer.degraded, 'the notice');
		while (writer.degraded) {
			await sleep(5);
			if (!writer.degraded) expect(Object.keys(stored()).length).toBe(200);
		}
	}, 15_000);
});

it('syncs without a warning about its arguments', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	try {
		const { writer, stored } = await open(async () => true);
		writer.map('words').set('first', 1);
		writer.resync();
		await until(() => stored().first === 1, 'the edit');
		const about = () => warn.mock.calls.map(String).filter((text) => text.includes('called with non-JSON-serializable argument'));
		expect(about()).toEqual([]);
		// The check itself is on.
		__register('views/ping', live.public(async () => 1));
		await __rpc('views/ping')(undefined);
		expect(about()).toHaveLength(1);
	} finally { warn.mockRestore(); }
});
