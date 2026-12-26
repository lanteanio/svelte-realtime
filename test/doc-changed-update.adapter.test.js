// The authority can change an update when it applies it. The editor who sent it
// has to hear of that, or keeps a state that nobody else has. Two editors with
// the shipped client, each with modules and a socket of its own, on a real server.
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { pathToFileURL } from 'url';
import { compileModule } from 'svelte/compiler';
import * as Y from 'yjs';
import { createTestServer } from 'svelte-adapter-uws/testing';
import * as replica from 'svelte-adapter-uws/plugins/crdt/replica';
import * as codec from 'svelte-adapter-uws/plugins/crdt';
import { live, LiveError, realtime, __register, _resetCrdt, _setCrdtRuntime } from '../src/server.js';

const probes = resolve(import.meta.dirname, '__doc_changed_update_rune__');
const url = (path) => JSON.stringify(pathToFileURL(resolve(import.meta.dirname, path)).href);
const bytesOf = (doc) => Y.encodeStateAsUpdate(doc);
const cleanup = [];
let runeUrl, sequence = 0;

async function until(check, what, ms = 8000) {
	for (const end = Date.now() + ms; !check(); await new Promise((done) => setTimeout(done, 5))) {
		if (Date.now() > end) throw new Error('Timed out waiting for ' + what);
	}
}

beforeAll(() => {
	mkdirSync(probes, { recursive: true });
	const dir = mkdtempSync(resolve(probes, 'probe-'));
	mkdirSync(resolve(dir, 'client'));
	writeFileSync(resolve(dir, 'client', 'health.js'), 'export function _setCrdtDegraded() {}\n');
	const { js } = compileModule(readFileSync(resolve(import.meta.dirname, '../src/client-doc.svelte.js'), 'utf8'), { filename: 'client-doc.svelte.js', generate: 'client' });
	writeFileSync(resolve(dir, 'client-doc.js'), js.code
		.replace("'svelte/reactivity'", url('../node_modules/svelte/src/reactivity/index-client.js'))
		.replace("'./client-runtime.js'", url('../src/client-runtime.js'))
		.replace("'./shared/doc-refusal.js'", url('../src/shared/doc-refusal.js')));
	runeUrl = pathToFileURL(resolve(dir, 'client-doc.js')).href;
});
afterEach(async () => {
	for (const undo of cleanup.splice(0).reverse()) await undo();
	_resetCrdt();
	_setCrdtRuntime(null);
});
afterAll(() => { if (existsSync(probes)) rmSync(probes, { recursive: true, force: true }); });

/** One server process: its own copy of the modules, and with `crdt` a link to the others. */
async function serve(options = {}, { api = { live, realtime, __register }, crdt } = {}) {
	const topic = 'changed-' + ++sequence;
	const doc = api.live.doc({ topic, ...options });
	for (const op of ['Sync', 'Update', 'Close']) api.__register('board/doc/__doc/' + op.toLowerCase(), doc['__doc' + op], 'board');
	const server = await createTestServer({ handler: api.realtime(), maxPayloadLength: 1024 * 1024 });
	cleanup.push(() => server.close());
	if (crdt) server.platform.crdt = crdt;
	return server;
}

/** Somebody with the shipped client. */
async function editor(server) {
	vi.resetModules();
	const { connect } = await import('svelte-adapter-uws/client');
	const { createCrdtChannel } = await import('svelte-adapter-uws/plugins/crdt/channel');
	const { __rpc, status } = await import('../src/client.js');
	const { _acquireDoc } = await import(/* @vite-ignore */ runeUrl);
	const connection = connect({ url: server.wsUrl });
	const [sync, update, close] = ['sync', 'update', 'close'].map((op) => __rpc('board/doc/__doc/' + op));
	const view = _acquireDoc('board/doc', 'doc', (bindMount, sendUpdate, _binary, syncDoc) => {
		let mount;
		return createCrdtChannel({
			reconcileIntervalMs: 0,
			transport: {
				sendUpdate: (bytes) => sendUpdate('board/doc/__doc/update', [], bytes, mount, (...args) => update.send(...args)),
				async sync(sv, id) {
					mount = id;
					const reply = await syncDoc(sv, id, (...args) => sync(...args));
					bindMount(reply?.topic, id, reply);
					return reply;
				},
				close: (id) => close.send(id)
			}
		});
	}, status);
	cleanup.push(() => { view.destroy(); connection.close(); });
	await until(() => view.synced, 'an editor to sync');
	return { view, text: view.text('t') };
}

/** Somebody whose frames the test writes and reads by hand. */
async function peer(server) {
	const ws = new WebSocket(server.wsUrl);
	cleanup.push(() => ws.close());
	const doc = new Y.Doc();
	const frames = [];
	const replies = new Map();
	ws.addEventListener('message', ({ data }) => {
		if (typeof data !== 'string') return;
		const message = JSON.parse(data);
		if (message.topic === '__rpc') replies.set(message.event, message.data);
		if (message.event === 'crdt' && message.data?.op === 'update') {
			frames.push(Uint8Array.from(message.data.bytes));
			Y.applyUpdate(doc, frames.at(-1), 'server');
		}
	});
	await until(() => ws.readyState === WebSocket.OPEN, 'a socket');
	const call = async (op, ...args) => {
		const id = op + ++sequence;
		ws.send(JSON.stringify({ rpc: 'board/doc/__doc/' + op, id, args }));
		await until(() => replies.has(id), 'the reply to ' + op);
		return replies.get(id);
	};
	async function sync() {
		const { data } = await call('sync', Array.from(Y.encodeStateVector(doc)), 1);
		if (data.diff.length) Y.applyUpdate(doc, new Uint8Array(Buffer.from(data.diff, 'base64')), 'server');
	}
	await sync();
	return { doc, frames, sync, text: doc.getText('t'), send: (bytes) => call('update', Array.from(bytes), 1) };
}

/** What a page that opens the document now would show. */
async function stored(server) {
	const reader = await peer(server);
	return reader.text.toString();
}

/** An update under the next ids of `writer` that waits for text nobody has. */
function park(doc, writer) {
	const forged = new Y.Doc();
	Y.applyUpdate(forged, bytesOf(doc));
	const nobody = new Y.Doc();
	nobody.getText('t').insert(0, '0123456789');
	Y.applyUpdate(forged, bytesOf(nobody));
	forged.clientID = writer;
	const before = Y.encodeStateVector(forged);
	const text = forged.getText('t');
	text.insert(text.toString().indexOf('5'), 'QQQQQ');
	return Y.encodeStateAsUpdate(forged, before);
}

const writers = (doc) => [...Y.decodeStateVector(Y.encodeStateVector(doc)).keys()];

/** Whether the installed authority lets the editor know of what waits under their ids. */
const releases = await (async () => {
	const authority = replica.createCrdtAuthority({});
	try {
		await authority.acquire('t');
		const ann = new Y.Doc();
		ann.getText('t').insert(0, 'hello');
		authority.admitUpdate('t', bytesOf(ann));
		authority.admitUpdate('t', park(ann, ann.clientID));
		const before = Y.encodeStateVector(ann);
		ann.getText('t').insert(5, '!');
		const sent = Y.encodeStateAsUpdate(ann, before);
		const { bytes } = authority.admitUpdate('t', sent);
		return bytes !== null && Buffer.compare(bytes, sent) !== 0;
	} finally { authority.destroy(); }
})();

/** Everybody ends in the same text, and the document holds it. */
async function agree(editors, server) {
	const texts = () => editors.map(({ text }) => text.toString());
	let shown;
	await until(() => {
		shown = texts();
		return new Set(shown).size === 1;
	}, 'the editors to agree').catch(() => {});
	expect(new Set(texts()).size, texts().join('\n')).toBe(1);
	expect(await stored(server)).toBe(texts()[0]);
	return texts()[0];
}

/** Type one character after another, each after the others have seen the last one. */
async function type(to, others, characters) {
	for (const character of characters) {
		to.text.insert(to.text.length, character);
		const { length } = to.text;
		await until(() => others.every(({ text }) => text.length >= length), 'a character to arrive', 1000).catch(() => {});
		await new Promise((done) => setTimeout(done, 5));
	}
}

describe.runIf(releases)('text typed under ids somebody else parked an update for', () => {
	it('arrives at everybody', async () => {
		const server = await serve();
		const ann = await editor(server);
		const bob = await editor(server);
		const mallory = await peer(server);
		await type(ann, [bob, mallory], 'hello');
		const [writer] = writers(mallory.doc);
		await mallory.send(park(mallory.doc, writer));
		await type(ann, [bob], ' world!');
		await type(bob, [ann], ' Yes.');
		await type(ann, [bob], ' Good.');
		const text = await agree([ann, bob], server);
		expect(text.replaceAll('Q', '')).toBe('hello world! Yes. Good.');
	}, 30000);

	it('arrives at everybody on two servers', async () => {
		const link = new Map();
		const coordinator = (instance) => ({
			onMessage(handlers) { link.set(instance, handlers); },
			relayUpdate(key, topic, bytes) { queueMicrotask(() => { for (const [to, h] of link) if (to !== instance) h.onUpdate(key, topic, bytes); }); },
			requestSync(key, topic, sv) { queueMicrotask(() => { for (const [to, h] of link) if (to !== instance) h.onSyncRequest(key, topic, sv, instance); }); },
			sendSyncReply(key, topic, bytes, to) { queueMicrotask(() => link.get(to)?.onSyncReply(key, topic, bytes)); }
		});
		const topic = 'pair-' + ++sequence;
		const one = await serve({ topic }, { crdt: coordinator('one') });
		vi.resetModules();
		const api = await import('../src/server.js');
		cleanup.push(() => api._resetCrdt());
		const two = await serve({ topic }, { api, crdt: coordinator('two') });
		const ann = await editor(one);
		const bob = await editor(two);
		const mallory = await peer(two);
		await type(ann, [bob, mallory], 'hello');
		const [writer] = writers(mallory.doc);
		await mallory.send(park(mallory.doc, writer));
		await type(ann, [bob], ' world!');
		await type(bob, [ann], ' Yes.');
		await type(ann, [bob], ' Good.');
		const text = await agree([ann, bob], one);
		expect(text.replaceAll('Q', '')).toBe('hello world! Yes. Good.');
		expect(await stored(two)).toBe(text);
	}, 30000);
});

describe.each([['', {}], [' with a validator', { validate: () => true }]])('a document%s', (_name, options) => {
	it('sends an unchanged update to everybody but its editor', async () => {
		const server = await serve(options);
		const ann = await peer(server);
		const bob = await peer(server);
		ann.doc.on('update', (bytes, origin) => { if (origin !== 'server') ann.send(bytes); });
		await type(ann, [bob], 'an ordinary sentence');
		expect(bob.frames).toHaveLength(20);
		expect(ann.frames).toHaveLength(0);
	});

	it('sends a changed update to its editor as well', async () => {
		const extra = new Y.Doc();
		extra.getText('t').insert(0, '>');
		// Whatever the installed adapter repairs, an authority that adds something stands for it.
		_setCrdtRuntime({
			...codec, ...replica, documentBudget: true, samePositionInsertLimit: replica.features?.samePositionInsertLimit === true,
			createCrdtAuthority(settings) {
				const real = replica.createCrdtAuthority(settings);
				return { ...real, admitUpdate: (topic, bytes, from) => real.admitUpdate(topic, bytes.length < 40 ? Y.mergeUpdates([Uint8Array.from(bytes), bytesOf(extra)]) : bytes, from) };
			}
		});
		const server = await serve(options);
		const ann = await peer(server);
		const bob = await peer(server);
		ann.text.insert(0, 'a');
		await ann.send(bytesOf(ann.doc));
		await until(() => bob.frames.length === 1 && ann.frames.length === 1, 'the changed update');
		expect(ann.text.toString()).toBe(bob.text.toString());
		expect([...ann.text.toString()].sort()).toEqual(['>', 'a']);
	});

	it('ends in one text after many inserts at the same place', async () => {
		let changed = 0;
		_setCrdtRuntime({
			...codec, ...replica, documentBudget: true, samePositionInsertLimit: replica.features?.samePositionInsertLimit === true,
			createCrdtAuthority(settings) {
				const real = replica.createCrdtAuthority(settings);
				return { ...real, admitUpdate(topic, bytes, from) {
					const result = real.admitUpdate(topic, bytes, from);
					if (result.applied && Buffer.compare(result.bytes, Uint8Array.from(bytes)) !== 0) changed++;
					return result;
				} };
			}
		});
		const server = await serve(options);
		const ann = await editor(server);
		const bob = await editor(server);
		ann.text.insert(0, 'start and end');
		await until(() => bob.text.toString() === 'start and end', 'the first text');
		// More comparisons than the authority makes for one update, so it gives the later items other
		// anchors. Which of the two that is depends on their client ids, so both come second once.
		for (const [first, second, at] of [[ann, bob, 5], [bob, ann, 0]]) {
			const { length } = ann.text;
			for (const [who, letter] of [[first, 'a'], [second, 'b']]) who.view.transact(() => {
				for (let i = 0; i < 300; i++) who.text.insert(at + 1, letter);
			});
			await until(() => ann.text.length === length + 600 && bob.text.length === length + 600, 'both runs');
		}
		if (releases) expect(changed).toBeGreaterThan(0);
		for (const [who, other, words] of [[ann, bob, ' one'], [bob, ann, ' two'], [ann, bob, ' three']]) await type(who, [other], words);
		expect(await agree([ann, bob], server)).toHaveLength(13 + 1200 + 14);
	}, 30000);
});

it('ends in one text after a refused edit', async () => {
	const server = await serve({
		validate: (_ctx, doc) => { if (doc.getText('t').toString().includes('#')) throw new LiveError('INVALID', 'No hashes'); }
	});
	const ann = await editor(server);
	const bob = await editor(server);
	await type(ann, [bob], 'hello');
	ann.text.insert(2, '#');
	bob.text.insert(5, ' there');
	await until(() => ann.view.lastRefusal !== null && ann.view.synced && !ann.text.toString().includes('#'), 'the refusal');
	await type(ann, [bob], ', ann');
	await type(bob, [ann], ', bob');
	expect(await agree([ann, bob], server)).toBe('hello there, ann, bob');
}, 30000);
