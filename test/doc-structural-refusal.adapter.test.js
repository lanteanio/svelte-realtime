import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { pathToFileURL } from 'url';
import { compileModule } from 'svelte/compiler';
import * as Y from 'yjs';
import { installLossyWebSocket } from './helpers/lossy-websocket.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';

const lossy = installLossyWebSocket();
const { createTestServer } = await import('svelte-adapter-uws/testing');
const { connect } = await import('svelte-adapter-uws/client');
const { createCrdtChannel } = await import('svelte-adapter-uws/plugins/crdt/channel');
const realCrdtCodec = await import('svelte-adapter-uws/plugins/crdt');
const realCrdtReplica = await import('svelte-adapter-uws/plugins/crdt/replica');
const {
	live,
	LiveError,
	realtime,
	__register,
	_prepareHmr,
	_resetCrdt,
	_setCrdtRuntime
} = await import('../src/server.js');
const { _crdtDecls } = await import('../src/server/crdt.js');
const { state } = await import('../src/server/state.js');
const { setOperationalEventSink } = await import('../src/shared/diagnostic.js');
const { __rpc, status } = await import('../src/client.js');
const { DOC_REFUSAL_TOPIC, DOC_REFUSAL_EVENT, DOC_RESYNC_EVENT } = await import('../src/shared/doc-refusal.js');

const SHIPPED_RUNE_PATH = resolve(import.meta.dirname, '../src/client-doc.svelte.js');
const CLIENT_REACTIVITY = resolve(import.meta.dirname, '../node_modules/svelte/src/reactivity/index-client.js');
const runeProbeRoot = resolve(import.meta.dirname, '__doc_structural_refusal_rune__');

const DEFAULT_MAX_ROOT_TYPES = 1024;
// Set for every document here: how many an adapter allows by default differs.
const MAX_UPDATE_STRUCTS = 4096;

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

/**
 * Use the installed adapter CRDT runtime directly when it enforces the
 * structural limits natively (adapter builds with `features.rootTypesLimit`).
 * On older adapter builds that predate those checks, layer only the matching
 * real-Yjs struct-count and root-type checks on top of the real authority.
 */
function buildStructuralRuntime() {
	const baseMod = {
		createCrdtAuthority: realCrdtReplica.createCrdtAuthority,
		normalizeCrdtAccess: realCrdtReplica.normalizeCrdtAccess,
		createCrdtWireCodec: realCrdtCodec.createCrdtWireCodec,
		CRDT_TOPIC_PREFIX: realCrdtCodec.CRDT_TOPIC_PREFIX,
		documentBudget: realCrdtReplica.features?.documentBudget === true,
		samePositionInsertLimit: realCrdtReplica.features?.samePositionInsertLimit === true,
		CrdtAuthorityError: realCrdtReplica.CrdtAuthorityError
	};
	if (realCrdtReplica.features?.rootTypesLimit) {
		// The authority has no item limit of its own, so these tests set one.
		return {
			...baseMod,
			createCrdtAuthority: (options = {}) => realCrdtReplica.createCrdtAuthority({ ...options, maxUpdateStructs: MAX_UPDATE_STRUCTS })
		};
	}

	const collectRoots = (u8, into) => {
		const decoded = Y.decodeUpdate(u8);
		for (const s of decoded.structs) {
			if (typeof s.parent === 'string') into.add(s.parent);
		}
		return decoded.structs.length;
	};

	return {
		...baseMod,
		createCrdtAuthority(options = {}) {
			const rootsByTopic = new Map();
			const origLoad = options.persist?.load;
			const wrappedOptions = origLoad ? {
				...options,
				persist: {
					...options.persist,
					async load(topic, info) {
						const data = await origLoad(topic, info);
						if (data && data.length > 0) {
							const u8 = data instanceof Uint8Array ? data : Uint8Array.from(data);
							const roots = new Set();
							// The authority itself refuses what cannot be read.
							try { collectRoots(u8, roots); } catch { return data; }
							if (roots.size > DEFAULT_MAX_ROOT_TYPES) {
								throw new realCrdtReplica.CrdtAuthorityError(
									'ROOT_TYPES_LIMIT_EXCEEDED',
									'Document exceeds root type limit',
									{ limit: DEFAULT_MAX_ROOT_TYPES, actual: roots.size }
								);
							}
							rootsByTopic.set(topic, roots);
						}
						return data;
					}
				}
			} : options;
			const base = realCrdtReplica.createCrdtAuthority(wrappedOptions);
			return {
				...base,
				acquire: (topic) => base.acquire(topic),
				release: (topic) => {
					const r = base.release(topic);
					if (!base.has(topic)) rootsByTopic.delete(topic);
					return r;
				},
				drop: (topic) => {
					rootsByTopic.delete(topic);
					return base.drop(topic);
				},
				destroy: () => {
					rootsByTopic.clear();
					return base.destroy();
				},
				has: (topic) => base.has(topic),
				diff: (topic, sv) => base.diff(topic, sv),
				stateVector: (topic) => base.stateVector(topic),
				admitUpdate(topic, bytes, opts) {
					const u8 = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
					const source = opts?.source ?? 'client';
					try {
						const incomingRoots = new Set();
						const structs = collectRoots(u8, incomingRoots);
						if (source !== 'cluster' && structs > MAX_UPDATE_STRUCTS) {
							return {
								ok: false, applied: false, bytes: null,
								code: 'UPDATE_TOO_COMPLEX', limit: MAX_UPDATE_STRUCTS, actual: structs
							};
						}
						let existing = rootsByTopic.get(topic);
						if (!existing) {
							existing = new Set();
							const cur = base.diff(topic, null);
							if (cur && cur.length > 2) collectRoots(cur, existing);
							rootsByTopic.set(topic, existing);
						}
						const merged = new Set(existing);
						for (const r of incomingRoots) merged.add(r);
						if (merged.size > DEFAULT_MAX_ROOT_TYPES) {
							return {
								ok: false, applied: false, bytes: null,
								code: 'ROOT_TYPES_LIMIT_EXCEEDED', limit: DEFAULT_MAX_ROOT_TYPES, actual: merged.size
							};
						}
						const res = base.admitUpdate(topic, u8, opts);
						if (res.ok && res.applied) {
							for (const r of incomingRoots) existing.add(r);
						}
						return res;
					} catch {
						return base.admitUpdate(topic, u8, opts);
					}
				}
			};
		}
	};
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, timeoutMs = 6000) {
	const end = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() >= end) throw new Error('Timed out waiting for ' + what);
		await sleep(10);
	}
}

/**
 * A stored document of 24 KB that takes Yjs more than 4.2 million comparisons in
 * any order: 2,060 items at one place, each of which has to pass 2,060 others.
 */
function costlyDocument() {
	const count = 2060;
	const update = (write) => {
		const out = [];
		write((n) => { for (; n > 127; n = Math.floor(n / 128)) out.push(128 | n % 128); out.push(n); }, out);
		return Uint8Array.from(out);
	};
	const chain = (v, o, start) => {
		for (let i = 0; i < count; i++) {
			const text = i % 2 === 1;
			o.push((text ? 4 : 8) | 128);
			start(i);
			o.push(1, text ? 120 : 126);
		}
		v(0);
	};
	const doc = new Y.Doc();
	for (const bytes of [
		update((v, o) => { [1, 1, 5, 0].forEach(v); o.push(4, 1, 1, 97, 1, 120); v(0); }),
		update((v, o) => { [1, 1, 4, 0].forEach(v); o.push(8 | 128); v(5); v(0); o.push(1, 126); v(0); }),
		update((v, o) => { [1, count, 7, 0].forEach(v); chain(v, o, (i) => { if (i === 0) { v(4); v(0); } else { v(7); v(i - 1); } }); }),
		update((v, o) => { [1, count, 7, count].forEach(v); chain(v, o, () => { v(5); v(0); }); })
	]) Y.applyUpdate(doc, bytes);
	const stored = Y.encodeStateAsUpdate(doc);
	doc.destroy();
	return stored;
}
const costly = costlyDocument();
/** Whether the installed adapter refuses it. Releases up to 0.6.0-next.99 build it, however long it takes. */
const refusesCostly = await (async () => {
	const authority = realCrdtReplica.createCrdtAuthority({ persist: { load: () => costly } });
	try { await authority.acquire('t'); return false; }
	catch (error) { return error.code === 'UPDATE_TOO_COMPLEX'; }
	finally { authority.destroy(); }
})();

let server, conn, runes;
let docSeq = 0;
const peers = [];
const views = [];
/** Set by a test to see each update before it is sent. The update is lost when it returns false. */
let onSend = null;
/** Set by a test to act right after a sync request was sent. */
let onSync = null;

beforeAll(async () => {
	_resetCrdt();
	_setCrdtRuntime(buildStructuralRuntime());
	runes = await loadDocRunes();
	server = await createTestServer({ handler: realtime(), maxPayloadLength: 1024 * 1024 });
	conn = connect({ url: server.wsUrl });
	await until(() => {
		let cur;
		const off = status.subscribe((s) => { cur = s; });
		off();
		return cur === 'open';
	}, 'client socket to open');
});

afterEach(() => {
	lossy.link.inbound = null;
	onSend = onSync = null;
	for (const v of views.splice(0)) v.destroy();
	for (const p of peers.splice(0)) p.close();
});

afterAll(async () => {
	conn?.close();
	await server?.close();
	_resetCrdt();
	_setCrdtRuntime(null);
	_prepareHmr();
	lossy.restore();
	if (existsSync(runeProbeRoot)) rmSync(runeProbeRoot, { recursive: true, force: true });
});

function declare(options = {}) {
	const n = ++docSeq;
	const doc = live.doc({ topic: 'struct-refusal-' + n, ...options });
	const name = 'srdoc' + n;
	__register(name + '/doc/__doc/sync', doc.__docSync, name);
	__register(name + '/doc/__doc/update', doc.__docUpdate, name);
	__register(name + '/doc/__doc/close', doc.__docClose, name);
	return name + '/doc';
}

async function mountDoc(base, kind = 'doc', opens = true) {
	const call = __rpc(base + '/__doc/sync');
	let answered = 0;
	const sync = (...args) => {
		const answer = call(...args).finally(() => { answered++; });
		onSync?.();
		return answer;
	};
	const updatePath = base + '/__doc/update';
	const update = __rpc(updatePath);
	const close = __rpc(base + '/__doc/close');
	const view = runes._acquireDoc(base, kind, (bindMount, sendUpdate, _canSendBinaryUpdate, syncDoc) => {
		let mountId;
		return createCrdtChannel({
			reconcileIntervalMs: 0,
			transport: {
				sendUpdate: (bytes) => sendUpdate(updatePath, [], bytes, mountId, (...args) => {
					if (onSend?.() !== false) update.send(...args);
				}),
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
	views.push(view);
	if (opens) await until(() => view.synced, 'view to sync');
	return { view, synced: () => answered };
}

async function connectPeer(base) {
	const ws = new lossy.Native(server.wsUrl);
	ws.binaryType = 'arraybuffer';
	const replies = new Map();
	const doc = new Y.Doc();
	let reqSeq = 0;
	ws.addEventListener('message', (e) => {
		if (typeof e.data !== 'string') return;
		const msg = JSON.parse(e.data);
		if (msg.topic === '__rpc') replies.set(msg.event, msg.data);
		if (msg.event === 'crdt' && msg.data?.op === 'update') {
			Y.applyUpdate(doc, Uint8Array.from(msg.data.bytes));
		}
	});
	await new Promise((done, fail) => {
		ws.addEventListener('open', done, { once: true });
		ws.addEventListener('error', fail, { once: true });
	});
	peers.push({
		close() {
			ws.close();
			doc.destroy();
		}
	});
	const syncId = 'p-sync-' + ++reqSeq;
	ws.send(JSON.stringify({ rpc: base + '/__doc/sync', id: syncId, args: [Array.from(Y.encodeStateVector(doc)), 1] }));
	await until(() => replies.has(syncId), 'peer sync reply');
	const reply = replies.get(syncId);
	if (reply?.ok && reply.data?.diff?.length > 0) {
		Y.applyUpdate(doc, Buffer.from(reply.data.diff, 'base64'));
	}
	return {
		doc,
		reply,
		async rpcUpdate(bytes) {
			const id = 'p-upd-' + ++reqSeq;
			ws.send(JSON.stringify({ rpc: base + '/__doc/update', id, args: [Array.from(bytes)] }));
			await until(() => replies.has(id), 'peer update reply');
			return replies.get(id);
		},
		close() {
			ws.close();
			doc.destroy();
		}
	};
}

describe('live.doc structural refusals on real server and client', () => {
	it('handles UPDATE_TOO_COMPLEX on plain live.doc: surfaces lastRefusal, reloads accepted state, delivers next edit, and stays clean across reconnect', async () => {
		const base = declare();
		const { view: ann, synced } = await mountDoc(base, 'doc');
		const bob = await connectPeer(base);
		const annRoot = ann.map('root');

		// Seed one accepted key first so we verify accepted state survives reload
		annRoot.set('seed', 'v0');
		await until(() => bob.doc.getMap('root').get('seed') === 'v0', 'bob to receive seed');

		// Single transaction with 5,000 keys (> 4,096 structs) is refused as UPDATE_TOO_COMPLEX
		ann.transact(() => {
			for (let i = 0; i < 5000; i++) annRoot.set('k' + i, i);
		});

		await until(() => ann.lastRefusal !== null, 'ann to receive UPDATE_TOO_COMPLEX refusal');
		expect(ann.lastRefusal.code).toBe('UPDATE_TOO_COMPLEX');
		expect(ann.lastRefusal.params).toMatchObject({ limit: MAX_UPDATE_STRUCTS });
		expect(ann.lastRefusal.params.actual).toBeGreaterThan(MAX_UPDATE_STRUCTS);

		// View reloads accepted state: refused 5,000 keys are gone, accepted seed remains
		await until(() => ann.synced && annRoot.size === 1 && annRoot.get('seed') === 'v0', 'ann to reload accepted state');
		expect(bob.doc.getMap('root').size).toBe(1);
		expect(bob.doc.getMap('root').get('seed')).toBe('v0');

		// Ann's next edit reaches Bob and a brand-new reader Carol
		annRoot.set('seed', 'v1');
		annRoot.set('after', 'ok');
		await until(
			() => bob.doc.getMap('root').get('seed') === 'v1' && bob.doc.getMap('root').get('after') === 'ok',
			'bob to receive post-refusal edit'
		);
		const carol = await connectPeer(base);
		expect(carol.doc.getMap('root').toJSON()).toEqual({ seed: 'v1', after: 'ok' });

		// Cutting Ann's socket and reconnecting does not re-upload the refused 5,000 structs
		const syncBeforeCut = synced();
		const refusalRef = ann.lastRefusal;
		const activeWs = lossy.link.sockets.at(-1);
		activeWs.close();
		await until(() => synced() > syncBeforeCut && ann.synced, 'ann to reconnect and resync');
		await sleep(80);
		expect(ann.lastRefusal).toBe(refusalRef);
		expect(annRoot.size).toBe(2);
		expect(bob.doc.getMap('root').size).toBe(2);

		// Post-reconnect edit still reaches everyone
		annRoot.set('postReconnect', true);
		await until(() => bob.doc.getMap('root').get('postReconnect') === true, 'bob to receive post-reconnect edit');
		expect(carol.doc.getMap('root').get('postReconnect')).toBe(true);
	}, 20000);

	it('keeps the text of a user who types on while an update that came too early is sent again', async () => {
		const base = declare();
		const { view: ann } = await mountDoc(base, 'doc');
		const bob = await connectPeer(base);
		const root = ann.map('root');
		root.set('one', 1);
		await until(() => bob.doc.getMap('root').get('one') === 1, 'bob to receive the first edit');
		// Every place for updates that wait for an earlier one is taken from here on.
		const { authority } = [..._crdtDecls.values()].at(-1);
		const { admitUpdate } = authority;
		let early = 0;
		authority.admitUpdate = (topic, bytes, options) => {
			const copy = new Y.Doc();
			Y.applyUpdate(copy, authority.diff(topic, null));
			Y.applyUpdate(copy, Uint8Array.from(bytes));
			const waits = copy.store.pendingStructs !== null;
			copy.destroy();
			if (!waits) return admitUpdate(topic, bytes, options);
			early++;
			return { ok: false, applied: false, bytes: null, code: 'UPDATE_TOO_COMPLEX', limit: 1024, actual: 1025 };
		};
		onSend = () => false;
		root.set('two', 2);
		onSend = null;
		let typed = 0;
		onSync = () => {
			if (typed < 2) root.set('typed' + typed++, true);
		};
		root.set('three', 3);
		await until(() => bob.doc.getMap('root').size === 5 && ann.synced && !ann.degraded, 'bob to receive everything');
		expect(early).toBeGreaterThanOrEqual(2);
		expect(typed).toBe(2);
		expect(ann.lastRefusal).toBeNull();
		expect(root.toJSON()).toEqual({ one: 1, two: 2, three: 3, typed0: true, typed1: true });
		expect(bob.doc.getMap('root').toJSON()).toEqual(root.toJSON());
	}, 20000);

	it('refuses what a mount sent on top of a refused edit instead of applying only its deletes', async () => {
		const base = declare();
		const { view: ann } = await mountDoc(base, 'doc');
		const bob = await connectPeer(base);
		const root = ann.map('root');
		root.set('seed', 'v0');
		await until(() => bob.doc.getMap('root').get('seed') === 'v0', 'bob to receive seed');

		ann.transact(() => { for (let i = 0; i < 5000; i++) root.set('k' + i, i); });
		// Both leave before the refusal can arrive.
		root.set('seed', 'v1');
		root.set('other', 1);
		await until(() => ann.lastRefusal !== null && ann.synced, 'ann to reload accepted state');
		expect(ann.lastRefusal.code).toBe('UPDATE_TOO_COMPLEX');
		expect(root.toJSON()).toEqual({ seed: 'v0' });

		root.set('after', 'ok');
		await until(() => bob.doc.getMap('root').get('after') === 'ok', 'bob to receive the next edit');
		const carol = await connectPeer(base);
		for (const reader of [bob, carol]) {
			expect(reader.doc.getMap('root').toJSON()).toEqual({ seed: 'v0', after: 'ok' });
			expect(reader.doc.store.pendingStructs).toBeNull();
			expect(reader.doc.store.pendingDs).toBeNull();
		}
	});

	it('handles ROOT_TYPES_LIMIT_EXCEEDED on plain live.doc: surfaces lastRefusal, reloads accepted state, delivers next edit, and stays clean across reconnect', async () => {
		const base = declare();
		const { view: ann, synced } = await mountDoc(base, 'doc');
		const bob = await connectPeer(base);

		// Fill up to the 1,024 root type limit in small transactions
		for (let start = 0; start < 1024; start += 128) {
			ann.transact(() => {
				for (let i = start; i < start + 128; i++) ann.map('m' + i).set('v', i);
			});
		}
		await until(() => bob.doc.getMap('m1023').get('v') === 1023, 'bob to receive first 1024 root maps');
		expect(bob.doc.getMap('m5').get('v')).toBe(5);

		// Creating the 1,025th root type is refused as ROOT_TYPES_LIMIT_EXCEEDED
		ann.map('m1024').set('v', 1024);
		await until(() => ann.lastRefusal !== null, 'ann to receive ROOT_TYPES_LIMIT_EXCEEDED refusal');
		expect(ann.lastRefusal.code).toBe('ROOT_TYPES_LIMIT_EXCEEDED');
		expect(ann.lastRefusal.params).toMatchObject({ limit: 1024 });
		expect(ann.lastRefusal.params.actual).toBeGreaterThan(1024);

		// Accepted state is reloaded; refused 1,025th map is gone
		await until(() => ann.synced && ann.map('m5').get('v') === 5 && ann.map('m1024').get('v') === undefined, 'ann to reload accepted maps');
		expect(bob.doc.getMap('m1024').get('v')).toBeUndefined();

		// Ann's later edit to existing map m5 reaches Bob and a new reader Carol without losing the value
		ann.map('m5').set('v', 'updated');
		await until(() => bob.doc.getMap('m5').get('v') === 'updated', 'bob to receive m5 update');
		const carol = await connectPeer(base);
		expect(carol.doc.getMap('m5').get('v')).toBe('updated');
		expect(carol.doc.getMap('m1024').get('v')).toBeUndefined();

		// Reconnecting does not re-upload m1024
		const syncBeforeCut = synced();
		const refusalRef = ann.lastRefusal;
		lossy.link.sockets.at(-1).close();
		await until(() => synced() > syncBeforeCut && ann.synced, 'ann to reconnect after root refusal');
		await sleep(80);
		expect(ann.lastRefusal).toBe(refusalRef);
		expect(bob.doc.getMap('m1024').get('v')).toBeUndefined();
	}, 20000);

	it('reports real UPDATE_TOO_COMPLEX and ROOT_TYPES_LIMIT_EXCEEDED codes through queued validate admission and direct RPC callers', async () => {
		const base = declare({ validate: () => true });
		const { view: ann } = await mountDoc(base, 'doc');
		const bob = await connectPeer(base);
		const annRoot = ann.map('root');

		// 1. UPDATE_TOO_COMPLEX via mounted writer + direct RPC
		ann.transact(() => {
			for (let i = 0; i < 5000; i++) annRoot.set('k' + i, i);
		});
		await until(() => ann.lastRefusal?.code === 'UPDATE_TOO_COMPLEX', 'validated UPDATE_TOO_COMPLEX');
		expect(ann.lastRefusal.params).toMatchObject({ limit: MAX_UPDATE_STRUCTS });
		await until(() => ann.synced && annRoot.size === 0, 'validated view reload');

		const bigDoc = new Y.Doc();
		bigDoc.transact(() => {
			const m = bigDoc.getMap('root');
			for (let i = 0; i < 5000; i++) m.set('x' + i, i);
		});
		const rpcComplex = await bob.rpcUpdate(Y.encodeStateAsUpdate(bigDoc));
		bigDoc.destroy();
		expect(rpcComplex).toMatchObject({ ok: false, code: 'UPDATE_TOO_COMPLEX', params: { limit: MAX_UPDATE_STRUCTS } });

		// 2. ROOT_TYPES_LIMIT_EXCEEDED via direct RPC
		const manyRoots = new Y.Doc();
		manyRoots.transact(() => {
			for (let i = 0; i < 1025; i++) manyRoots.getMap('r' + i).set('a', 1);
		});
		const rpcRoots = await bob.rpcUpdate(Y.encodeStateAsUpdate(manyRoots));
		manyRoots.destroy();
		expect(rpcRoots).toMatchObject({ ok: false, code: 'ROOT_TYPES_LIMIT_EXCEEDED', params: { limit: 1024 } });

		// Normal edit still commits after both refusals
		annRoot.set('ok', 1);
		await until(() => bob.doc.getMap('root').get('ok') === 1, 'bob to receive edit after validated refusals');
	}, 20000);

	it.each([
		['plain', {}],
		['validated', { validate: () => true }]
	])('fails cold load of a stored document over the root-type limit with ROOT_TYPES_LIMIT_EXCEEDED (%s)', async (_label, extra) => {
		const oversized = new Y.Doc();
		oversized.transact(() => {
			for (let i = 0; i < 1025; i++) oversized.getMap('s' + i).set('k', 1);
		});
		const snapshot = Y.encodeStateAsUpdate(oversized);
		oversized.destroy();

		const base = declare({
			...extra,
			persist: {
				load: async () => snapshot,
				store: async () => {}
			}
		});
		const peer = await connectPeer(base);
		expect(peer.reply).toMatchObject({
			ok: false,
			code: 'ROOT_TYPES_LIMIT_EXCEEDED',
			params: { limit: 1024, actual: 1025 }
		});

		// The view says why it stays empty and does not ask every second.
		const { view, synced } = await mountDoc(base, 'doc', false);
		await until(() => view.lastRefusal !== null, 'the view to learn why');
		expect(view.lastRefusal).toMatchObject({ code: 'ROOT_TYPES_LIMIT_EXCEEDED', params: { limit: 1024, actual: 1025 } });
		expect(view.degraded).toBe(true);
		await sleep(1300);
		expect(synced()).toBe(1);
	});

	it.each([
		['damaged bytes', 'MALFORMED_UPDATE', 'Stored document is malformed', undefined, 'Restore a valid copy.', {}, () => Uint8Array.of(1, 255, 7)],
		['content that validate refuses', 'VALIDATION', 'Document update rejected', undefined, 'The validate callback refused its content.', { validate: (_ctx, doc) => !doc.getMap('root').has('bad') }, () => {
			const doc = new Y.Doc();
			doc.getMap('root').set('bad', 1);
			return Y.encodeStateAsUpdate(doc);
		}],
		['content that validate refuses with a code of the app', 'VALIDATION', 'Too many labels', { limit: 1, actual: 2 }, 'The validate callback refused its content.', { validate: (_ctx, doc) => { if (doc.getMap('root').has('bad')) throw new LiveError('TOO_MANY_LABELS', 'Too many labels', { params: { limit: 1, actual: 2 } }); } }, () => {
			const doc = new Y.Doc();
			doc.getMap('root').set('bad', 1);
			return Y.encodeStateAsUpdate(doc);
		}],
		['a document that takes too long to build', 'UPDATE_TOO_COMPLEX', 'Stored document takes too long to build', { limit: 4194304, actual: 4194305 }, 'Raise maxSamePositionInserts of this declaration.', {}, () => {
			throw new realCrdtReplica.CrdtAuthorityError('UPDATE_TOO_COMPLEX', 'too many comparisons', { limit: 4194304, actual: 4194305 });
		}]
	])('says why a stored document stays closed and does not ask for it again: %s', async (_label, code, message, params, cure, extra, load) => {
		let broken = true;
		let loads = 0;
		const errors = [];
		const records = [];
		const restore = setOperationalEventSink((record) => { records.push(record); });
		try {
			const base = declare({
				...extra,
				persist: { load: async () => { loads++; return broken ? load() : null; }, store: async () => {} },
				onError: (error, info) => { errors.push([error.code, info.op]); }
			});
			const topic = 'struct-refusal-' + docSeq;
			expect((await connectPeer(base)).reply).toMatchObject({ ok: false, code, ...(params && { params }) });
			const { view, synced } = await mountDoc(base, 'doc', false);
			await until(() => view.lastRefusal !== null, 'the view to learn why');
			expect(view.lastRefusal).toEqual({ code, message, params });
			expect([view.degraded, view.synced]).toEqual([true, false]);
			await sleep(2300);
			expect([synced(), loads]).toEqual([1, 2]);

			// The application hears of both, the log names the declaration and the cure once.
			const thrown = message === 'Too many labels' ? 'TOO_MANY_LABELS' : code;
			expect(errors).toEqual([[thrown, 'load'], [thrown, 'load']]);
			const lines = records.filter((record) => record.event === 'doc.persist.failed');
			expect(lines).toHaveLength(1);
			expect(lines[0].message).toContain(`live.doc() "${topic}" refused a stored document with ${code}. `);
			expect(lines[0].message).toContain(cure);
			expect(lines[0].attributes).toMatchObject({ op: 'load', code, ...params });

			broken = false;
			view.resync();
			await until(() => view.synced, 'the repaired document to open');
			expect(view.degraded).toBe(false);
		} finally { restore(); }
	});

	it('names a declaration with a topic function in the log', async () => {
		const lines = [];
		const restore = setOperationalEventSink((record) => { if (record.event === 'doc.persist.failed') lines.push(record); });
		try {
			await connectPeer(declare({ topic: () => 'board-1', persist: { load: async () => Uint8Array.of(1, 255, 7), store: async () => {} } }));
			expect(lines).toHaveLength(1);
			expect(lines[0].message).toContain("'board-1'");
		} finally { restore(); }
	});

	it.each(['UNAVAILABLE', 'OVERLOADED'])('asks again by itself when validate throws %s at load', async (code) => {
		let calls = 0;
		const base = declare({ validate: () => { if (++calls === 1) throw new LiveError(code, 'The rules are loading'); }, persist: { load: async () => Y.encodeStateAsUpdate(new Y.Doc({ gc: true })), store: async () => {} } });
		const { view } = await mountDoc(base);
		expect([calls, view.lastRefusal]).toEqual([2, null]);
	});

	it('gives onError the error of the load hook, also when that has a cause', async () => {
		const thrown = Object.assign(new LiveError('VALIDATION', 'No such board'), { cause: new LiveError('NOT_FOUND', 'inner') });
		const errors = [];
		await connectPeer(declare({ validate: () => true, persist: { load: async () => { throw thrown; }, store: async () => {} }, onError: (error) => { errors.push(error); } }));
		expect(errors).toEqual([thrown]);
		expect(errors[0]).toBe(thrown);
	});

	it('gives onError the code that validate threw', async () => {
		const codes = [];
		const base = declare({ validate: () => { throw new LiveError('TOO_MANY_LABELS', 'Too many labels'); }, persist: { load: async () => Y.encodeStateAsUpdate(new Y.Doc()), store: async () => {} }, onError: (error) => { codes.push(error.code); } });
		expect((await connectPeer(base)).reply).toMatchObject({ ok: false, code: 'VALIDATION' });
		expect(codes).toEqual(['TOO_MANY_LABELS']);
	});

	it('asks again by itself when the storage fails for a moment', async () => {
		let loads = 0;
		const base = declare({ persist: { load: async () => { if (++loads === 1) throw new Error('storage is away'); return null; }, store: async () => {} } });
		const { view } = await mountDoc(base);
		expect([loads, view.lastRefusal]).toEqual([2, null]);
	});

	const persist = { load: async () => costly, store: async () => {} };
	it.runIf(refusesCostly).each([
		['plain', { persist }],
		['validated', { persist, validate: () => true }],
		['admissionStore', { admissionStore: { load: async () => ({ revision: 'r1', complete: true, updates: [costly] }), commit: async () => false } }]
	])('opens a document that takes long to build once its limit is raised (%s)', async (_label, stored) => {
		const closed = await mountDoc(declare(stored), 'doc', false);
		// CI measures coverage in one of its runs, which makes this four times as slow.
		await until(() => closed.view.lastRefusal !== null, 'the view to learn why', 60000);
		expect(closed.view.lastRefusal).toMatchObject({ code: 'UPDATE_TOO_COMPLEX', message: 'Stored document takes too long to build', params: { limit: 4194304 } });
		await sleep(1300);
		expect(closed.synced()).toBe(1);

		const { view } = await mountDoc(declare({ ...stored, maxSamePositionInserts: 512 }), 'doc', false);
		await until(() => view.synced, 'the document to open', 60000);
		expect(view.text('a').value).toHaveLength(2061);
	}, 150000);

	it('refuses a maxSamePositionInserts that is no count, and one that the adapter does not know', async () => {
		for (const maxSamePositionInserts of [0, -1, 1.5, NaN, '512', null]) {
			expect(() => live.doc({ topic: 'never', maxSamePositionInserts })).toThrow('live.doc() maxSamePositionInserts must be a positive safe integer or Infinity');
		}
		_setCrdtRuntime({ ...buildStructuralRuntime(), samePositionInsertLimit: false });
		try {
			expect((await connectPeer(declare({ maxSamePositionInserts: 512 }))).reply).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
			expect((await connectPeer(declare())).reply).toMatchObject({ ok: true });
		} finally { _setCrdtRuntime(buildStructuralRuntime()); }
	});

	it('reports real UPDATE_TOO_COMPLEX and ROOT_TYPES_LIMIT_EXCEEDED codes through admissionStore live edits', async () => {
		const log = [];
		const admissionStore = {
			async load(_topic, { since }) {
				if (!log.length) return null;
				const at = log.findIndex((entry) => entry.revision === since);
				return {
					revision: log.at(-1).revision,
					complete: at === -1,
					updates: log.slice(at + 1).map((entry) => entry.update.slice())
				};
			},
			async commit(_topic, { expected, revision, update }) {
				if ((log.at(-1)?.revision ?? null) !== expected) return false;
				log.push({ revision, update: update.slice() });
				return true;
			}
		};
		const base = declare({ admissionStore });
		const { view: ann } = await mountDoc(base, 'doc');
		const bob = await connectPeer(base);
		const annRoot = ann.map('root');

		// 1. UPDATE_TOO_COMPLEX via mounted writer + direct RPC
		ann.transact(() => {
			for (let i = 0; i < 5000; i++) annRoot.set('k' + i, i);
		});
		await until(() => ann.lastRefusal?.code === 'UPDATE_TOO_COMPLEX', 'admissionStore UPDATE_TOO_COMPLEX');
		expect(ann.lastRefusal.params).toMatchObject({ limit: MAX_UPDATE_STRUCTS });
		await until(() => ann.synced && annRoot.size === 0, 'admissionStore view reload after complex refusal');
		expect(log).toHaveLength(0);

		const bigDoc = new Y.Doc();
		bigDoc.transact(() => {
			const m = bigDoc.getMap('root');
			for (let i = 0; i < 5000; i++) m.set('x' + i, i);
		});
		const rpcComplex = await bob.rpcUpdate(Y.encodeStateAsUpdate(bigDoc));
		bigDoc.destroy();
		expect(rpcComplex).toMatchObject({ ok: false, code: 'UPDATE_TOO_COMPLEX', params: { limit: MAX_UPDATE_STRUCTS } });

		// 2. ROOT_TYPES_LIMIT_EXCEEDED via direct RPC and mounted writer
		const manyRoots = new Y.Doc();
		manyRoots.transact(() => {
			for (let i = 0; i < 1025; i++) manyRoots.getMap('r' + i).set('a', 1);
		});
		const rpcRoots = await bob.rpcUpdate(Y.encodeStateAsUpdate(manyRoots));
		manyRoots.destroy();
		expect(rpcRoots).toMatchObject({ ok: false, code: 'ROOT_TYPES_LIMIT_EXCEEDED', params: { limit: 1024, actual: 1025 } });
		expect(log).toHaveLength(0);

		// Normal edit still commits through admissionStore after both refusals
		annRoot.set('ok', 1);
		await until(() => bob.doc.getMap('root').get('ok') === 1, 'bob to receive admissionStore edit after refusals');
		expect(log).toHaveLength(1);
	}, 20000);

	it.each([
		['single-update', () => {
			const oversized = new Y.Doc();
			oversized.transact(() => {
				for (let i = 0; i < 1025; i++) oversized.getMap('s' + i).set('k', 1);
			});
			const u = Y.encodeStateAsUpdate(oversized);
			oversized.destroy();
			return { revision: 'r1', complete: true, updates: [u] };
		}],
		['multi-update', () => {
			const d1 = new Y.Doc();
			d1.transact(() => {
				for (let i = 0; i < 600; i++) d1.getMap('a' + i).set('k', 1);
			});
			const u1 = Y.encodeStateAsUpdate(d1);
			d1.destroy();

			const d2 = new Y.Doc();
			d2.transact(() => {
				for (let i = 0; i < 425; i++) d2.getMap('b' + i).set('k', 1);
			});
			const u2 = Y.encodeStateAsUpdate(d2);
			d2.destroy();
			return { revision: 'r2', complete: true, updates: [u1, u2] };
		}]
	])('fails admissionStore %s cold load over maxRootTypes with ROOT_TYPES_LIMIT_EXCEEDED instead of UNAVAILABLE', async (_label, makeStored) => {
		const stored = makeStored();
		const events = [];
		const restore = setOperationalEventSink((event) => events.push(event));
		try {
			const base = declare({
				admissionStore: {
					load: async () => stored,
					commit: async () => true
				}
			});
			const peer = await connectPeer(base);
			expect(peer.reply).toMatchObject({
				ok: false,
				code: 'ROOT_TYPES_LIMIT_EXCEEDED',
				params: { limit: 1024, actual: 1025 }
			});
			expect(events.filter((e) => e.event === 'doc.admission.failed')).toEqual([]);
		} finally {
			restore();
		}
	});
});

describe('live.doc authority answer classification', () => {
	let prevMetrics;

	beforeEach(() => {
		prevMetrics = state.metricsInstruments;
	});

	afterEach(() => {
		state.metricsInstruments = prevMetrics;
		_resetCrdt();
		_setCrdtRuntime(buildStructuralRuntime());
	});

	it('sends document-resync for UNLOADED and DESTROYED, stays silent on DUPLICATE, and refuses unknown ok:false codes', async () => {
		const metricIncs = [];
		const noop = () => ({ inc() {}, dec() {}, set() {}, observe() {} });
		live.metrics({
			counter: (opts) => opts?.name === 'svelte_realtime_doc_refusals_total'
				? { inc: (labels) => metricIncs.push(labels) }
				: noop(),
			gauge: noop,
			histogram: noop
		});

		let nextResult = { ok: true, applied: false, bytes: null, code: 'DUPLICATE', documentBytes: 2 };
		_resetCrdt();
		_setCrdtRuntime({
			createCrdtAuthority() {
				const loaded = new Set();
				return {
					async acquire(topic) { loaded.add(topic); },
					release(topic) { loaded.delete(topic); },
					drop(topic) { loaded.delete(topic); },
					destroy() { loaded.clear(); },
					has(topic) { return loaded.has(topic); },
					diff() { return new Uint8Array([0, 0]); },
					stateVector() { return new Uint8Array([0]); },
					admitUpdate() { return nextResult; }
				};
			},
			normalizeCrdtAccess: realCrdtReplica.normalizeCrdtAccess,
			createCrdtWireCodec: realCrdtCodec.createCrdtWireCodec,
			CRDT_TOPIC_PREFIX: realCrdtCodec.CRDT_TOPIC_PREFIX,
			documentBudget: true,
			CrdtAuthorityError: realCrdtReplica.CrdtAuthorityError
		});

		const base = declare();
		const ws = new lossy.Native(server.wsUrl);
		const replies = new Map();
		const notices = [];
		ws.addEventListener('message', (e) => {
			if (typeof e.data !== 'string') return;
			const msg = JSON.parse(e.data);
			if (msg.topic === '__rpc') replies.set(msg.event, msg.data);
			if (msg.topic === DOC_REFUSAL_TOPIC) notices.push(msg);
		});
		await new Promise((done, fail) => {
			ws.addEventListener('open', done, { once: true });
			ws.addEventListener('error', fail, { once: true });
		});
		peers.push({ close: () => ws.close() });

		const rpcCall = async (op, args, id) => {
			const before = notices.length;
			ws.send(JSON.stringify({ rpc: base + '/__doc/' + op, id, args }));
			await until(() => replies.has(id), 'reply ' + id);
			await sleep(20);
			return { reply: replies.get(id), notices: notices.slice(before) };
		};

		// Mount document with mountId 7
		const synced = await rpcCall('sync', [[0], 7], 's1');
		expect(synced.reply?.ok).toBe(true);

		// 1. DUPLICATE: silent (no refusal, no resync, no metric, RPC resolves ok:true)
		nextResult = { ok: true, applied: false, bytes: null, code: 'DUPLICATE', documentBytes: 2 };
		const dup = await rpcCall('update', [[0, 0], 7], 'u-dup');
		expect(dup.reply?.ok).toBe(true);
		expect(dup.notices).toEqual([]);
		expect(metricIncs).toEqual([]);

		// 2. UNLOADED: sends document-resync (not document-refusal), rejects RPC with UNAVAILABLE
		nextResult = { ok: false, applied: false, bytes: null, code: 'UNLOADED' };
		const unloaded = await rpcCall('update', [[0, 0], 7], 'u-unloaded');
		expect(unloaded.reply).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
		expect(unloaded.notices).toMatchObject([
			{ event: DOC_RESYNC_EVENT, data: { mountId: 7, code: 'UNAVAILABLE' } }
		]);
		expect(metricIncs.at(-1)).toEqual({ code: 'UNAVAILABLE' });

		// Re-sync re-arms resync notice, then DESTROYED also sends document-resync
		expect((await rpcCall('sync', [[0], 7], 's2')).reply?.ok).toBe(true);
		nextResult = { ok: false, applied: false, bytes: null, code: 'DESTROYED' };
		const destroyed = await rpcCall('update', [[0, 0], 7], 'u-destroyed');
		expect(destroyed.reply).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
		expect(destroyed.notices).toMatchObject([
			{ event: DOC_RESYNC_EVENT, data: { mountId: 7, code: 'UNAVAILABLE' } }
		]);

		// 3. Unknown future ok:false code is NOT silently dropped: sends document-refusal
		nextResult = { ok: false, applied: false, bytes: null, code: 'FUTURE_LIMIT', limit: 10, actual: 11 };
		const future = await rpcCall('update', [[0, 0], 7], 'u-future');
		expect(future.reply).toMatchObject({
			ok: false, code: 'UNAVAILABLE', params: { limit: 10, actual: 11 }
		});
		expect(future.notices).toMatchObject([
			{ event: DOC_REFUSAL_EVENT, data: { mountId: 7, code: 'UNAVAILABLE', params: { limit: 10, actual: 11 } } }
		]);
	});

	it('sends document-resync when queued admission scratch authority returns UNLOADED or DESTROYED', async () => {
		let scratchCode = 'UNLOADED';
		let created = 0;
		const structural = buildStructuralRuntime();
		_resetCrdt();
		_setCrdtRuntime({
			...structural,
			createCrdtAuthority(options) {
				const idx = ++created;
				const base = structural.createCrdtAuthority(options);
				if (idx === 1) return base;
				return {
					...base,
					admitUpdate(topic, bytes, opts) {
						if (opts?.source === 'client') {
							return { ok: false, applied: false, bytes: null, code: scratchCode };
						}
						return base.admitUpdate(topic, bytes, opts);
					}
				};
			}
		});

		const base = declare({ validate: () => true });
		const ws = new lossy.Native(server.wsUrl);
		const replies = new Map();
		const notices = [];
		ws.addEventListener('message', (e) => {
			if (typeof e.data !== 'string') return;
			const msg = JSON.parse(e.data);
			if (msg.topic === '__rpc') replies.set(msg.event, msg.data);
			if (msg.topic === DOC_REFUSAL_TOPIC) notices.push(msg);
		});
		await new Promise((done, fail) => {
			ws.addEventListener('open', done, { once: true });
			ws.addEventListener('error', fail, { once: true });
		});
		peers.push({ close: () => ws.close() });

		const rpcCall = async (op, args, id) => {
			const before = notices.length;
			ws.send(JSON.stringify({ rpc: base + '/__doc/' + op, id, args }));
			await until(() => replies.has(id), 'reply ' + id);
			await sleep(20);
			return { reply: replies.get(id), notices: notices.slice(before) };
		};

		const sample = new Y.Doc();
		sample.getMap('root').set('k', 1);
		const bytes = Array.from(Y.encodeStateAsUpdate(sample));
		sample.destroy();

		expect((await rpcCall('sync', [[0], 9], 'qs1')).reply?.ok).toBe(true);

		scratchCode = 'UNLOADED';
		const unloaded = await rpcCall('update', [bytes, 9], 'qu-unloaded');
		expect(unloaded.reply).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
		expect(unloaded.notices).toMatchObject([
			{ event: DOC_RESYNC_EVENT, data: { mountId: 9, code: 'UNAVAILABLE' } }
		]);

		// Re-sync re-arms resync notice, then DESTROYED also sends document-resync
		expect((await rpcCall('sync', [[0], 9], 'qs2')).reply?.ok).toBe(true);
		scratchCode = 'DESTROYED';
		const destroyed = await rpcCall('update', [bytes, 9], 'qu-destroyed');
		expect(destroyed.reply).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
		expect(destroyed.notices).toMatchObject([
			{ event: DOC_RESYNC_EVENT, data: { mountId: 9, code: 'UNAVAILABLE' } }
		]);
	});

	it('reports cluster peer refusals for ROOT_TYPES_LIMIT_EXCEEDED on both update and sync-reply paths', async () => {
		const topic = 'cluster-peer-roots-' + ++docSeq;
		const doc = live.doc({ topic, guard: () => true });

		const platform = mockPlatform();
		const relay = { onMessage: vi.fn(), relayUpdate: vi.fn(), requestSync: vi.fn(), sendSyncReply: vi.fn() };
		platform.crdt = relay;
		const ctx = { platform, ws: mockWs({ id: 'peer-test' }), user: { id: 'peer-test' }, abortSignal: new AbortController().signal };

		const synced = await doc.__docSync(ctx, [0], 1);
		expect(synced).toMatchObject({ topic });

		// Seed local replica with 600 distinct root maps (well within the 1,024 limit)
		const localDoc = new Y.Doc();
		localDoc.transact(() => {
			for (let i = 0; i < 600; i++) localDoc.getMap('l' + i).set('v', i);
		});
		const localBytes = Y.encodeStateAsUpdate(localDoc);
		localDoc.destroy();
		await doc.__docUpdate(ctx, localBytes, 1);

		// Build a peer update with 425 different root maps (combined 1,025 > 1,024)
		const peerDoc = new Y.Doc();
		peerDoc.transact(() => {
			for (let i = 0; i < 425; i++) peerDoc.getMap('p' + i).set('v', i);
		});
		const peerBytes = Y.encodeStateAsUpdate(peerDoc);
		peerDoc.destroy();

		const inc = vi.fn();
		const events = [];
		const restore = setOperationalEventSink((event) => events.push(event));
		state.metricsInstruments = { docPeerRefusals: { inc } };
		try {
			const handlers = relay.onMessage.mock.calls[0][0];
			const declKey = 'topic:' + topic;
			handlers.onUpdate(declKey, topic, peerBytes);
			handlers.onSyncReply(declKey, topic, peerBytes);

			expect(inc.mock.calls).toEqual([[{ source: 'update' }], [{ source: 'sync-reply' }]]);
			const refused = events.filter((e) => e.event === 'doc.cluster.peer-refused');
			expect(refused).toHaveLength(2);
			expect(refused[0]).toMatchObject({
				component: 'server.crdt',
				severity: 'warn',
				attributes: { source: 'update', code: 'ROOT_TYPES_LIMIT_EXCEEDED' }
			});
			expect(refused[1]).toMatchObject({
				component: 'server.crdt',
				severity: 'warn',
				attributes: { source: 'sync-reply', code: 'ROOT_TYPES_LIMIT_EXCEEDED' }
			});
			expect(JSON.stringify(refused)).not.toContain(topic);
		} finally {
			restore();
		}

		// Local replica kept its own 600 root maps and did not absorb the peer's maps
		const afterSync = await doc.__docSync(ctx, [0], 1);
		const checkDoc = new Y.Doc();
		Y.applyUpdate(checkDoc, Buffer.from(afterSync.diff, 'base64'));
		expect(checkDoc.getMap('l0').get('v')).toBe(0);
		expect(checkDoc.getMap('l599').get('v')).toBe(599);
		expect(checkDoc.getMap('p0').get('v')).toBeUndefined();
		checkDoc.destroy();
	});
});
