import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { pathToFileURL } from 'url';
import { compileModule } from 'svelte/compiler';
import * as Y from 'yjs';
import { installLossyWebSocket } from './helpers/lossy-websocket.js';

const lossy = installLossyWebSocket();
const { createTestServer } = await import('svelte-adapter-uws/testing');
const { connect } = await import('svelte-adapter-uws/client');
const { createCrdtChannel } = await import('svelte-adapter-uws/plugins/crdt/channel');
const realCrdtCodec = await import('svelte-adapter-uws/plugins/crdt');
const realCrdtReplica = await import('svelte-adapter-uws/plugins/crdt/replica');
const {
	live,
	realtime,
	__register,
	_prepareHmr,
	_resetCrdt,
	_setCrdtRuntime
} = await import('../src/server.js');
const { state } = await import('../src/server/state.js');
const { __rpc, status } = await import('../src/client.js');
const { DOC_REFUSAL_TOPIC, DOC_REFUSAL_EVENT, DOC_RESYNC_EVENT } = await import('../src/shared/doc-refusal.js');

const SHIPPED_RUNE_PATH = resolve(import.meta.dirname, '../src/client-doc.svelte.js');
const CLIENT_REACTIVITY = resolve(import.meta.dirname, '../node_modules/svelte/src/reactivity/index-client.js');
const runeProbeRoot = resolve(import.meta.dirname, '__doc_structural_refusal_rune__');

const DEFAULT_MAX_ROOT_TYPES = 1024;
const DEFAULT_MAX_UPDATE_STRUCTS = 4096;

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
		CrdtAuthorityError: realCrdtReplica.CrdtAuthorityError
	};
	if (realCrdtReplica.features?.rootTypesLimit) return baseMod;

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
							collectRoots(u8, roots);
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
						if (source !== 'cluster' && structs > DEFAULT_MAX_UPDATE_STRUCTS) {
							return {
								ok: false, applied: false, bytes: null,
								code: 'UPDATE_TOO_COMPLEX', limit: DEFAULT_MAX_UPDATE_STRUCTS, actual: structs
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

let server, conn, runes;
let docSeq = 0;
const peers = [];
const views = [];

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

async function mountDoc(base, kind = 'doc') {
	const call = __rpc(base + '/__doc/sync');
	let answered = 0;
	const sync = (sv, mountId) => call(sv, mountId).finally(() => { answered++; });
	const updatePath = base + '/__doc/update';
	const update = __rpc(updatePath);
	const close = __rpc(base + '/__doc/close');
	const view = runes._acquireDoc(base, kind, (bindMount, sendUpdate) => {
		let mountId;
		return createCrdtChannel({
			reconcileIntervalMs: 0,
			transport: {
				sendUpdate: (bytes) => sendUpdate(updatePath, [], bytes, mountId, (...args) => {
					update.send(...args);
				}),
				sync: async (sv, id) => {
					mountId = id;
					const reply = await sync(sv, id);
					bindMount(reply?.topic, id, reply);
					return reply;
				},
				close: (id) => close.send(id)
			}
		});
	}, status);
	views.push(view);
	await until(() => view.synced, 'view to sync');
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
		Y.applyUpdate(doc, Uint8Array.from(reply.data.diff));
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
		expect(ann.lastRefusal.params).toMatchObject({ limit: 4096 });
		expect(ann.lastRefusal.params.actual).toBeGreaterThan(4096);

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
		expect(ann.lastRefusal.params).toMatchObject({ limit: 4096 });
		await until(() => ann.synced && annRoot.size === 0, 'validated view reload');

		const bigDoc = new Y.Doc();
		bigDoc.transact(() => {
			const m = bigDoc.getMap('root');
			for (let i = 0; i < 5000; i++) m.set('x' + i, i);
		});
		const rpcComplex = await bob.rpcUpdate(Y.encodeStateAsUpdate(bigDoc));
		bigDoc.destroy();
		expect(rpcComplex).toMatchObject({ ok: false, code: 'UPDATE_TOO_COMPLEX', params: { limit: 4096 } });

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
	});
});

describe('live.doc authority answer classification', () => {
	let prevMetrics;

	afterEach(() => {
		state.metricsInstruments = prevMetrics;
		_resetCrdt();
		_setCrdtRuntime(buildStructuralRuntime());
	});

	it('sends document-resync for UNLOADED and DESTROYED, stays silent on DUPLICATE, and refuses unknown ok:false codes', async () => {
		prevMetrics = state.metricsInstruments;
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
});
