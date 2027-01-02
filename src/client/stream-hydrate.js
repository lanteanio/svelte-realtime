// @ts-check
// `hydrate()` of a stream: put page data on the screen, ask the server again if
// it differs, and keep the rows it replaced until the server has answered. The
// stream creates this part with the first hydrate().
import { isPage } from '../shared/merge.js';
import { _IS_DEV } from './internal-state.js';
import { envelopeWeight, WAITING_WEIGHT_MAX } from './payload-weight.js';
import { sameData } from './same-data.js';
import { pageParts } from './stream-page-parts.js';
import { _untrack } from './untrack.js';

/** Changes kept for the rows that may come back, as many as wait for an answer. */
const _LATER_MAX = 1024;

/** @param {any} core What a stream shows its parts, see `core` in stream.js. */
export function createHydration(core) {
	const { early, at } = core;

	/**
	 * What hydrate() took from the page while the stream was live. `.load()`
	 * returns the fallback of an open breaker like any other value, and only
	 * the marked answer to the reload tells what `given` was. `later` holds what
	 * the page got since: events of the server, local edits with their handle and
	 * changes of a finished mutate(). The last `waiting` of them are events that
	 * wait for the answer. `undo` is the last step before, `running`
	 * says of each mutate() at that time whether its change was hidden.
	 * @type {{ given: any, value: any, hasMore: boolean, cursor: any, later: { change: any, manual: any, committed: boolean }[], waiting: number, weight: number, undo: any, running: Map<any, boolean> } | null}
	 */
	let replaced = null;

	/**
	 * Something for the rows that may come back, within the limits of the frames
	 * that wait for an answer. With a part of it lost they would be out of date
	 * and do not come back. The page has a local change at once, but not the
	 * events that wait for an answer: those come after it and can confirm it,
	 * also when another request took over.
	 * @param {any} change @param {any} [manual] @param {boolean} [committed]
	 */
	function remember(change, manual = null, committed = false) {
		const page = replaced;
		if (page === null) return;
		// The page appends live events to the rows of a replacement.
		const { data } = change;
		if (Array.isArray(data)) change = { ...change, data: data.slice() };
		else if (isPage(data) && Array.isArray(data.data)) change = { ...change, data: { ...data, data: data.data.slice() } };
		const local = manual !== null || committed;
		if (at.loaded) page.waiting = 0;
		else if (!local) page.waiting++;
		page.later.splice(page.later.length - (local ? page.waiting : 0), 0, { change, manual, committed });
		page.weight += typeof change === 'function' ? 64 : envelopeWeight(change, WAITING_WEIGHT_MAX);
		if (page.later.length > _LATER_MAX || page.weight > WAITING_WEIGHT_MAX) replaced = null;
	}

	/**
	 * Page data takes the place of the rows.
	 * @param {any} given @param {any} value the rows so far
	 * @param {{ change: any, handle: any }[]} edits local ones that `value` lacks
	 * @param {boolean} reload whether the stream asks the server again
	 */
	function replace(given, value, edits, reload) {
		if (!reload && replaced === null) return;
		// Live events write into the array on the page.
		if (Array.isArray(given)) given = given.slice();
		// The rows before still count when nothing took their place, or only what
		// the page was given, with its changes or as page data once more.
		if (replaced && (value === undefined || sameData(replaced.given, given) || sameData(value, given))) replaced.given = given;
		else if (value !== undefined && early.weight >= 0 && (edits.length > 0 || !sameData(value, given))) {
			// A load that is in flight has not put its events into the rows yet.
			replaced = { given, value, hasMore: core.hasMore, cursor: core.cursor, later: [], waiting: 0, weight: 0, undo: core.undo?.current(), running: core.edits?.running() ?? new Map() };
			for (const { change, handle } of edits) remember(change, handle);
			for (const event of early.frames) remember(event);
		}
	}

	return {
		remember,
		forget() { replaced = null; },
		/** The page has the events that waited, so a later local change comes after them. */
		applied() { if (replaced !== null) replaced.waiting = 0; },
		/** @param {any} entry a mutate() in flight */
		wasHidden: (entry) => replaced?.running.get(entry),

		/** @param {any} initialData what the page was given */
		show(initialData) {
			// Dev-only shape check: keyed and array-shaped merge strategies
			// (crud, latest, presence, cursor) hand later code an array; if a
			// load() callsite returns the wrong shape (a forgotten `.data`
			// unwrap, an object instead of an array, etc.), the failure surfaces
			// downstream as a confusing TypeError. Warn early with the stream
			// path and merge name so the fix is obvious. Stripped in production.
			if (_IS_DEV) {
				if (initialData != null && core.shape.merge !== 'set' && !Array.isArray(initialData)) {
					console.warn(
						`[svelte-realtime] hydrate('${core.path}') merge='${core.shape.merge}' expects an array, got ` +
						(typeof initialData === 'object' ? initialData.constructor?.name || 'object' : typeof initialData) +
						'.\n  See: https://svti.me/merge'
					);
				}
			}
			// A $derived can hydrate a store that $store already subscribes to.
			// Both draining earlier frames and replacing the rows notify Svelte.
			_untrack(() => {
				core.drainReceivedFrames();
				const { edits, view } = core;
				// An optimistic delete can hide a row the server has already sent.
				const before = edits?.rollbacks ? edits.rollbacks.base.value
					: edits?.queued ? edits.serverValue : view.value;
				const byHand = edits?.rollbacks?.pending() ?? [];
				core.replaceSnapshot();
				// Edits and events change the array on the page. The app keeps its own.
				const rows = core.prepareRows(Array.isArray(initialData) ? initialData.slice() : initialData);
				const reload = core.outdated(() => !sameData(before, rows));
				replace(rows, before, byHand, reload);
				if (reload) core.reload();
				// The queue drain promotes the server state. Preserve the hydrated
				// rows under the optimistic changes until then.
				view.value = core.queued ? core.edits.hydrate(rows) : rows;
				core.rebuildIndex();
				core.store.set(view.value);
			});
		},

		/** Put the rows back if hydrate() was given this fallback. @param {any} fallback */
		restore(fallback) {
			if (!replaced) return;
			const { given, hasMore, cursor, later, undo, running } = replaced;
			let { value } = replaced;
			replaced = null;
			// The `data` of a page is missing on a fallback that is not one.
			if (given !== undefined && !sameData(given, core.prepareRows(fallback))) return;
			// The page has shown this array.
			if (Array.isArray(value)) value = value.slice();
			if (core.queued) core.edits.restoreRows(value, running);
			else core.view.value = core.prepareAndIndex(value, core.view.index);
			core.clearMarks();
			core.replaceSnapshot();
			core.replacePage({ hasMore, cursor });
			core.undo?.returnTo(undo);
			for (const { change, manual, committed } of later) {
				if (committed) {
					// One that throws here either did so before or misses a row.
					try { core.edits.commit(change); } catch {}
					continue;
				}
				// The handle can still take the edit back.
				if (manual) core.edits.rebase(manual);
				core.applyMerge(change, false, manual);
				if (manual?.discarded) manual.owner?.finalize(manual.entry);
			}
			core.resetBuffer();
		}
	};
}

/** Bring this part to the streams of a page, see stream-page-parts.js. @internal */
export function __addHydrate() { pageParts.hydrate = createHydration; }
