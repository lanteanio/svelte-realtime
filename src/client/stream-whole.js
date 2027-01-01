// @ts-check
// The stream client with all its parts, for every import that no build has
// looked at.
import { _createStream, _dynamicStream } from './stream.js';
import { __allMerges } from './stream-merges.js';
import { createEdits } from './stream-edits.js';
import { createByHand } from './stream-optimistic.js';
import { createPaging } from './stream-paging.js';
import { createUndo } from './stream-undo.js';
import { createHydration } from './stream-hydrate.js';
import { createWhen } from './stream-when.js';
import { createReactiveStream } from './stream-rune.js';

/** @type {import('./stream-page-parts.js').StreamParts} */
const allParts = { edits: createEdits, optimistic: createByHand, paging: createPaging, undo: createUndo, hydrate: createHydration, when: createWhen, rune: createReactiveStream };

/**
 * Create a reactive stream store for a given path.
 * Used by generated client stubs.
 *
 * When `dynamicArgs` is provided, returns a factory function that creates
 * cached store instances keyed by serialized args.
 *
 * @param {string} path - e.g. 'chat/messages'
 * @param {{ timeout?: number, merge?: 'crud' | 'latest' | 'set' | 'presence' | 'cursor', key?: string, prepend?: boolean, max?: number, pendingDelay?: number }} [options]
 * @param {boolean} [isDynamic] - If true, returns a function that accepts args
 * @returns {import('svelte/store').Readable<any> | ((...args: any[]) => import('svelte/store').Readable<any>)}
 */
/* @__NO_SIDE_EFFECTS__ */ export function __stream(path, options, isDynamic) {
	return isDynamic ? _dynamicStream(path, options, allParts, __allMerges) : _createStream(path, options, undefined, undefined, allParts, __allMerges);
}

/**
 * Test/demo affordance: create a parallel stream store at a chosen
 * client-side `schemaVersion`. Walks the same wire path as a real
 * subscribe - the server sees a normal `subscribe { schemaVersion }`
 * envelope, runs its registered migrate chain forward to the current
 * server version, and returns the migrated payload, which this store
 * renders. Used by `svelte-realtime/testing/client`'s `subscribeAt`; not
 * a production primitive.
 *
 * @internal
 * @param {string} path
 * @param {any} options
 * @param {any[] | undefined} dynamicArgs
 * @param {number | undefined} schemaVersion
 * @returns {import('svelte/store').Readable<any>}
 */
export function _createStreamAtSchemaVersion(path, options, dynamicArgs, schemaVersion) {
	return _createStream(path, options, dynamicArgs, schemaVersion, allParts, __allMerges);
}
