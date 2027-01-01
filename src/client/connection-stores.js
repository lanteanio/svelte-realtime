// @ts-check
// The stores of the connection an app can read. A module of their own: a bundler
// shares whole modules between pages, and a page of calls reads none of them.
import { _withCurrent, _notifyCurrent } from './snapshots.js';
import { _conn, _boundValue, _onStatusRead } from './connection.js';

const notifyStatus = () => _notifyCurrent(status);

/**
 * The status store of the bound connection. Subscribing binds first, so the
 * client's own status listener runs before any subscriber made here (a call
 * made on 'failed' already fails fast), and subscribing after a close for good
 * reports 'failed' instead of building a new connection.
 * @type {import('svelte/store').Readable<'connecting' | 'open' | 'suspended' | 'disconnected' | 'failed'>}
 */
export const status = /* @__PURE__ */ _withCurrent({
	subscribe(fn) {
		return _conn().status.subscribe(fn);
	}
}, () => {
	_onStatusRead(notifyStatus);
	return _boundValue('status') ?? 'disconnected';
});

/**
 * The failure store of the bound connection (see `status`).
 * @type {import('svelte/store').Readable<any>}
 */
export const failure = /* @__PURE__ */ _withCurrent({
	subscribe(fn) {
		return _conn().failure.subscribe(fn);
	}
}, () => _boundValue('failure'));

/**
 * The revocation reported by the bound connection, or null until one arrives.
 * @type {import('svelte/store').Readable<import('svelte-adapter-uws/client').ConnectionRevocation | null>}
 */
export const revoked = /* @__PURE__ */ _withCurrent({
	subscribe(fn) {
		return _conn().revoked.subscribe(fn);
	}
}, () => _boundValue('revoked'));
