// @ts-check
// How the frames that wait for an answer arrived. Two things ask for it: a
// merge kind that can fold such frames, and numbered events.

/** @param {any} core What a stream shows its merge kinds, see `rows` in stream.js. */
export function createArrivals(core) {
	const { shape, early } = core;
	let folded = false;
	// Coalescing must not turn a gap or generation reset into an apparent
	// continuation, or erase the proof that a numbered run was contiguous.
	/** @type {number | undefined} */
	let first;
	/** @type {number | undefined} */
	let last;
	/** @type {number | undefined} */
	let epoch;
	let inOrder = true;
	let mixedEpochs = false;
	/** @type {number[] | null} Weights of frames we might coalesce. */
	let weights = null;

	function forgetFold() {
		weights = null;
		for (const kind of core.kinds.values()) kind.resetFold?.();
	}

	return {
		read: () => ({ folded, consecutive: inOrder, first, last }),
		forgetFold,
		reset() {
			folded = mixedEpochs = false;
			first = last = epoch = undefined;
			inOrder = true;
			forgetFold();
		},

		/** Whether the frames so far can become fewer. */
		foldable: () => core.kind().fold && inOrder && !mixedEpochs,
		/** Whether a frame came out of order after a fold. */
		broken: () => folded && (!inOrder || mixedEpochs),

		/** @param {{ seq?: number, epoch?: number }} envelope @param {number} i */
		note(envelope, i) {
			const { seq } = envelope;
			if (envelope.epoch !== undefined) {
				epoch ??= envelope.epoch;
				if (epoch !== envelope.epoch) mixedEpochs = true;
			}
			if (i === 0) first = seq;
			else if (last === undefined ? seq !== undefined : seq !== last + 1) inOrder = false;
			if (seq !== undefined && (!Number.isSafeInteger(seq) || seq < 0)) inOrder = false;
			last = seq;
		},
		/** @param {number} i @param {number} weight */
		weigh(i, weight) {
			if (core.kind().weighs) (weights ??= [])[i] = weight;
		},

		/**
		 * Make room in a full buffer.
		 * @param {any[]} batch @param {number} i @param {number} weight
		 * @returns {boolean} false when the frames are too many anyway
		 */
		fold(batch, i, weight) {
			// A pending local edit can observe intermediate confirmations.
			if (!this.foldable() || core.editing()) return false;
			try { core.kind().fold(batch, i, weight, weights); } catch { return !core.collects(batch); }
			if (!core.collects(batch)) return true;
			if (!core.fits()) return false;
			return folded = true;
		},

		/**
		 * Early attachment only knows the local declaration. If the server needs
		 * more history, the stream asks again under its actual settings.
		 * @param {any} response @param {any} request @param {any} replay
		 */
		check(response, request, replay) {
			if (!folded) return;
			const changedMerge = response.merge && response.merge !== shape.merge;
			const changedLimit = response.max !== undefined &&
				((shape.merge === 'latest' && response.max > shape.max) || (shape.merge === 'cursor' && response.max !== shape.max));
			if (changedMerge || changedLimit) {
				if (changedMerge) { shape.merge = response.merge; core.syncIndexKind(true); }
				shape.max = shape.configuredMax = response.max ?? (shape.merge === 'latest' ? 50 : 0);
				core.lose();
			}
			if (replay?.overlaps(response, request)) core.lose();
		}
	};
}
