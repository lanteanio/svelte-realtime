import { setImmediate as nextTurn } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { live, configureForget, _prepareHmr, _restoreHmr, _resetCrdt } from '../src/server.js';
import { _drainCrdtOnClose, _crdtDecls } from '../src/server/crdt.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';

const topic = 'board';
const erase = () => live.forget('former', { tenantId: null, cascade: { crdt: [topic] } });

afterEach(() => { _resetCrdt(); configureForget(null); });

function client(id, platform = mockPlatform()) {
	return { platform, ws: mockWs({ id }), user: { id }, abortSignal: new AbortController().signal };
}

function edit(key) {
	const doc = new Y.Doc();
	doc.getMap('root').set(key, true);
	const bytes = Y.encodeStateAsUpdate(doc);
	doc.destroy();
	return bytes;
}

/** The smallest correct store: one full snapshot and its revision. */
function memoryStore() {
	const store = {
		state: null,
		load: () => store.state && { revision: store.state.revision, updates: [store.state.bytes], complete: true },
		commit(_name, { expected, revision, snapshot }) {
			if ((store.state?.revision ?? null) !== expected) return false;
			store.state = { revision, bytes: snapshot() };
			return true;
		}
	};
	return store;
}

async function read(board, ctx, id) {
	const { diff } = await board.__docSync(ctx, [0], id);
	const doc = new Y.Doc();
	try {
		Y.applyUpdate(doc, Buffer.from(diff, 'base64'));
		return doc.getMap('root').toJSON();
	} finally { doc.destroy(); }
}

it.each(['mount', 'socket'])('an erased writer cannot commit or release a new replica on %s close', async close => {
	const former = client('former');
	const next = client('next', former.platform);
	const admissionStore = memoryStore();
	const board = live.doc({ topic, guard: () => true, validate: () => true, admissionStore });
	await read(board, former, 21);
	await expect(erase()).resolves.toMatchObject({ ok: true, surfaces: { crdtDocs: 1 } });
	await board.__docUpdate(former, edit('late'), 21);
	expect(admissionStore.state).toBeNull();
	expect(await read(board, next, 22)).toEqual({});
	await board.__docUpdate(former, edit('stale'), 21);
	expect(admissionStore.state).toBeNull();
	const held = Array.from(Y.encodeStateVectorFromUpdate(edit('stale')));
	await expect(board.__docSync(former, held, 21)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
	if (close === 'mount') await board.__docClose(former, 21);
	else _drainCrdtOnClose(former.ws);
	await nextTurn(); // Let an erroneous last-reference release unload the replica.
	await board.__docUpdate(next, edit('current'), 22);
	expect(await read(board, next, 22)).toEqual({ current: true });
});

it('an erased writer that starts again empty takes part in the new document', async () => {
	const former = client('former');
	const next = client('next', former.platform);
	const board = live.doc({ topic, guard: () => true, validate: () => true, admissionStore: memoryStore() });
	await read(board, former, 21);
	await erase();
	expect(former.platform.sent).toEqual([expect.objectContaining({
		topic: '__realtime', event: 'document-refusal', data: { topic, mountId: 21, code: 'UNAVAILABLE', message: 'Reopen the document after erasure' }
	})]);
	expect(await read(board, former, 21)).toEqual({});
	expect(await read(board, next, 22)).toEqual({});
	await board.__docUpdate(former, edit('again'), 21);
	expect(await read(board, next, 22)).toEqual({ again: true });
	_drainCrdtOnClose(former.ws);
	await board.__docUpdate(next, edit('current'), 22);
	expect(await read(board, next, 22)).toEqual({ again: true, current: true });
});

it.each([true, false])('cannot report successful erasure while an already issued document commit is pending (time limit: %s)', async limited => {
	configureForget({ timeoutMs: limited ? 20 : null });
	const ctx = client('former');
	const issued = Promise.withResolvers();
	const drain = Promise.withResolvers();
	const admissionStore = memoryStore();
	const board = live.doc({
		topic, guard: () => true,
		admissionStore: {
			load: admissionStore.load,
			async commit(name, change) {
				const whole = change.snapshot();
				issued.resolve();
				await drain.promise; // Storage can complete an issued command despite cancellation.
				return admissionStore.commit(name, { ...change, snapshot: () => whole });
			}
		}
	});
	await read(board, ctx, 21);
	const write = board.__docUpdate(ctx, edit('pending'), 21).catch(error => error);
	await issued.promise;
	const erased = erase().then(({ surfaces }) => ({ surfaces, stored: admissionStore.state }), ({ code }) => code);
	try {
		await expect(write).resolves.toMatchObject({ code: 'UNAVAILABLE' });
		if (limited) expect(await erased).toBe('FORGET_INCOMPLETE');
		expect(admissionStore.state).toBeNull();
	} finally { drain.resolve(); }
	if (limited) await expect(erase()).resolves.toMatchObject({ ok: true });
	else expect(await erased).toMatchObject({ surfaces: { crdtDocs: 1 }, stored: { bytes: expect.anything() } });
	admissionStore.state = null; // The application removes the durable snapshot afterwards.
	expect(await read(board, client('next', ctx.platform), 22)).toEqual({});
});

it.each(['limits', 'validate', 'store'])('keeps unsaved state and accepts the first edit after a %s reload', async mode => {
	const ctx = client('writer');
	const shared = memoryStore();
	const calls = [];
	function declare(revision) {
		return live.doc({
			topic, guard: () => true,
			maxDocumentBytes: mode === 'limits' ? 1000 * revision : 2000,
			...(mode === 'validate' && { validate() { calls.push(revision); return true; } }),
			...(mode === 'store' && { admissionStore: { load: shared.load, commit(...args) {
				calls.push(revision);
				return shared.commit(...args);
			} } })
		});
	}
	const first = declare(1);
	await read(first, ctx, 21);
	await first.__docUpdate(ctx, edit('before'), 21);
	_prepareHmr();
	const next = declare(2);
	await next.__docUpdate(ctx, edit('after'), 21);
	expect(await read(next, ctx, 21)).toEqual({ before: true, after: true });
	if (mode !== 'limits') expect(calls).toEqual([1, 2]);
});

it('follows a validator that hot reload removes and restores on a held mount', async () => {
	const ctx = client('writer');
	const seen = [];
	const board = live.doc({ topic, guard: () => true, validate(_ctx, doc) {
		seen.push(Object.keys(doc.getMap('root').toJSON()).sort());
		return !doc.getMap('root').has('refused');
	} });
	await read(board, ctx, 21);
	await board.__docUpdate(ctx, edit('checked'), 21);
	const original = _prepareHmr();
	try {
		const replaced = live.doc({ topic, guard: () => true });
		await replaced.__docUpdate(ctx, edit('changed'), 21);
		expect(await read(replaced, ctx, 21)).toEqual({ checked: true, changed: true });
	} finally { _restoreHmr(original); }
	await expect(board.__docUpdate(ctx, edit('refused'), 21)).rejects.toMatchObject({ code: 'VALIDATION' });
	expect(await read(board, ctx, 21)).toEqual({ checked: true, changed: true });
	// The edit that passed no validator is in the document the next one sees.
	expect(seen).toEqual([['checked'], ['changed', 'checked', 'refused']]);
});

it('stores what was edited while a reload had removed the shared store', async () => {
	const ctx = client('writer');
	const admissionStore = memoryStore();
	const board = live.doc({ topic, guard: () => true, admissionStore });
	await read(board, ctx, 21);
	await board.__docUpdate(ctx, edit('stored'), 21);
	const original = _prepareHmr();
	const replaced = live.doc({ topic, guard: () => true });
	await replaced.__docUpdate(ctx, edit('local'), 21);
	_restoreHmr(original);
	await board.__docUpdate(ctx, edit('after'), 21);
	const doc = new Y.Doc();
	Y.applyUpdate(doc, admissionStore.state.bytes);
	expect(doc.getMap('root').toJSON()).toEqual({ stored: true, local: true, after: true });
	doc.destroy();
});

describe.each([['without a validator', {}], ['with a validator', { validate: () => true }]])('an edit whose view closes while its guard still decides, %s', (_kind, options) => {
	it.each([
		['is applied when the guard says yes', { late: true }, {}],
		['is stopped when the guard says no', {}, { allowed: false }],
		['is stopped when the connection loses write access meanwhile', {}, {
			async meanwhile(test) {
				test.answer = { read: true, write: false };
				// This view opens once the edits of the closing one are decided.
				void read(test.board, test.writer, 23);
				for (let i = 0; i < 5; i++) await nextTurn();
			}
		}],
		['is stopped by an erasure', {}, {
			async meanwhile(test) {
				expect(await erase()).toMatchObject({ ok: true, surfaces: { crdtDocs: 1 } });
				test.reader = client('next', test.writer.platform);
				await read(test.board, test.reader, 24);
			}
		}],
		['is stopped by a reload', {}, {
			meanwhile(test) {
				_prepareHmr();
				test.board = test.declare();
			}
		}],
		['is decided although the tab is closed', { late: true }, { meanwhile(test) { _drainCrdtOnClose(test.writer.ws, 1001); } }],
		['is refused although the tab is closed', {}, { allowed: false, meanwhile(test) { _drainCrdtOnClose(test.writer.ws, 1001); } }],
		['is stopped by a revoked connection', {}, { meanwhile(test) { _drainCrdtOnClose(test.writer.ws, 4403); } }]
	])('%s', async (_name, left, { allowed = true, meanwhile }) => {
		const writer = client('writer'), decision = Promise.withResolvers();
		const test = { writer, reader: client('reader', writer.platform), answer: true, declare: () => live.doc({ topic, guard: () => test.answer, ...options }) };
		test.board = test.declare();
		const { board } = test;
		await read(board, writer, 21);
		await read(board, test.reader, 24);
		test.answer = decision.promise;
		const calls = [board.__docUpdate(writer, edit('late'), 21), board.__docClose(writer, 21)];
		test.answer = true;
		await meanwhile?.(test);
		decision.resolve(allowed);
		await Promise.allSettled(calls);
		test.answer = true;
		expect(await read(test.board, test.reader, 24)).toEqual(left);
		// The view is closed: nothing it sends now counts.
		await Promise.allSettled([test.board.__docUpdate(writer, edit('later'), 21)]);
		expect(await read(test.board, test.reader, 24)).toEqual(left);
	});
});

it.each([['a guard', {}], ['a guard and a validator', { validate: () => true }]])('opens the next view with what was typed in the one that closes, with %s', async (_kind, options) => {
	const writer = client('writer'), reader = client('reader', writer.platform), decision = Promise.withResolvers();
	let answer = true;
	const board = live.doc({ topic, guard: () => answer, ...options });
	await read(board, writer, 21);
	await read(board, reader, 24);
	answer = decision.promise;
	const calls = [board.__docUpdate(writer, edit('typed'), 21), board.__docClose(writer, 21)];
	answer = true;
	const next = read(board, writer, 22);
	for (let i = 0; i < 5; i++) await nextTurn();
	decision.resolve(true);
	expect(await next).toEqual({ typed: true });
	await Promise.all(calls);
	await board.__docUpdate(writer, edit('more'), 22);
	expect(await read(board, reader, 24)).toEqual({ typed: true, more: true });
});

it('does not open a view on a document that was erased while the one before it closed', async () => {
	const writer = client('writer'), decision = Promise.withResolvers();
	let answer = true;
	const board = live.doc({ topic, guard: () => answer });
	await read(board, writer, 21);
	answer = decision.promise;
	const calls = [board.__docUpdate(writer, edit('typed'), 21), board.__docClose(writer, 21)];
	answer = true;
	const next = read(board, writer, 22);
	const refused = expect(next).rejects.toMatchObject({ code: 'UNAVAILABLE' });
	for (let i = 0; i < 5; i++) await nextTurn();
	await erase();
	decision.resolve(true);
	await Promise.all([refused, ...calls]);
	// Nothing keeps the document loaded.
	expect([..._crdtDecls.values()].some(({ authority }) => authority?.has(topic))).toBe(false);
	expect(await read(board, writer, 22)).toEqual({});
});

it('keeps the document of a new view when the one before it closes a second time', async () => {
	const writer = client('writer'), first = Promise.withResolvers(), second = Promise.withResolvers();
	let answer = true;
	const board = live.doc({ topic, guard: () => answer });
	await read(board, writer, 21);
	/** An edit that waits for its guard, and the close behind it. */
	const leave = (decision, key) => {
		answer = decision.promise;
		const calls = [board.__docUpdate(writer, edit(key), 21), board.__docClose(writer, 21)];
		answer = true;
		return Promise.allSettled(calls);
	};
	const left = leave(first, 'one');
	const next = read(board, writer, 22);
	for (let i = 0; i < 5; i++) await nextTurn();
	const leftAgain = leave(second, 'two');
	first.resolve(true);
	await left;
	await next;
	// The second close belongs to a document this connection has let go of.
	second.resolve(false);
	await leftAgain;
	await board.__docUpdate(writer, edit('new'), 22);
	expect(await read(board, client('reader', writer.platform), 24)).toEqual({ one: true, new: true });
});

it.each([['a guard', {}], ['a guard and a validator', { validate: () => true }]])('answers a sync and closes a view although a guard never does, with %s', async (_kind, options) => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	try {
		const writer = client('writer'), decision = Promise.withResolvers();
		let answer = true;
		const board = live.doc({ topic, guard: () => answer, ...options });
		await read(board, writer, 21);
		const hang = (gate, key, id) => {
			answer = gate;
			void board.__docUpdate(writer, edit(key), id).catch(() => {});
			answer = true;
		};
		hang(decision.promise, 'lost', 21);
		// Edits behind it do not wait for ever either.
		const behind = board.__docUpdate(writer, edit('behind'), 21);
		const synced = read(board, writer, 21);
		await vi.advanceTimersByTimeAsync(11_000);
		await behind;
		expect(await synced).toEqual({ behind: true });
		// The page sends it again, and nothing waits for the first one any more.
		await board.__docUpdate(writer, edit('again'), 21);
		expect(await read(board, writer, 21)).toEqual({ behind: true, again: true });
		// The guard is still the one that decides.
		decision.resolve(false);
		await nextTurn();
		expect(await read(board, writer, 21)).toEqual({ behind: true, again: true });
		hang(new Promise(() => {}), 'last', 21);
		const closed = board.__docClose(writer, 21);
		await vi.advanceTimersByTimeAsync(11_000);
		await closed;
		expect(await read(board, writer, 22)).not.toHaveProperty('last');
	} finally { vi.useRealTimers(); }
});

it('keeps an authorized write in flight when another writable mount joins the same socket', async () => {
	const ctx = client('writer');
	const entered = Promise.withResolvers();
	const allow = Promise.withResolvers();
	let holdNext = false;
	const board = live.doc({
		topic, validate: () => true,
		guard() {
			if (!holdNext) return true;
			holdNext = false;
			entered.resolve();
			return allow.promise;
		}
	});
	await read(board, ctx, 21);
	holdNext = true;
	const write = board.__docUpdate(ctx, edit('approved'), 21);
	await entered.promise;
	try { expect(await read(board, ctx, 22)).toEqual({}); }
	finally { allow.resolve(true); }
	await write;
	await board.__docClose(ctx, 21);
	expect(await read(board, ctx, 22)).toEqual({ approved: true });
});

it('asks a page once to sync, until the answer that takes in what it lacks', async () => {
	const ctx = client('writer');
	let guard = () => true;
	const board = live.doc({ topic, guard: () => guard() });
	await read(board, ctx, 21);
	const notices = () => ctx.platform.sent.filter(({ event }) => event === 'document-resync').length;
	const fail = async key => {
		guard = () => { throw new Error('down'); };
		await expect(board.__docUpdate(ctx, edit(key), 21)).rejects.toThrow('down');
	};
	await fail('first');
	expect(notices()).toBe(1);

	// The sync waits for an edit before it. A page that waits for an answer does
	// not ask again, so a notice now would be lost and silence all later ones.
	const check = Promise.withResolvers();
	guard = () => check.promise;
	const slow = board.__docUpdate(ctx, edit('slow'), 21);
	guard = () => true;
	const answer = read(board, ctx, 21);
	await nextTurn();
	await fail('second');
	expect(notices()).toBe(1);
	guard = () => true;
	check.resolve(true);
	await Promise.all([slow, answer]);

	await fail('third');
	expect(notices()).toBe(2);
});
