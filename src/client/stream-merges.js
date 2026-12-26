// @ts-check
// Every merge kind and numbered events, for streams whose options are not known
// in a build.
import { __mergeCrud } from './stream-merge-crud.js';
import { __mergeCursor } from './stream-merge-cursor.js';
import { __mergeLatest } from './stream-merge-latest.js';
import { __mergePresence } from './stream-merge-presence.js';
import { __mergeSet } from './stream-merge-set.js';
import { __replay } from './stream-replay.js';

/** An unknown kind shows what the server answers and no live event. */
const mergeOther = () => ({
	keyed: false,
	/** @param {any} value */
	merge: (value) => ({ value, replaced: false, modified: false })
});

/** @type {import('./stream-page-parts.js').MergeKinds} */
export const __allMerges = { crud: __mergeCrud, latest: __mergeLatest, set: __mergeSet, presence: __mergePresence, cursor: __mergeCursor, other: mergeOther, replay: __replay };
