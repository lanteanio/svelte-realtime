// @ts-check
// Parts of the stream client that serve only some methods. A direct import of
// svelte-realtime/client has all of them. A build adds a part to the pages
// that name one of its methods (src/vite/stream-parts.js), so the stream asks
// for it when the method is called and not before.

/**
 * @typedef {{
 *   edits: typeof import('./stream-edits.js').createEdits | null,
 *   optimistic: typeof import('./stream-optimistic.js').createByHand | null,
 *   paging: typeof import('./stream-paging.js').createPaging | null,
 *   undo: typeof import('./stream-undo.js').createUndo | null,
 *   hydrate: typeof import('./stream-hydrate.js').createHydration | null,
 *   when: typeof import('./stream-when.js').createWhen | null,
 *   rune: typeof import('./stream-rune.js').createReactiveStream | null
 * }} StreamParts
 */

/**
 * Merge kinds a stream can use, by name. A build names the one the live file
 * declares; `other` takes a name nobody knows and is only in the whole client.
 * `replay` serves streams whose events are numbered.
 * @typedef {Record<string, ((core: any) => any) | undefined>} MergeKinds
 */

/** @type {StreamParts} */
export const pageParts = { edits: null, optimistic: null, paging: null, undo: null, hydrate: null, when: null, rune: null };
