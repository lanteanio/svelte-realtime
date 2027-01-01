// @ts-check
import * as Svelte from 'svelte';

// A direct ESM import can hydrate inside $derived before the lifecycle probe of
// current.js loads. Keep this a namespace lookup since Svelte 4 lacks untrack.
// The plugin replaces it, or a build would keep every Svelte export.
/** @type {<T>(fn: () => T) => T} */
export const _untrack = Svelte.untrack ?? (fn => fn());
