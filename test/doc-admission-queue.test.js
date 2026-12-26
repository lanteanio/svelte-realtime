import { afterEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { live, LiveError, _prepareHmr, _resetCrdt } from '../src/server.js';
import { _crdtDecls, _drainCrdtOnClose, _purgeCrdtDocs } from '../src/server/crdt.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/shared/runtime.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';

const topic = 'board';
afterEach(() => { _resetCrdt(); _prepareHmr(); resetRuntimeEnv(); });

/** A store that keeps every commit and can hold or fail the next ones. */
function logStore() {
	const store = {
		log: [], loads: [], sizes: [], begun: 0, gate: null, fail: null,
		async load(_topic, { since }) {
			store.loads.push(since);
			if (!store.log.length) return null;
			const at = store.log.findIndex(entry => entry.revision === since);
			return { revision: store.log.at(-1).revision, updates: store.log.slice(at + 1).map(entry => entry.update), complete: at === -1 };
		},
		async commit(_topic, { expected, revision, update }) {
			store.begun++;
			if (store.gate) await store.gate;
			if (store.fail) throw store.fail;
			if ((store.log.at(-1)?.revision ?? null) !== expected) return false;
			store.log.push({ revision, update });
			store.sizes.push(update.length);
			return true;
		},
		content: () => content(store.log.map(entry => entry.update))
	};
	return store;
}

function content(updates) {
	const doc = new Y.Doc();
	for (const bytes of updates) Y.applyUpdate(doc, Uint8Array.from(bytes));
	const value = doc.getMap('root').toJSON();
	doc.destroy();
	return value;
}

/** One mounted editor whose edits depend on each other, as in a browser. */
async function editor(board, platform, id) {
	const ctx = { platform, ws: mockWs({ id: 'user' + id }), user: { id: 'user' + id }, abortSignal: new AbortController().signal };
	const doc = new Y.Doc();
	const self = {
		ctx, doc,
		async sync() {
			const reply = await board.__docSync(ctx, Array.from(Y.encodeStateVector(doc)), id);
			const diff = Buffer.from(reply.diff, 'base64');
			const sv = Buffer.from(reply.sv, 'base64');
			if (diff.length) Y.applyUpdate(doc, diff, 'server');
			return { ...reply, diff, sv, missing: Y.encodeStateAsUpdate(doc, sv) };
		},
		edit(key, value = true) {
			let bytes;
			const keep = update => { bytes = update; };
			doc.on('update', keep);
			doc.getMap('root').set(key, value);
			doc.off('update', keep);
			return bytes;
		},
		send: bytes => board.__docUpdate(ctx, bytes, id),
		set: (key, value) => self.send(self.edit(key, value)),
		notices: () => platform.sent.filter(frame => frame.ws === ctx.ws && frame.topic === '__realtime')
	};
	await self.sync();
	return self;
}

const outcome = promise => promise.then(() => 'stored', error => error.code);

/** Hold the first commit, so that everything sent meanwhile waits together. */
function hold(store) {
	const gate = Promise.withResolvers();
	store.gate = gate.promise;
	return () => { store.gate = null; gate.resolve(); };
}

it('keeps the valid edits before the one that fails among edits that wait together', async () => {
	stopClock();
	const admissionStore = logStore();
	const validate = vi.fn((_ctx, doc) => !doc.getMap('root').has('bad'));
	const platform = mockPlatform();
	const board = live.doc({ topic, guard: () => true, admissionStore, validate });
	const a = await editor(board, platform, 1);
	const b = await editor(board, platform, 2);
	const release = hold(admissionStore);
	const first = a.set('first');
	await expect.poll(() => validate.mock.calls.length).toBe(1);
	const results = [];
	for (let i = 0; i < 40; i++) results.push(outcome(a.set(i === 25 ? 'bad' : 'a' + i)), outcome(b.set('b' + i)));
	release();
	await first;
	const settled = await Promise.all(results);
	const ofA = settled.filter((_, i) => i % 2 === 0), ofB = settled.filter((_, i) => i % 2 === 1);
	expect(ofA.slice(0, 25)).toEqual(Array(25).fill('stored'));
	expect(ofA[25]).toBe('VALIDATION');
	// The rest builds on the refused edit.
	expect(new Set(ofA.slice(26))).toEqual(new Set(['UNAVAILABLE']));
	expect(ofB).toEqual(Array(40).fill('stored'));
	const expected = Object.fromEntries([['first', true], ...Array.from({ length: 25 }, (_, i) => ['a' + i, true]), ...Array.from({ length: 40 }, (_, i) => ['b' + i, true])]);
	expect(admissionStore.content()).toEqual(expected);
	await b.sync();
	expect(b.doc.getMap('root').toJSON()).toEqual(expected);
	// Eighty edits in two commits, found with a search and not one by one.
	expect(admissionStore.log).toHaveLength(2);
	expect(validate.mock.calls.length).toBeLessThan(15);
	expect(a.notices().map(frame => [frame.event, frame.data.code])).toEqual([['document-refusal', 'VALIDATION'], ['document-resync', 'UNAVAILABLE']]);
	expect(b.notices()).toEqual([]);
});

it('stores the accepted edits of a batch whose last editor is refused', async () => {
	const admissionStore = logStore();
	const platform = mockPlatform();
	const validate = vi.fn((_ctx, doc) => !doc.getMap('root').has('bad'));
	const board = live.doc({ topic, guard: () => true, admissionStore, validate });
	const a = await editor(board, platform, 1);
	const b = await editor(board, platform, 2);
	const release = hold(admissionStore);
	const first = a.set('first');
	await Promise.resolve();
	const results = [outcome(a.set('second')), outcome(b.set('bad'))];
	release();
	await first;
	expect(await Promise.all(results)).toEqual(['stored', 'VALIDATION']);
	await a.sync();
	expect(a.doc.getMap('root').toJSON()).toEqual({ first: true, second: true });
	// Of two edits, the second is to blame when only the first can stay.
	const calls = validate.mock.calls.length;
	expect(await Promise.all([outcome(a.set('third')), outcome(a.set('bad'))])).toEqual(['stored', 'VALIDATION']);
	expect(validate.mock.calls.length).toBe(calls + 2);
	expect(admissionStore.content()).toEqual({ first: true, second: true, third: true });
});

it('adds what another worker stored to a waiting batch without building its copies again', async () => {
	const admissionStore = logStore();
	const validate = vi.fn(() => true);
	const a = await editor(live.doc({ topic, guard: () => true, admissionStore, validate }), mockPlatform(), 1);
	await a.set('first');
	const peer = new Y.Doc();
	const commit = admissionStore.commit;
	let conflicts = 0;
	admissionStore.commit = async (name, change) => {
		if (conflicts < 3) {
			// Another worker is first three times in a row.
			let update;
			peer.once('update', bytes => { update = bytes; });
			peer.getMap('root').set('peer' + ++conflicts, true);
			admissionStore.log.push({ revision: admissionStore.log.at(-1).revision + '+' + conflicts, update });
		}
		return commit(name, change);
	};
	const candidates = new Set();
	validate.mockImplementation((_ctx, doc) => { candidates.add(doc); });
	await a.set('second');
	expect(conflicts).toBe(3);
	expect(admissionStore.content()).toEqual({ first: true, second: true, peer1: true, peer2: true, peer3: true });
	expect(Object.keys(validate.mock.calls.at(-1)[1].getMap('root').toJSON())).toHaveLength(5);
	expect(candidates.size).toBe(1);
	// Each conflict read only what was new.
	expect(admissionStore.loads.slice(-3).every(since => since !== null)).toBe(true);
	await a.sync();
	expect(a.doc.getMap('root').size).toBe(5);
});

it('asks for another sync when an earlier edit is missing and accepts what the client then uploads', async () => {
	const admissionStore = logStore();
	const a = await editor(live.doc({ topic, guard: () => true, admissionStore }), mockPlatform(), 1);
	await a.set('first');
	a.edit('lost');
	expect(await outcome(a.set('second'))).toBe('UNAVAILABLE');
	expect(await outcome(a.set('third'))).toBe('UNAVAILABLE');
	expect(admissionStore.content()).toEqual({ first: true });
	// One notice is enough until the client has synced.
	expect(a.notices()).toMatchObject([{ event: 'document-resync', data: { topic, mountId: 1, code: 'UNAVAILABLE' } }]);
	await a.send((await a.sync()).missing);
	expect(admissionStore.content()).toEqual({ first: true, lost: true, second: true, third: true });
	a.edit('lost again');
	expect(await outcome(a.set('fourth'))).toBe('UNAVAILABLE');
	expect(a.notices()).toHaveLength(2);
});

it('keeps an edit and asks again while the store fails, and reports the failure once per attempt', async () => {
	const admissionStore = logStore();
	const onError = vi.fn();
	const a = await editor(live.doc({ topic, guard: () => true, admissionStore, onError }), mockPlatform(), 1);
	admissionStore.fail = new Error('Storage offline');
	expect(await outcome(a.set('kept'))).toBe('UNAVAILABLE');
	expect(onError.mock.calls).toEqual([[admissionStore.fail, { topic, op: 'store' }]]);
	expect(a.notices().map(frame => frame.event)).toEqual(['document-resync']);
	admissionStore.fail = null;
	const reply = await a.sync();
	expect(content([reply.diff])).toEqual({});
	await a.send(reply.missing);
	expect(admissionStore.content()).toEqual({ kept: true });
});

it('bounds waiting edits by their size and asks for a sync past the bound', async () => {
	const admissionStore = logStore();
	const a = await editor(live.doc({ topic, guard: () => true, admissionStore, maxDocumentBytes: 8 << 20 }), mockPlatform(), 1);
	const release = hold(admissionStore);
	const first = a.set('first');
	await Promise.resolve();
	const results = Array.from({ length: 12 }, (_, i) => outcome(a.set('k' + i, 'x'.repeat(250000))));
	expect(await results.at(-1)).toBe('OVERLOADED');
	release();
	await first;
	const settled = await Promise.all(results);
	expect(settled).toEqual([...Array(8).fill('stored'), ...Array(4).fill('OVERLOADED')]);
	expect(a.notices().map(frame => frame.event)).toEqual(['document-resync']);
});

it('reads the store once for many mounts that open together', async () => {
	const admissionStore = logStore();
	const platform = mockPlatform();
	const board = live.doc({ topic, guard: () => true, admissionStore });
	await Promise.all(Array.from({ length: 200 }, (_, i) => editor(board, platform, i + 1)));
	expect(admissionStore.loads.length).toBeLessThan(5);
});

it('decides other editors while the guard of one is still waiting, and keeps that editor in order', async () => {
	const admissionStore = logStore();
	const platform = mockPlatform();
	const slow = Promise.withResolvers();
	let wait = false;
	const board = live.doc({ topic, admissionStore, guard: ctx => wait && ctx.user.id === 'user1' ? slow.promise : true });
	const a = await editor(board, platform, 1);
	const b = await editor(board, platform, 2);
	wait = true;
	const held = a.set('a1');
	wait = false;
	const after = a.set('a2');
	await b.set('b');
	expect(admissionStore.content()).toEqual({ b: true });
	slow.resolve(true);
	await Promise.all([held, after]);
	expect(admissionStore.content()).toEqual({ b: true, a1: true, a2: true });
});

it('stores edits that still wait when the last mount leaves', async () => {
	const admissionStore = logStore();
	const a = await editor(live.doc({ topic, guard: () => true, admissionStore }), mockPlatform(), 1);
	const release = hold(admissionStore);
	const first = a.set('first');
	const second = a.set('second');
	_drainCrdtOnClose(a.ctx.ws);
	release();
	await Promise.all([first, second]);
	expect(admissionStore.content()).toEqual({ first: true, second: true });
});

it('sends only what an edit adds, and the whole document after the store lost commits', async () => {
	const admissionStore = logStore();
	const platform = mockPlatform();
	const a = await editor(live.doc({ topic, guard: () => true, admissionStore }), platform, 1);
	await a.set('large', 'x'.repeat(20000));
	await a.set('small', 1);
	expect(admissionStore.sizes[0]).toBeGreaterThan(20000);
	expect(admissionStore.sizes[1]).toBeLessThan(100);
	// A failover can drop the commits it had not replicated yet.
	admissionStore.log.pop();
	await a.set('later', 2);
	expect(admissionStore.content()).toMatchObject({ small: 1, later: 2 });
	await a.set('last', 3);
	expect(admissionStore.sizes.at(-1)).toBeLessThan(100);
});

it('counts superseded values toward no limit', async () => {
	const admissionStore = logStore();
	const a = await editor(live.doc({ topic, guard: () => true, admissionStore, maxDocumentBytes: 400 }), mockPlatform(), 1);
	const release = hold(admissionStore);
	const results = [outcome(a.set('value', 0))];
	for (let i = 1; i <= 60; i++) results.push(outcome(a.set('value', i + 'x'.repeat(40))));
	release();
	expect(new Set(await Promise.all(results))).toEqual(new Set(['stored']));
	expect(Math.max(...admissionStore.sizes)).toBeLessThanOrEqual(400);
	expect(admissionStore.content()).toEqual({ value: '60' + 'x'.repeat(40) });
});

it.each(['deleted', 'created again'])('never writes a document back after it was %s in the store', async how => {
	const admissionStore = logStore();
	const platform = mockPlatform();
	const board = live.doc({ topic, guard: () => true, admissionStore });
	const a = await editor(board, platform, 1);
	await a.set('private');
	const other = logStore();
	if (how === 'created again') {
		const doc = new Y.Doc();
		doc.getMap('root').set('fresh', true);
		other.log.push({ revision: 'other.1', update: Y.encodeStateAsUpdate(doc) });
	}
	admissionStore.log = other.log;
	const expected = how === 'deleted' ? {} : { fresh: true };
	expect(await outcome(a.set('late'))).toBe('UNAVAILABLE');
	expect(admissionStore.content()).toEqual(expected);
	await expect(a.sync()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
	const b = await editor(board, platform, 2);
	expect(b.doc.getMap('root').toJSON()).toEqual(expected);
	await b.set('next');
	expect(admissionStore.content()).toEqual({ ...expected, next: true });
});

it('refuses a denied writer without holding back the edits before it', async () => {
	const admissionStore = logStore();
	let allowed = true;
	const board = live.doc({ topic, admissionStore, guard: () => ({ read: true, write: allowed }) });
	const a = await editor(board, mockPlatform(), 1);
	const kept = a.set('kept');
	allowed = false;
	await expect(a.set('denied')).rejects.toMatchObject({ code: 'FORBIDDEN' });
	await kept;
	expect(admissionStore.content()).toEqual({ kept: true });
	expect(a.notices().map(frame => [frame.event, frame.data.code])).toEqual([['document-refusal', 'FORBIDDEN']]);
});

it('passes an application refusal through and reports an unexpected validator failure', async () => {
	const onError = vi.fn();
	const failure = new TypeError('Private detail');
	const board = live.doc({ topic, guard: () => true, onError, validate(_ctx, doc) {
		if (doc.getMap('root').has('locked')) throw new LiveError('CARD_LOCKED', 'Card is locked');
		if (doc.getMap('root').has('broken')) throw failure;
	} });
	const a = await editor(board, mockPlatform(), 1);
	await expect(a.set('locked')).rejects.toMatchObject({ code: 'CARD_LOCKED', message: 'Card is locked' });
	const b = await editor(board, a.ctx.platform, 2);
	await expect(b.set('broken')).rejects.toMatchObject({ code: 'INTERNAL_ERROR', message: 'Document admission failed' });
	expect(onError.mock.calls).toEqual([[failure, { topic, op: 'validate' }]]);
	const c = await editor(board, a.ctx.platform, 3);
	await c.set('fine');
	await c.sync();
	expect(c.doc.getMap('root').toJSON()).toEqual({ fine: true });
});

it('classifies malformed updates as MALFORMED_UPDATE instead of missing earlier edits', async () => {
	const admissionStore = logStore();
	const platform = mockPlatform();
	const board = live.doc({ topic, guard: () => true, admissionStore });
	const a = await editor(board, platform, 1);
	for (const bad of [new TextEncoder().encode('not a yjs update'), new Uint8Array([1, 1, 1, 1])]) {
		await expect(a.send(bad)).rejects.toMatchObject({ code: 'MALFORMED_UPDATE' });
	}
	expect(a.notices().map(frame => [frame.event, frame.data.code])).toEqual([
		['document-refusal', 'MALFORMED_UPDATE'],
		['document-refusal', 'MALFORMED_UPDATE']
	]);
	expect(admissionStore.log).toEqual([]);
});

it('terminates binary search cleanly when a validator verdict flips mid-batch', async () => {
	let calls = 0;
	const board = live.doc({
		topic,
		guard: () => true,
		validate(_ctx, doc) {
			calls++;
			const size = doc.getMap('root').size;
			// Allow 2 on the first check, then tighten to 1 on subsequent checks.
			return calls <= 2 ? size <= 2 : size <= 1;
		}
	});
	const platform = mockPlatform();
	const a = await editor(board, platform, 1);
	const results = await Promise.all([
		outcome(a.set('k1')),
		outcome(a.set('k2')),
		outcome(a.set('k3')),
		outcome(a.set('k4'))
	]);
	// What the second check allowed is kept.
	expect(results).toEqual(['stored', 'stored', 'VALIDATION', 'UNAVAILABLE']);
	const b = await editor(board, platform, 2);
	expect(b.doc.getMap('root').toJSON()).toEqual({ k1: true, k2: true });
});

it('rebuilds scratch copies before serving an accepted prefix through the fallback after a trailing refusal without a store', async () => {
	const board = live.doc({
		topic,
		guard: () => true,
		validate(_ctx, doc) {
			return !doc.getMap('root').has('bad');
		}
	});
	const platform = mockPlatform();
	const a = await editor(board, platform, 1);
	const b = await editor(board, platform, 2);
	const rec = [..._crdtDecls.values()].at(-1);
	// Force serve() into its !result.ok fallback branch right after b's trailing group refusal drops state.scratch.
	const admitSpy = vi.spyOn(rec.authority, 'admitUpdate').mockReturnValueOnce({
		ok: false, applied: false, code: 'DOCUMENT_TOO_LARGE', limit: 400, actual: 420
	});
	const results = await Promise.all([
		outcome(a.set('ok', true)),
		outcome(b.set('bad', true))
	]);
	// Call 1 is serve() receiving !result.ok; Call 2 is the rec.merge(scratch.diff) fallback.
	expect(admitSpy).toHaveBeenCalledTimes(2);
	expect(results).toEqual(['stored', 'VALIDATION']);
	const c = await editor(board, platform, 3);
	expect(c.doc.getMap('root').toJSON()).toEqual({ ok: true });
});

it('never commits to admissionStore after document erasure interrupts staging', async () => {
	const commits = [];
	const admissionStore = {
		async load() { return null; },
		async commit(_topic, change) {
			commits.push(change);
			return true;
		}
	};
	const platform = mockPlatform();
	let triggerErase = true;
	let erased = 0;
	const board = live.doc({
		topic,
		guard: () => true,
		admissionStore,
		validate() {
			if (triggerErase) {
				triggerErase = false;
				// Synchronously triggers closeDocAdmissions (state.closed = true, controller.abort()) before commit().
				erased = _purgeCrdtDocs([topic]);
			}
			return true;
		}
	});
	const a = await editor(board, platform, 1);
	expect(await outcome(a.set('erased-write'))).toBe('UNAVAILABLE');
	expect(await erased).toBe(1);
	expect(commits).toEqual([]);
	// Verify a fresh mount works cleanly and does not hang on any aborted signal.
	const b = await editor(board, platform, 2);
	await b.set('after-erasure');
	expect(commits).toHaveLength(1);
});

it('refuses writes when dev HMR adds validate without admissionStore on a clustered document', async () => {
	const platform = mockPlatform();
	platform.crdt = {
		instanceId: 'w1',
		onMessage: () => () => {},
		relayUpdate: () => {},
		requestSync: () => {},
		sendSyncReply: () => {},
		acquirePersistDetailed: async () => ({ acquired: true, fresh: false })
	};
	const v1 = live.doc({ topic, guard: () => true });
	const a = await editor(v1, platform, 1);
	await a.set('before-hmr');
	_prepareHmr();
	live.doc({ topic, guard: () => true, validate: () => true });
	await expect(a.set('after-hmr')).rejects.toMatchObject({ code: 'UNAVAILABLE' });
});

/**
 * Count the copies of the document that the queue builds from here on, and the
 * reads of what they hold. A copy and an edit applied to it can take time.
 */
function countCopies({ clock, copyMs = 0, editMs = 0 } = {}) {
	const copies = { built: 0, read: 0 };
	for (const rec of _crdtDecls.values()) {
		const create = rec.createAuthority;
		rec.createAuthority = (options) => {
			copies.built++;
			const authority = create(options);
			const { stateVector, admitUpdate } = authority;
			authority.stateVector = name => { copies.read++; return stateVector(name); };
			authority.admitUpdate = (name, bytes, options) => {
				clock?.pass(options.source === 'cluster' ? copyMs : editMs);
				return admitUpdate(name, bytes, options);
			};
			return authority;
		};
	}
	return copies;
}

/** Stop the clock that ends a turn and brings an allowance back. */
function stopClock() {
	let now = 0;
	setRuntimeEnv({ clock: { monotonic: () => now } });
	return { pass: ms => { now += ms; } };
}

/** An edit that builds on nothing. */
function alone(key) {
	const doc = new Y.Doc();
	doc.getMap('root').set(key, true);
	return Y.encodeStateAsUpdate(doc);
}

const noBadKeys = (_ctx, doc) => ![...doc.getMap('root').keys()].some(key => key.startsWith('bad'));
it('answers a burst of edits that lack an earlier one without a copy of the document for each', async () => {
	const platform = mockPlatform();
	const board = live.doc({ topic, guard: () => true, validate: () => true });
	const a = await editor(board, platform, 1);
	await a.set('seed');
	const copies = countCopies();
	// The first edit never arrives, so each later one builds on something the server lacks.
	a.edit('lost');
	const late = Array.from({ length: 60 }, (_, i) => a.edit('late' + i));
	const answers = await Promise.all(late.map(bytes => outcome(a.send(bytes))));
	expect(new Set(answers)).toEqual(new Set(['UNAVAILABLE']));
	expect(copies.built).toBe(0);
	expect(a.notices().map(frame => [frame.event, frame.data.code])).toEqual([['document-resync', 'UNAVAILABLE']]);
	// The editor kept everything and uploads it with its next sync.
	const { missing } = await a.sync();
	await a.send(missing);
	const b = await editor(board, platform, 2);
	expect(Object.keys(b.doc.getMap('root').toJSON())).toHaveLength(62);
});

it('takes the upload of an editor who types on while it is on its way', async () => {
	const platform = mockPlatform();
	const board = live.doc({ topic, guard: () => true, validate: () => true });
	const a = await editor(board, platform, 1);
	await a.set('seed');
	const copies = countCopies();
	a.edit('lost');
	for (let i = 0; i < 20; i++) expect(await outcome(a.set('before' + i))).toBe('UNAVAILABLE');
	expect(a.notices()).toHaveLength(1);
	// These leave after the request to sync, but reach the server ahead of the upload.
	const { sv } = await a.sync();
	for (let i = 0; i < 5; i++) expect(await outcome(a.set('meanwhile' + i))).toBe('UNAVAILABLE');
	expect(await outcome(a.send(Y.encodeStateAsUpdate(a.doc, sv)))).toBe('stored');
	expect(await outcome(a.set('after'))).toBe('stored');
	expect(copies.built).toBe(0);
	const b = await editor(board, platform, 2);
	expect(b.doc.getMap('root').toJSON()).toEqual(a.doc.getMap('root').toJSON());
	expect(b.doc.getMap('root').size).toBe(28);
});

it('takes the edits that lack an earlier one when that comes in the same batch', async () => {
	const admissionStore = logStore();
	const platform = mockPlatform();
	const board = live.doc({ topic, guard: () => true, admissionStore, validate: () => true });
	const a = await editor(board, platform, 1);
	const release = hold(admissionStore);
	const first = a.set('first');
	await Promise.resolve();
	const [one, two, three] = ['one', 'two', 'three'].map(key => a.edit(key));
	const answers = [two, three, one, Y.encodeStateAsUpdate(a.doc)].map(bytes => outcome(a.send(bytes)));
	release();
	await first;
	expect(await Promise.all(answers)).toEqual(Array(4).fill('stored'));
	expect(admissionStore.content()).toEqual({ first: true, one: true, two: true, three: true });
	expect(a.notices()).toEqual([]);
});

/** Two inserts, each to the right of the other, so that neither can ever be applied. */
const circle = Uint8Array.from([2, 1, 12, 0, 132, 11, 0, 1, 97, 1, 11, 0, 132, 12, 0, 1, 98, 0]);
/** An insert to the right of the one that its writer made next. */
const backwards = Uint8Array.from([1, 2, 11, 0, 132, 11, 1, 1, 97, 4, 1, 1, 97, 1, 98, 0]);

it('refuses inserts that wait for each other and keeps the edits around them', async () => {
	const platform = mockPlatform();
	const board = live.doc({ topic, guard: () => true, validate: () => true });
	const a = await editor(board, platform, 1);
	const b = await editor(board, platform, 2);
	const doc = new Y.Doc();
	Y.applyUpdate(doc, circle);
	expect(doc.store.pendingStructs).not.toBeNull();
	expect(await Promise.all([a.set('one'), b.send(circle), a.set('two')].map(outcome))).toEqual(['stored', 'UNAVAILABLE', 'stored']);
	expect(await outcome(b.send(backwards))).toBe('MALFORMED_UPDATE');
	const c = await editor(board, platform, 3);
	expect(c.doc.getMap('root').toJSON()).toEqual({ one: true, two: true });
	expect(c.doc.store.pendingStructs).toBeNull();
});

it.each([
	['an earlier edit of its own', (doc, capture) => {
		capture(() => doc.getMap('root').set('lost', true));
		return capture(() => doc.getMap('root').set('late', true));
	}, 'UNAVAILABLE'],
	['text of another writer that never arrived', (doc, capture) => {
		const other = new Y.Doc();
		other.getText('text').insert(0, 'lost');
		Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
		return capture(() => doc.getText('text').insert(4, 'late'));
	}, 'UNAVAILABLE'],
	['the text of another writer that it was put in front of', (doc, capture) => {
		const other = new Y.Doc();
		other.getText('text').insert(0, 'lost');
		Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
		return capture(() => doc.getText('text').insert(0, 'late'));
	}, 'UNAVAILABLE'],
	['a list of another writer that never arrived', (doc, capture) => {
		const other = new Y.Doc();
		other.getMap('root').set('list', new Y.Array());
		Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
		return capture(() => doc.getMap('root').get('list').push(['late']));
	}, 'UNAVAILABLE'],
	['the content that it deletes', (doc, capture) => {
		const other = new Y.Doc();
		other.getText('text').insert(0, 'lost');
		Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
		return capture(() => doc.getText('text').delete(0, 4));
	// No later insert builds on a delete.
	}, 'stored']
])('refuses only the edits of a burst that build on the one that lacks %s', async (_what, lateEdit, after) => {
	const platform = mockPlatform();
	const board = live.doc({ topic, guard: () => true, validate: () => true });
	const a = await editor(board, platform, 1);
	const doc = new Y.Doc();
	const capture = change => {
		let bytes;
		const keep = update => { bytes = update; };
		doc.on('update', keep);
		change();
		doc.off('update', keep);
		return bytes;
	};
	const set = key => capture(() => doc.getMap('root').set(key, true));
	const burst = [set('one'), set('two'), lateEdit(doc, capture), set('after')];
	expect(await Promise.all(burst.map(bytes => outcome(a.send(bytes))))).toEqual(['stored', 'stored', 'UNAVAILABLE', after]);
	const b = await editor(board, platform, 2);
	expect(b.doc.getMap('root').toJSON()).toEqual({ one: true, two: true, ...(after === 'stored' ? { after: true } : {}) });
	expect([b.doc.store.pendingStructs, b.doc.store.pendingDs]).toEqual([null, null]);
});

it('asks its copy once what it holds', async () => {
	stopClock();
	const board = live.doc({ topic, guard: () => true, validate: () => true });
	const a = await editor(board, mockPlatform(), 1);
	const copies = countCopies();
	const burst = name => Promise.all(Array.from({ length: 40 }, (_, i) => outcome(a.set(i % 3 ? 'same' : name + i))));
	expect(new Set(await burst('a'))).toEqual(new Set(['stored']));
	expect(new Set(await burst('b'))).toEqual(new Set(['stored']));
	expect(copies).toEqual({ built: 1, read: 1 });
});

it('holds back only the writer whose refused edits cost too much', async () => {
	const clock = stopClock();
	const platform = mockPlatform();
	const board = live.doc({ topic, guard: () => true, validate: noBadKeys });
	const good = await editor(board, platform, 1);
	const bad = await editor(board, platform, 2);
	const copies = countCopies({ clock, copyMs: 30 });
	const answers = [];
	for (let i = 0; i < 40; i++) {
		answers.push(await outcome(bad.send(alone('bad' + i))));
		expect(await outcome(good.set('good' + i))).toBe('stored');
	}
	// 100 ms in a row at 30 ms for each new copy.
	expect(answers).toEqual([...Array(5).fill('VALIDATION'), ...Array(35).fill('UNAVAILABLE')]);
	expect(copies.built).toBe(6);
	expect(good.notices()).toEqual([]);
	// Later it hears a verdict again.
	clock.pass(1000);
	expect(await outcome(bad.send(alone('bad')))).toBe('VALIDATION');
	const reader = await editor(board, platform, 99);
	expect(Object.keys(reader.doc.getMap('root').toJSON())).toHaveLength(40);
});

it('counts the refused edits of a connection over all its documents and mounts', async () => {
	const clock = stopClock();
	const platform = mockPlatform();
	const board = live.doc({ topic: (_ctx, name) => name, guard: () => true, validate: noBadKeys });
	const ctx = { platform, ws: mockWs({ id: 'a' }), user: { id: 'a' }, abortSignal: new AbortController().signal };
	const other = { platform, ws: mockWs({ id: 'b' }), user: { id: 'b' }, abortSignal: new AbortController().signal };
	await board.__docSync(ctx, 'open', [], 1);
	const copies = countCopies({ clock, copyMs: 30 });
	const answers = [];
	for (let i = 0; i < 30; i++) {
		// A new document or a new mount each time.
		const name = i % 2 ? 'same' : 'doc' + i;
		await board.__docSync(ctx, name, [], i + 2);
		answers.push(await outcome(board.__docUpdate(ctx, name, alone('good'), i + 2)), await outcome(board.__docUpdate(ctx, name, alone('bad'), i + 2)),
			await outcome(board.__docUpdate(ctx, name, alone('next'), i + 2)));
		await board.__docClose(ctx, name, i + 2);
	}
	expect(answers.filter(answer => answer === 'VALIDATION').length).toBeLessThan(6);
	expect(answers.at(-1)).toBe('UNAVAILABLE');
	expect(copies.built).toBeLessThan(12);
	await board.__docSync(other, 'open', [], 1);
	expect(await outcome(board.__docUpdate(other, 'open', alone('good'), 1))).toBe('stored');
});

it('decides a writer with a refused edit after the others', async () => {
	const clock = stopClock();
	const admissionStore = logStore();
	const platform = mockPlatform();
	const verdicts = [];
	const board = live.doc({ topic, guard: () => true, admissionStore, validate(ctx, doc) {
		verdicts.push(noBadKeys(ctx, doc));
		return verdicts.at(-1);
	} });
	const bad = await editor(board, platform, 1);
	const good = await editor(board, platform, 2);
	countCopies({ clock, copyMs: 5 });
	await good.set('seed');
	expect(await outcome(bad.send(alone('bad')))).toBe('VALIDATION');
	expect(await outcome(good.set('one'))).toBe('stored');
	const release = hold(admissionStore);
	const first = good.set('first');
	await expect.poll(() => verdicts).toEqual([true, false, true, true]);
	const late = outcome(bad.send(alone('bad again')));
	const beside = good.set('two');
	const { commit } = admissionStore;
	let before;
	admissionStore.commit = (...args) => {
		before ??= [...verdicts];
		return commit(...args);
	};
	release();
	await Promise.all([first, beside]);
	// It was stored before the other one was looked at.
	expect(before).toEqual([true, false, true, true, true]);
	expect(admissionStore.content()).toEqual({ seed: true, one: true, first: true, two: true });
	expect(await late).toBe('VALIDATION');
});

it('gives each writer a share of the queue', async () => {
	const admissionStore = logStore();
	const platform = mockPlatform();
	const board = live.doc({ topic, guard: () => true, admissionStore, maxDocumentBytes: 8 << 20 });
	const a = await editor(board, platform, 1);
	const b = await editor(board, platform, 2);
	const c = await editor(board, platform, 3);
	const d = await editor(board, platform, 4);
	const release = hold(admissionStore);
	const first = b.set('first');
	await expect.poll(() => admissionStore.begun).toBe(1);
	const burst = Array.from({ length: 12 }, (_, i) => outcome(a.set('k' + i, 'x'.repeat(250000))));
	expect(await burst.at(-1)).toBe('OVERLOADED');
	const beside = b.set('beside');
	// All writers together have twice as much, and one edit each beyond that.
	const others = Array.from({ length: 10 }, (_, i) => outcome((i < 8 ? c : d).set('c' + i, 'x'.repeat(250000))));
	expect(await others.at(-1)).toBe('OVERLOADED');
	release();
	await Promise.all([first, beside]);
	expect(await Promise.all(others)).toEqual([...Array(9).fill('stored'), 'OVERLOADED']);
	expect(await Promise.all(burst)).toEqual([...Array(8).fill('stored'), ...Array(4).fill('OVERLOADED')]);
	expect(b.notices()).toEqual([]);
	// What was decided makes room.
	expect(await Promise.all(Array.from({ length: 8 }, (_, i) => outcome(b.set('m' + i, 'x'.repeat(250000)))))).toEqual(Array(8).fill('stored'));
	expect(Object.keys(admissionStore.content())).toHaveLength(27);
});

it('stops the refused edits of a connection in many documents at once', async () => {
	const clock = stopClock();
	const platform = mockPlatform();
	const board = live.doc({ topic: (_ctx, name) => name, guard: () => true, validate: noBadKeys });
	const ctx = { platform, ws: mockWs({ id: 'a' }), user: { id: 'a' }, abortSignal: new AbortController().signal };
	for (let i = 0; i < 20; i++) {
		await board.__docSync(ctx, 'doc' + i, [], 1);
		await board.__docUpdate(ctx, 'doc' + i, alone('seed'), 1);
	}
	countCopies({ clock, copyMs: 30 });
	const answers = await Promise.all(Array.from({ length: 40 }, (_, i) => outcome(board.__docUpdate(ctx, 'doc' + i % 20, alone('bad' + i), 1))));
	// 100 ms at 30 ms for each new copy, however many wait for one.
	expect(answers.filter(answer => answer === 'VALIDATION')).toHaveLength(4);
	expect(new Set(answers)).toEqual(new Set(['VALIDATION', 'UNAVAILABLE']));
});

it('lets other work run between copies of large documents', async () => {
	const clock = stopClock();
	const platform = mockPlatform();
	const board = live.doc({ topic: (_ctx, name) => name, guard: () => true, validate: noBadKeys });
	const names = ['a', 'b', 'c', 'd'];
	const editors = names.map(name => ({ platform, ws: mockWs({ id: name }), user: { id: name }, abortSignal: new AbortController().signal }));
	for (const [i, name] of names.entries()) {
		await board.__docSync(editors[i], name, [], 1);
		await board.__docUpdate(editors[i], name, alone('seed'), 1);
		expect(await outcome(board.__docUpdate(editors[i], name, alone('bad'), 1))).toBe('VALIDATION');
	}
	let turn = 0, running = true;
	const count = () => { turn++; if (running) setImmediate(count); };
	setImmediate(count);
	const turns = [];
	countCopies({ clock: { pass(ms) { if (ms) turns.push(turn); clock.pass(ms); } }, copyMs: 30 });
	expect(await Promise.all(names.map((name, i) => outcome(board.__docUpdate(editors[i], name, alone('good'), 1))))).toEqual(Array(4).fill('stored'));
	running = false;
	expect(new Set(turns).size).toBe(4);
});

it('knows what another worker stored and what waited in the document before', async () => {
	const admissionStore = logStore();
	const platform = mockPlatform();
	const stored = await editor(live.doc({ topic, guard: () => true, admissionStore }), platform, 1);
	await stored.set('first');
	stored.edit('lost');
	expect(await outcome(stored.set('late'))).toBe('UNAVAILABLE');
	const peer = new Y.Doc();
	peer.getText('text').insert(0, 'peer');
	admissionStore.log.push({ revision: admissionStore.log.at(-1).revision.split('.')[0] + '.peer', update: Y.encodeStateAsUpdate(peer) });
	await stored.sync();
	stored.doc.getText('text').insert(4, '!');
	expect(await outcome(stored.send((await stored.sync()).missing))).toBe('stored');

	_resetCrdt();
	_prepareHmr();
	const a = await editor(live.doc({ topic, guard: () => true }), platform, 2);
	const lost = a.edit('lost');
	await a.set('late');
	_prepareHmr();
	const checked = live.doc({ topic, guard: () => true, validate: () => true });
	expect(await outcome(a.send(lost))).toBe('stored');
	// The edit that waited is part of the document now, and this one builds on it.
	expect(await outcome(a.set('next'))).toBe('stored');
	const reader = await editor(checked, platform, 3);
	expect(reader.doc.getMap('root').toJSON()).toEqual({ lost: true, late: true, next: true });
});

it('lets the others in between the edits of a long burst', async () => {
	const clock = stopClock();
	const admissionStore = logStore();
	const platform = mockPlatform();
	const board = live.doc({ topic, guard: () => true, admissionStore, validate: noBadKeys });
	const a = await editor(board, platform, 1);
	const a2 = await editor(board, platform, 3);
	a2.ctx.ws = a.ctx.ws;
	await a2.sync();
	const b = await editor(board, platform, 2);
	countCopies({ clock, editMs: 1 });
	const release = hold(admissionStore);
	const first = a.set('first');
	const burst = [];
	for (let i = 0; i < 100; i++) burst.push(outcome(a.set(i === 70 ? 'bad' : 'a' + i)), outcome(a2.set('c' + i)));
	const beside = b.set('b');
	release();
	await first;
	await beside;
	// One turn of the others came first, and it was cut short.
	expect(admissionStore.log.length).toBeLessThanOrEqual(3);
	expect(Object.keys(admissionStore.content()).length).toBeLessThan(50);
	const answers = await Promise.all(burst);
	const ofA = answers.filter((_, i) => i % 2 === 0), ofC = answers.filter((_, i) => i % 2 === 1);
	expect(ofA).toEqual([...Array(70).fill('stored'), 'VALIDATION', ...Array(29).fill('UNAVAILABLE')]);
	expect(ofC).toEqual(Array(100).fill('stored'));
	expect(Object.keys(admissionStore.content())).toHaveLength(172);
	expect(admissionStore.log.length).toBeGreaterThan(8);
});

it('sends nobody back when edits to a small document are refused', async () => {
	stopClock();
	const platform = mockPlatform();
	const board = live.doc({ topic, guard: () => true, validate: noBadKeys });
	const good = await editor(board, platform, 1);
	for (let id = 2; id <= 41; id++) {
		const other = await editor(board, platform, id);
		expect(await Promise.all([outcome(good.set('good' + id)), outcome(other.set('bad' + id))])).toEqual(['stored', 'VALIDATION']);
	}
});

it('counts only refused edits, not the copies built after another worker committed', async () => {
	const clock = stopClock();
	// A store may answer with the whole document every time.
	const admissionStore = logStore();
	const { load } = admissionStore;
	admissionStore.load = async (name) => load(name, { since: null });
	const a = await editor(live.doc({ topic, guard: () => true, admissionStore, validate: noBadKeys }), mockPlatform(), 1);
	await a.set('seed');
	const copies = countCopies({ clock, copyMs: 60 });
	expect(await outcome(a.send(alone('bad')))).toBe('VALIDATION');
	const peer = new Y.Doc();
	for (let i = 0; i < 12; i++) {
		peer.getMap('root').set('peer' + i, true);
		admissionStore.log.push({ revision: admissionStore.log.at(-1).revision.split('.')[0] + '.peer' + i, update: Y.encodeStateAsUpdate(peer) });
		expect(await outcome(a.set('own' + i))).toBe('stored');
	}
	expect(copies.built).toBeGreaterThan(12);
});

/** A document in which no more edits can wait for an earlier one, as in an adapter with a bound for them. */
function noRoomToWait(authority) {
	const { admitUpdate } = authority;
	authority.admitUpdate = (name, bytes, options) => {
		const copy = new Y.Doc();
		Y.applyUpdate(copy, authority.diff(name, null));
		Y.applyUpdate(copy, Uint8Array.from(bytes));
		const waits = copy.store.pendingStructs !== null;
		copy.destroy();
		if (waits) return { ok: false, applied: false, bytes: null, code: 'UPDATE_TOO_COMPLEX', limit: 1024, actual: 1025 };
		return admitUpdate(name, bytes, options);
	};
	return authority;
}

const events = editor => editor.notices().map(frame => [frame.event, frame.data.code]);
const resync = ['document-resync', 'UPDATE_TOO_COMPLEX'];

it('keeps the edits of an editor when one comes before its predecessor and cannot wait', async () => {
	const platform = mockPlatform();
	const board = live.doc({ topic, guard: () => true });
	const a = await editor(board, platform, 1);
	noRoomToWait([..._crdtDecls.values()].at(-1).authority);
	expect(await outcome(a.set('one'))).toBe('stored');
	a.edit('two');
	expect(await outcome(a.set('three'))).toBe('UPDATE_TOO_COMPLEX');
	expect(await outcome(a.set('four'))).toBe('UPDATE_TOO_COMPLEX');
	expect(events(a)).toEqual([resync]);
	const { missing } = await a.sync();
	// Typed before the answer arrived, so it reaches the server ahead of the upload.
	expect(await outcome(a.set('five'))).toBe('UPDATE_TOO_COMPLEX');
	expect(await outcome(a.set('six'))).toBe('UPDATE_TOO_COMPLEX');
	expect(await outcome(a.send(missing))).toBe('stored');
	const again = await a.sync();
	expect(await outcome(a.send(again.missing))).toBe('stored');
	expect(events(a)).toEqual([resync, resync]);
	const b = await editor(board, platform, 2);
	expect(b.doc.getMap('root').toJSON()).toEqual({ one: true, two: true, three: true, four: true, five: true, six: true });
	// Taken edits start the count again.
	a.edit('seven');
	expect(await outcome(a.set('eight'))).toBe('UPDATE_TOO_COMPLEX');
	expect(events(a)).toEqual([resync, resync, resync]);
});

it('refuses an editor for good that has nothing else to send after two syncs', async () => {
	const board = live.doc({ topic, guard: () => true });
	const a = await editor(board, mockPlatform(), 1);
	noRoomToWait([..._crdtDecls.values()].at(-1).authority);
	a.edit('lost');
	for (let i = 0; i < 2; i++) {
		expect(await outcome(a.set('late' + i))).toBe('UPDATE_TOO_COMPLEX');
		await a.sync();
	}
	expect(events(a)).toEqual([resync, resync]);
	expect(await outcome(a.set('late'))).toBe('UPDATE_TOO_COMPLEX');
	expect(events(a)).toEqual([resync, resync, ['document-refusal', 'UPDATE_TOO_COMPLEX']]);
});

it('refuses an update at once that is too complex by itself', async () => {
	const board = live.doc({ topic, guard: () => true });
	const a = await editor(board, mockPlatform(), 1);
	await a.set('one');
	const rec = [..._crdtDecls.values()].at(-1);
	vi.spyOn(rec.authority, 'admitUpdate').mockReturnValueOnce({ ok: false, applied: false, bytes: null, code: 'UPDATE_TOO_COMPLEX', limit: 1024, actual: 1025 });
	expect(await outcome(a.set('two'))).toBe('UPDATE_TOO_COMPLEX');
	expect(events(a)).toEqual([['document-refusal', 'UPDATE_TOO_COMPLEX']]);
});

it('asks for a sync instead of refusing a validated edit that cannot wait', async () => {
	const board = live.doc({ topic, guard: () => true, validate: () => true });
	const a = await editor(board, mockPlatform(), 1);
	const rec = [..._crdtDecls.values()].at(-1);
	const create = rec.createAuthority;
	rec.createAuthority = options => noRoomToWait(create(options));
	const one = a.edit('one');
	a.edit('lost');
	const late = a.edit('late');
	expect(await Promise.all([outcome(a.send(one)), outcome(a.send(late))])).toEqual(['stored', 'UNAVAILABLE']);
	expect(events(a)).toEqual([['document-resync', 'UNAVAILABLE']]);
	const { missing } = await a.sync();
	expect(await outcome(a.send(missing))).toBe('stored');
});
