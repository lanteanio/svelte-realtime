import { setImmediate as nextTurn } from 'node:timers/promises';
import { afterEach, expect, it } from 'vitest';
import * as Y from 'yjs';
import { live, _prepareHmr, _restoreHmr, _resetCrdt } from '../src/server.js';
import { _drainCrdtOnClose } from '../src/server/crdt.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';

const topic = 'board';
const erase = () => live.forget('former', { tenantId: null, cascade: { crdt: [topic] } });

afterEach(() => _resetCrdt());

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

async function read(board, ctx, id) {
	const { diff } = await board.__docSync(ctx, [0], id);
	const doc = new Y.Doc();
	try {
		Y.applyUpdate(doc, Uint8Array.from(diff));
		return doc.getMap('root').toJSON();
	} finally { doc.destroy(); }
}

it.each(['mount', 'socket'])('an erased writer cannot commit or release a new replica on %s close', async close => {
	const former = client('former');
	const next = client('next', former.platform);
	let stored = null;
	const board = live.doc({
		topic, guard: () => true, validate: () => true,
		admissionStore: {
			load: () => stored,
			compareAndSet(_name, expected, bytes) {
				if (stored !== expected) return false;
				stored = bytes;
				return true;
			}
		}
	});
	await read(board, former, 21);
	await expect(erase()).resolves.toMatchObject({ ok: true, surfaces: { crdtDocs: 1 } });
	await board.__docUpdate(former, edit('late'), 21);
	expect(stored).toBeNull();
	expect(await read(board, next, 22)).toEqual({});
	await board.__docUpdate(former, edit('stale'), 21);
	expect(stored).toBeNull();
	await expect(read(board, former, 21)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
	if (close === 'mount') await board.__docClose(former, 21);
	else _drainCrdtOnClose(former.ws);
	await nextTurn(); // Let an erroneous last-reference release unload the replica.
	await board.__docUpdate(next, edit('current'), 22);
	expect(await read(board, next, 22)).toEqual({ current: true });
});

it('cannot report successful erasure while an already issued document commit is pending', async () => {
	const ctx = client('former');
	const issued = Promise.withResolvers();
	const drain = Promise.withResolvers();
	let stored = null;
	const board = live.doc({
		topic, guard: () => true,
		admissionStore: {
			load: () => stored,
			async compareAndSet(_name, _expected, bytes) {
				issued.resolve();
				await drain.promise; // Storage can complete an issued command despite cancellation.
				stored = bytes;
				return true;
			}
		}
	});
	await read(board, ctx, 21);
	const write = board.__docUpdate(ctx, edit('pending'), 21).catch(error => error);
	await issued.promise;
	try {
		await expect(erase()).rejects.toMatchObject({ code: 'FORGET_INCOMPLETE' });
		expect(stored).toBeNull();
	} finally { drain.resolve(); }
	await expect(write).resolves.toMatchObject({ code: 'UNAVAILABLE' });
	await nextTurn();
	expect(stored).toBeInstanceOf(Uint8Array);
	stored = null; // The application removes the durable snapshot after draining.
	await expect(erase()).resolves.toMatchObject({ ok: true, surfaces: { crdtDocs: 1 } });
	expect(await read(board, client('next', ctx.platform), 22)).toEqual({});
});

it('refuses writes through a held mount if hot reload removes its validator', async () => {
	const ctx = client('writer');
	const board = live.doc({ topic, guard: () => true, validate: () => false });
	await read(board, ctx, 21);
	const original = _prepareHmr();
	try {
		const replaced = live.doc({ topic, guard: () => true });
		await expect(read(replaced, ctx, 21)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
		await expect(replaced.__docUpdate(ctx, edit('changed'), 21)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
	} finally { _restoreHmr(original); }
	expect(await read(board, ctx, 21)).toEqual({});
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
