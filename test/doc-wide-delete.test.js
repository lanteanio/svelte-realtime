import { afterEach, expect, it } from 'vitest';
import * as Y from 'yjs';
import { live, _resetCrdt } from '../src/server.js';
import { MergingDoc } from '../src/server/merging-doc.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';

const PAIRS = 2000;

afterEach(() => _resetCrdt());

it('keeps deleted text available when a format observer reads the garbage collection setting', () => {
	const doc = new MergingDoc();
	const text = doc.getText('t');
	doc.transact(() => {
		for (let i = 0; i < PAIRS; i++) text.insert(0, 'ab', i % 2 ? { bold: true } : {});
	});
	const peer = new Y.Doc();
	Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
	const vector = Y.encodeStateVector(peer);
	peer.getText('t').delete(3, 2 * PAIRS - 6);
	const settings = [];
	doc.on('beforeTransaction', () => { settings.push(doc.gc); });
	Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, vector), 'peer');
	expect(settings).toEqual([true, true]);
	expect(text.toDelta()).toEqual(peer.getText('t').toDelta());
});

// Yjs takes each merged item out of the row of its writer with a splice that
// moves everything behind it. How many entries that moves is the same on every
// machine, the time it takes is not. The replicas of the adapter have rows of
// their own, so only the copy that `validate` reads is counted.
it.each(['the list', 'the container of the list', 'the container of a list that is empty already'])('a delete of %s does not hold up the copy that `validate` reads', async (what) => {
	const ctx = { platform: mockPlatform(), ws: mockWs({ id: 'a' }), user: { id: 'a' }, abortSignal: new AbortController().signal };
	/** @type {Y.Doc[]} */
	const copies = [];
	const board = live.doc({ topic: 'board', guard: () => true, validate(_ctx, doc) { copies.push(doc); return true; } });
	await board.__docSync(ctx, [0], 1);

	const page = new Y.Doc(), updates = [];
	page.clientID = 5;
	page.on('update', (update) => updates.push(update));
	const list = new Y.Array(), empty = what.endsWith('already');
	page.getArray('lists').insert(0, [list]);
	page.transact(() => {
		for (let i = 0; i < PAIRS; i++) {
			// Each in front of the one before. In the lists that are full, an item of
			// another list after it keeps it apart from the next.
			if (empty) list.insert(0, [i]);
			else {
				list.insert(0, [Uint8Array.of(1), i]);
				page.getArray('other').insert(0, [i]);
			}
		}
	});
	if (empty) list.delete(0, PAIRS);
	if (what === 'the list') list.delete(0, 2 * PAIRS);
	else page.getArray('lists').delete(0, 1);
	const last = updates.pop();
	for (const update of updates) await board.__docUpdate(ctx, update, 1);

	const copy = copies.at(-1), { splice } = Array.prototype;
	let moves = 0;
	Array.prototype.splice = function (start) {
		if (this === copy.store.clients.get(5)) moves += this.length - start;
		return splice.apply(this, arguments);
	};
	try { await board.__docUpdate(ctx, last, 1); } finally { Array.prototype.splice = splice; }

	expect(copies.at(-1)).toBe(copy);
	expect(copy.getArray('lists').toJSON()).toEqual(what === 'the list' ? [[]] : []);
	expect(copy.getArray('other')).toHaveLength(empty ? 0 : PAIRS);
	expect(copy.store.clients.get(5).length).toBeLessThan(page.store.clients.get(5).length + 2);
	// Yjs alone moves about PAIRS * PAIRS / 2 or more.
	expect(moves).toBeLessThan(20 * PAIRS);
	page.destroy();
	await board.__docClose(ctx, 1);
});
