// @ts-check
// Undo and redo of a stream. The stream creates this part when the page first
// asks for its history and has it record every published value from then on.
import { pageParts } from './stream-page-parts.js';

/** @param {any} core What a stream shows its parts, see `core` in stream.js. */
export function createUndo(core) {
	/** @type {any[]} Undo/redo history stack */
	let entries = [];
	/** @type {number} Current position in history (-1 = no history) */
	let position = -1;
	/** @type {boolean} Whether history tracking is enabled */
	let enabled = false;
	/** @type {boolean} Whether history recording is paused (events still apply, just no snapshots) */
	let paused = false;
	/** @type {number} Maximum history entries */
	let maxEntries = 50;

	/** @param {number} index */
	function move(index) {
		position = index;
		core.syncHistoryControls();
	}

	/** Enable the history with the displayed value as its first entry. */
	function start() {
		enabled = true;
		if (entries.length === 0 && core.view.value !== undefined) {
			entries.push(Array.isArray(core.view.value) ? [...core.view.value] : core.view.value);
			move(0);
		}
	}

	/** @param {number} index */
	function show(index) {
		move(index);
		core.replaceSnapshot();
		core.hydration?.forget();
		core.view.value = Array.isArray(entries[position])
			? [...entries[position]]
			: entries[position];
		core.rebuildIndex();
		core.store.set(core.view.value);
	}

	/**
	 * Record current state in history after a mutation (if history enabled).
	 * Called after core.view.value has been updated and a new reference created.
	 */
	function record() {
		if (!enabled || paused || core.queued) return;
		// Skip history for large arrays (> 200 items) to avoid excessive memory
		if (Array.isArray(core.view.value) && core.view.value.length > 200) return;
		// Discard any redo entries after the current position
		const hadRedo = position < entries.length - 1;
		if (hadRedo) {
			entries.length = position + 1;
		}
		// Snapshot must be a copy since _applyMerge mutates core.view.value in place
		const snapshot = Array.isArray(core.view.value) ? core.view.value.slice() : core.view.value;
		entries.push(snapshot);
		if (entries.length > maxEntries) {
			entries.shift();
		}
		// Appending at the tip of an undoable history leaves both controls
		// unchanged, including when a full stack drops its oldest entry.
		if (hadRedo || position <= 0) move(entries.length - 1);
		else position = entries.length - 1;
	}

	return {
		record,
		canUndo: () => enabled && position > 0 && !core.queued,
		canRedo: () => enabled && position < entries.length - 1 && !core.queued,
		/** The session ended: forget the entries, keep whether history is on. */
		reset() {
			entries = [];
			position = -1;
		},
		/** The displayed entry, to return to it later. */
		current: () => entries[position],
		/** @param {any} entry from `current()`; without it the history is empty again */
		returnTo(entry) {
			const step = entries.lastIndexOf(entry);
			entries.length = step + 1;
			move(step);
		},

		/**
		 * Enable history tracking for undo/redo. The history is kept in this
		 * tab and also holds live events from other users.
		 * @param {number} [maxSize] - Maximum history entries (default 50)
		 */
		enableHistory(maxSize) {
			core.enterSession();
			enabled = true;
			if (maxSize !== undefined) maxEntries = maxSize;
			// Record authoritative baseline (never a transient optimistic overlay)
			const baseline = core.queued ? core.serverValue : core.view.value;
			if (entries.length === 0 && baseline !== undefined) {
				const snapshot = Array.isArray(baseline) ? [...baseline] : baseline;
				entries.push(snapshot);
				move(0);
			}
		},

		/**
		 * Show the state before the last change, which may be a live event
		 * from another user. Changes only this tab, sends nothing to the server.
		 */
		undo() {
			core.enterSession();
			core.drainReceivedFrames();
			if (core.queued) return;
			if (!enabled) {
				start();
				return;
			}
			if (position <= 0) return;
			show(position - 1);
		},

		/**
		 * Show the state after the last undone change. Changes only this tab,
		 * sends nothing to the server.
		 */
		redo() {
			core.enterSession();
			core.drainReceivedFrames();
			if (core.queued) return;
			if (!enabled) {
				start();
				return;
			}
			if (position >= entries.length - 1) return;
			show(position + 1);
		},

		/**
		 * Pause history recording. Events still apply to the store value,
		 * but no snapshots are saved to the undo stack.
		 */
		pauseHistory() {
			paused = true;
		},

		/**
		 * Resume history recording after a pause.
		 * Records the current value as a snapshot so undo returns to
		 * the state at resume-time rather than before the pause.
		 */
		resumeHistory() {
			if (!paused) return;
			paused = false;
			record();
		}
	};
}

/** Bring this part to the streams of a page, see stream-page-parts.js. @internal */
export function __addUndo() { pageParts.undo = createUndo; }
