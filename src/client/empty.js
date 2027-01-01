// @ts-check
import { readable } from 'svelte/store';
import { _withCurrent } from './snapshots.js';

/** @type {import('svelte/store').Readable<undefined>} */
export const empty = /* @__PURE__ */ _withCurrent(/* @__PURE__ */ readable(undefined), () => undefined);
