// @ts-check
import { _awaitingTopics, _conn, _followBinding } from './connection.js';
import { onReserved } from './adapter-link.js';
import { _IS_DEV } from './internal-state.js';
import { createJitterDispatch } from './jitter-dispatch.js';

/** @type {'outdated' | 'incompatible' | null} */
let _protocolState = null;
let _protocolStaleWarned = false;
let _flowDegraded = false;
/** @type {{ active: boolean, value: any } | null} */
let _degradationNotice = null;
/** @type {(() => void) | null} */
let _stopNotices = null;
/** @type {(() => void) | null} */
let _onHealthChange = null;

/** @param {any} detail */
function _warnProtocolMismatch(detail) {
	if (!_IS_DEV || _protocolStaleWarned) return;
	_protocolStaleWarned = true;
	const reason = detail && typeof detail.reason === 'string' ? detail.reason : 'unknown';
	const current = detail?.server && typeof detail.server.current === 'number' ? detail.server.current : '?';
	const minimum = detail?.server && typeof detail.server.minimum === 'number' ? detail.server.minimum : '?';
	const client = detail && typeof detail.client === 'number' ? detail.client : 'missing';
	console.warn(
		'[svelte-realtime] this connection is protocol-incompatible (reason=' + reason +
		', client=' + client + ', server=' + minimum + '..' + current + '). ' +
		'Reload or restore a compatible release tuple.\n' +
		'  See: https://svti.me/protocol-stale'
	);
}

/**
 * One-shot dev console warning that the client bundle is older than the server's
 * declared protocol version. Mirrors the live.deprecate dev-warn contract (once per
 * session, dev-only); production builds strip it.
 * @param {any} detail - the protocol-stale event data ({ server, client })
 */
function _warnProtocolStale(detail) {
	if (!_IS_DEV || _protocolStaleWarned) return;
	_protocolStaleWarned = true;
	const s = detail && typeof detail.server === 'number' ? detail.server : '?';
	const c = detail && typeof detail.client === 'number' ? detail.client : '?';
	console.warn(
		'[svelte-realtime] this client is running an outdated bundle (protocol v' + c +
		') against a newer server (protocol v' + s + '). Reload to get the latest client.\n' +
		'  See: https://svti.me/protocol-stale'
	);
}

/** @param {any} envelope */
function _applySystemNotice(envelope) {
	const { event, data } = envelope;
	const detail = data && typeof data === 'object' ? data : null;
	if (event === 'degraded' || event === 'recovered') {
		const active = event === 'degraded';
		_degradationNotice = { active, value: active ? detail?.mitigation : detail?.recovery };
		_onHealthChange?.();
	} else if (event === 'protocol-stale') {
		if (_protocolState !== 'incompatible') _protocolState = 'outdated';
		_onHealthChange?.();
		_warnProtocolStale(detail);
	} else if (event === 'protocol-mismatch') {
		_protocolState = 'incompatible';
		_onHealthChange?.();
		_warnProtocolMismatch(detail);
	}
}

/** Whether the server holds back topics of this connection, as soon as it has any. */
const _onLeaseDegraded = /* @__PURE__ */ _followBinding((connection, fn) => {
	fn(false);
	let stop = () => {};
	const start = () => {
		if (typeof connection._onLeaseDegraded !== 'function') return false;
		_awaitingTopics.delete(start);
		stop = connection._onLeaseDegraded(fn);
		return true;
	};
	if (!start()) _awaitingTopics.add(start);
	return () => { _awaitingTopics.delete(start); stop(); };
});

/**
 * Observe the bound connection once even when both protocol opt-in and a
 * health consumer need its system notices. The dispatcher preserves the
 * local jitter delay and wire order for every notice.
 */
export function _ensureProtocolNotices() {
	if (_stopNotices) return;
	const jitter = createJitterDispatch(_applySystemNotice);
	_conn();
	const offTopic = onReserved(_followBinding, '__realtime', (/** @type {any} */ envelope) => { if (envelope) jitter.dispatch(envelope); });
	const offFlow = _onLeaseDegraded((/** @type {boolean} */ degraded) => {
		_flowDegraded = !!degraded;
		_onHealthChange?.();
	});
	_stopNotices = () => { offTopic(); jitter.clear(); offFlow(); };
}

/** Read local values without connecting. The last degradation notice also
 * covers a notice received after protocol opt-in and before a health read. */
export function _readSystemHealth() {
	return { protocolState: _protocolState, flowDegraded: _flowDegraded, degradationNotice: _degradationNotice };
}

/** @param {() => void} onChange */
export function _observeSystemHealth(onChange) {
	_onHealthChange = onChange;
	onChange();
}

/** @internal Tests only. */
export function _resetProtocolNotices() {
	_stopNotices?.();
	_stopNotices = null;
	_onHealthChange = null;
	_protocolState = null;
	_protocolStaleWarned = false;
	_flowDegraded = false;
	_degradationNotice = null;
}
