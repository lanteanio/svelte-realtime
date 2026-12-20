import { describe, expect, it, vi } from 'vitest';
import { createManualRollbacks } from '../src/client/manual-rollback.js';

function makeCrud(rows, { prepend = false, max = 0, rowVersion = null, onEmpty } = {}) {
	const index = new Map(rows.map((row, i) => [row.id, i]));
	return createManualRollbacks(rows, index, 'id', prepend, 'crud', max, { rowVersion, onEmpty });
}

describe('createManualRollbacks compaction and invariants', () => {
	it('clears the tracker and invokes onEmpty once every handle is finalized', () => {
		const onEmpty = vi.fn();
		const tracker = makeCrud([{ id: 'a' }], { onEmpty });
		const h1 = {};
		const h2 = {};
		const e1 = tracker.add({ event: 'created', data: { id: 'temp-1' } }, 'temp-1', h1, false);
		const e2 = tracker.add({ event: 'created', data: { id: 'temp-2' } }, 'temp-2', h2, false);
		expect(tracker.active).toBe(true);
		expect(tracker.hasLive).toBe(true);
		expect(tracker.size).toBe(2);

		tracker.finalize(e1);
		expect(tracker.hasLive).toBe(true);
		expect(tracker.compact()).toBe(1);
		expect(onEmpty).not.toHaveBeenCalled();

		tracker.finalize(e2);
		expect(tracker.hasLive).toBe(false);
		expect(tracker.compact()).toBe(0);
		expect(tracker.active).toBe(false);
		expect(onEmpty).toHaveBeenCalledTimes(1);
	});

	it('folds finalized edits into base on uncapped crud while a live handle remains', () => {
		const tracker = makeCrud([{ id: 'a' }], { max: 0 });
		const liveHandle = {};
		const liveEntry = tracker.add({ event: 'created', data: { id: 'live' } }, 'live', liveHandle, false);

		for (let i = 0; i < 50; i++) {
			const e = tracker.add({ event: 'created', data: { id: 'temp-' + i } }, 'temp-' + i, {}, false);
			tracker.finalize(e);
		}
		expect(tracker.compact()).toBe(1);
		expect(tracker.size).toBe(1);
		expect(tracker.base.value.length).toBe(51);

		expect(tracker.remove(liveEntry)).toBe(true);
		const display = tracker.display();
		expect(display.value.map(r => r.id)).toEqual(['a', ...Array.from({ length: 50 }, (_, i) => 'temp-' + i)]);
		expect(tracker.compact()).toBe(0);
		expect(tracker.active).toBe(false);
	});

	it('preserves prepend order when folding finalized edits into uncapped base', () => {
		const tracker = makeCrud([{ id: 'a' }], { prepend: true, max: 0 });
		const e1 = tracker.add({ event: 'created', data: { id: 't1' } }, 't1', {}, false);
		const live = tracker.add({ event: 'created', data: { id: 'live' } }, 'live', {}, false);
		const e2 = tracker.add({ event: 'created', data: { id: 't2' } }, 't2', {}, false);
		tracker.finalize(e1);
		tracker.finalize(e2);
		expect(tracker.compact()).toBe(1);

		tracker.remove(live);
		expect(tracker.display().value.map(r => r.id)).toEqual(['t2', 't1', 'a']);
	});

	it('keeps finalized edits bounded to max on capped crud while a live handle exists', () => {
		const tracker = makeCrud([{ id: 'a' }], { max: 2 });
		const live = tracker.add({ event: 'created', data: { id: 'live' } }, 'live', {}, false);
		for (let i = 1; i <= 6; i++) {
			const e = tracker.add({ event: 'created', data: { id: 'f' + i } }, 'f' + i, {}, false);
			tracker.finalize(e);
		}
		// 1 live + at most max (2) fixed creates survive compaction.
		expect(tracker.compact()).toBe(3);
		tracker.remove(live);
		expect(tracker.display().value.map(r => r.id)).toEqual(['f5', 'f6']);
	});

	it('keeps a finalized create when a later finalized update replaces its data', () => {
		const tracker = makeCrud([{ id: 'a' }], { max: 2 });
		const live = tracker.add({ event: 'created', data: { id: 'live' } }, 'live', {}, false);
		const create = tracker.add({ event: 'created', data: { id: 'new', price: 1 } }, 'new', {}, false);
		const update = tracker.add({ event: 'updated', data: { id: 'new', price: 2 } }, 'new', {}, true);
		tracker.finalize(create);
		tracker.finalize(update);

		expect(tracker.compact()).toBe(2);
		tracker.remove(live);
		expect(tracker.display().value).toEqual([{ id: 'a' }, { id: 'new', price: 2 }]);
	});

	it('preserves the surviving rows through deletion and compaction', () => {
		const tracker = makeCrud([{ id: 'a' }, { id: 'b' }]);
		const create = tracker.add({ event: 'created', data: { id: 'new', price: 1 } }, 'new', {}, false);
		const del = tracker.add({ event: 'deleted', data: { id: 'a' } }, 'a', {}, true);
		const update = tracker.add({ event: 'updated', data: { id: 'new', price: 2 } }, 'new', {}, true);
		const live = tracker.add({ event: 'created', data: { id: 'live' } }, 'live', {}, false);
		for (const entry of [create, del, update]) tracker.finalize(entry);

		tracker.compact();
		tracker.remove(live);
		expect(tracker.display().value).toEqual([{ id: 'b' }, { id: 'new', price: 2 }]);
	});

	it('retains the fixed operations on either side of a live whole-list edit', () => {
		const tracker = makeCrud([{ id: 'first' }], { max: 2 });
		const create = tracker.add({ event: 'created', data: { id: 'new', price: 1 } }, 'new', {}, false);
		const refresh = tracker.add({ event: 'refreshed', data: [{ id: 'new', price: 2 }] }, undefined, {}, false);
		const update = tracker.add({ event: 'updated', data: { id: 'new', price: 3 } }, 'new', {}, true);
		tracker.finalize(create);
		tracker.finalize(update);

		expect(tracker.compact()).toBe(3);
		tracker.remove(refresh);
		expect(tracker.display().value).toEqual([{ id: 'first' }, { id: 'new', price: 3 }]);
	});

	it.each(['presence', 'cursor'])('rebuilds the %s order after compacting a swap-delete', merge => {
		const tracker = createManualRollbacks([{ key: 'a' }], new Map([['a', 0]]), 'key', false, merge, 0);
		const add = key => tracker.add({ event: merge === 'presence' ? 'join' : 'update', data: { key } }, key, {}, false);
		const c = add('c');
		add('d');
		add('e');
		const remove = tracker.add({ event: merge === 'presence' ? 'leave' : 'remove', data: { key: 'c' } }, 'c', {}, true);
		expect(tracker.display().value.map(row => row.key)).toEqual(['a', 'e', 'd']);
		tracker.finalize(c);
		tracker.finalize(remove);
		tracker.compact();
		expect(tracker.canPatchRoster('a', 0)).toBe(false);
		expect(tracker.display().value.map(row => row.key)).toEqual(['a', 'd', 'e']);
		expect(tracker.canPatchRoster('a', 0)).toBe(true);
	});

	it('keeps a presence seed after the same peer permanently leaves', () => {
		const tracker = createManualRollbacks([{ key: 'a', name: 'Old' }, { key: 'b' }], new Map([['a', 0], ['b', 1]]), 'key', false, 'presence', 2);
		const live = tracker.add({ event: 'join', data: { key: 'live' } }, 'live', {}, false);
		const leave = tracker.add({ event: 'leave', data: { key: 'a' } }, 'a', {}, true);
		const update = tracker.add({ event: 'update', data: { key: 'a', typing: true } }, 'a', {}, false);
		tracker.finalize(leave);
		tracker.finalize(update);

		expect(tracker.compact()).toBe(3);
		tracker.remove(live);
		expect(tracker.display().value).toEqual([{ key: 'b' }, { key: 'a', typing: true }]);
	});

	it('keeps finalized overwrites out of the server baseline', () => {
		const tracker = makeCrud([{ id: 'a', price: 1 }]);
		const live = tracker.add({ event: 'created', data: { id: 'live' } }, 'live', {}, false);
		const update = tracker.add({ event: 'updated', data: { id: 'a', price: 2 } }, 'a', {}, true);
		tracker.finalize(update);

		expect(tracker.compact()).toBe(2);
		expect(tracker.base.value).toEqual([{ id: 'a', price: 1 }]);
		tracker.remove(live);
		expect(tracker.display().value).toEqual([{ id: 'a', price: 2 }]);
	});

	it('drops redundant finalized deletes and duplicate fixed writes per key during compact', () => {
		const tracker = makeCrud([{ id: 'a', v: 1 }], { max: 2 });
		const live = tracker.add({ event: 'created', data: { id: 'live' } }, 'live', {}, false);
		const u1 = tracker.add({ event: 'updated', data: { id: 'a', v: 2 } }, 'a', {}, true);
		const u2 = tracker.add({ event: 'updated', data: { id: 'a', v: 3 } }, 'a', {}, true);
		const cGhost = tracker.add({ event: 'created', data: { id: 'ghost' } }, 'ghost', {}, false);
		const dGhost = tracker.add({ event: 'deleted', data: { id: 'ghost' } }, 'ghost', {}, true);
		tracker.finalize(u1);
		tracker.finalize(u2);
		tracker.finalize(cGhost);
		tracker.finalize(dGhost);

		// u1 superseded by u2; cGhost superseded by dGhost which is then dropped because 'ghost' is not in base.
		expect(tracker.compact()).toBe(2);
		tracker.remove(live);
		expect(tracker.display().value).toEqual([{ id: 'a', v: 3 }]);
	});

	it('compacts latest fixed samples down to max while keeping live handles intact', () => {
		const onEmpty = vi.fn();
		const tracker = createManualRollbacks(['s0'], new Map(), 'id', false, 'latest', 2, { onEmpty });
		const live = tracker.add({ event: 'push', data: 'live' }, undefined, {}, false);
		for (let i = 1; i <= 5; i++) {
			const e = tracker.add({ event: 'push', data: 'f' + i }, undefined, {}, false);
			tracker.finalize(e);
		}
		expect(tracker.compact()).toBe(3); // live + 2 newest fixed samples
		tracker.remove(live);
		expect(tracker.display().value).toEqual(['f4', 'f5']);
		expect(tracker.compact()).toBe(0);
		expect(onEmpty).toHaveBeenCalledTimes(1);
	});

	it('merges adjacent finalized presence updates without losing distinct fields', () => {
		const base = [{ key: 'u1', name: 'Alice' }];
		const tracker = createManualRollbacks(base, new Map([['u1', 0]]), 'key', false, 'presence', 2);
		const live = tracker.add({ event: 'join', data: { key: 'u2', name: 'Bob' } }, 'u2', {}, false);
		const p1 = tracker.add({ event: 'update', data: { key: 'u1', typing: true } }, 'u1', {}, true);
		const p2 = tracker.add({ event: 'update', data: { key: 'u1', status: 'away' } }, 'u1', {}, true);
		tracker.finalize(p1);
		tracker.finalize(p2);

		expect(tracker.compact()).toBe(2); // live u2 + merged u1 update
		tracker.remove(live);
		expect(tracker.display().value).toEqual([{ key: 'u1', name: 'Alice', typing: true, status: 'away' }]);
	});

	it('distinguishes local creates from server rows in hasLocalCreate', () => {
		const tracker = makeCrud([{ id: 'a' }, { id: 'b' }], { max: 2 });
		expect(tracker.hasLocalCreate('a')).toBe(false);
		tracker.add({ event: 'updated', data: { id: 'a', v: 2 } }, 'a', {}, true);
		expect(tracker.hasLocalCreate('a')).toBe(false);
		tracker.add({ event: 'created', data: { id: 'local' } }, 'local', {}, false);
		expect(tracker.hasLocalCreate('local')).toBe(true);
		tracker.add({ event: 'deleted', data: { id: 'local' } }, 'local', {}, true);
		expect(tracker.hasLocalCreate('local')).toBe(false);
	});

	it('prunes local non-create edits on a server row when that row is evicted', () => {
		const tracker = makeCrud([{ id: 'a', v: 1 }, { id: 'b', v: 1 }], { max: 2 });
		const uA = tracker.add({ event: 'updated', data: { id: 'a', v: 2 } }, 'a', {}, true);
		const cD = tracker.add({ event: 'created', data: { id: 'd' } }, 'd', {}, false);

		// Simulate server creating 'c' and evicting 'a' from base.
		tracker.base.value = [{ id: 'b', v: 1 }, { id: 'c', v: 1 }];
		tracker.base.index.clear();
		tracker.base.index.set('b', 0);
		tracker.base.index.set('c', 1);
		tracker.row('created', 'c', 'b', 'a');

		// Simulate server deleting 'c'.
		tracker.base.value = [{ id: 'b', v: 1 }];
		tracker.base.index.clear();
		tracker.base.index.set('b', 0);
		tracker.row('deleted', 'c', 'c', undefined);

		// Rolling back 'd' must not bring evicted 'a' back via uA.
		expect(tracker.remove(cD)).toBe(true);
		expect(tracker.display().value).toEqual([{ id: 'b', v: 1 }]);
		// uA was already pruned when 'a' was evicted.
		expect(tracker.remove(uA)).toBe(false);
	});

	it('compacts via microtask when finalized through finalize()', async () => {
		const onEmpty = vi.fn();
		const tracker = makeCrud([{ id: 'a' }], { onEmpty });
		const entry = tracker.add({ event: 'created', data: { id: 'temp' } }, 'temp', {}, false);
		expect(tracker.finalize(entry)).toBe(true);
		expect(tracker.finalize(entry)).toBe(false);
		await Promise.resolve();
		expect(tracker.active).toBe(false);
		expect(onEmpty).toHaveBeenCalledTimes(1);
	});
});
