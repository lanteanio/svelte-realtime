// @ts-check
import { copyErrorIssues, copyErrorMetadata } from '../shared/error-metadata.js';
import { monotonicNow, setTimer, clearTimer } from '../shared/runtime.js';
import { LiveError } from './live-error.js';
import { _handlerOf } from './stream-declaration.js';
import { CALL_HANDLER, CALL_PATH, _assertRegistrationRevision } from './registration.js';
import { _IS_DEV } from './env.js';
import { _validPathRe, _DEFAULT_MAX_ENVELOPE_DEPTH, exceedsEnvelopeDepth } from './validate.js';
import { registry, state } from './state.js';
import { _contextFailure, _getCtxHelpers, _buildCtx } from './ctx.js';
import { _recordRpcMetrics, _recordRejectedRpc, _registeredPathLabel } from './metrics.js';
import { _isShuttingDown, _enterInFlight, _exitInFlight } from './lifecycle.js';
import { REALTIME_ERROR_IDS, realtimeErrorCode, realtimeErrorMessage } from '../error-registry.js';
import { _isTenancyEnabled } from './tenant.js';
import { _getAuthenticatedId } from './identity.js';
import { _checkRegistryRateLimit } from './rate-limit.js';
import { hasPlatformCapability } from './platform-contract.js';
import { diagnosticErrorMessage, emitOperationalEvent } from '../shared/diagnostic.js';
import { printDevStack } from './runtime-failure.js';
import { _serializationError, _reportUnserializableResponse } from './response-serialize.js';
import { _report } from './reporter.js';
import { _STARTING } from './rpc-admission.js';

const textDecoder = new TextDecoder();

// Seam: the guard / middleware / lazy-resolve / registry machinery stays in
// server.js (entangled with the registry + _globalMiddleware); the upload pump
// reaches it through these, injected at init.
let _unknownPathReply, _isLazyResolved, _resolveRegistryEntry, _resolveWhenLoaded, _whenAllLoaded, _resolveGuard, _runGuard, _runWithMiddleware;
export function installUpload(seams) {
	_unknownPathReply = seams.unknownPathReply;
	_resolveRegistryEntry = seams.resolveRegistryEntry;
	_isLazyResolved = seams.isLazyResolved;
	_whenAllLoaded = seams.whenAllLoaded;
	_resolveWhenLoaded = seams.resolveWhenLoaded;
	_resolveGuard = seams.resolveGuard;
	_runGuard = seams.runGuard;
	_runWithMiddleware = seams.runWithMiddleware;
}

// - Streaming uploads (live.upload) -----------------------------------------
//
// Wire format (client -> server):
//
//   Chunk frame (byte[0] = 0x01):
//     [0]      0x01 - chunk marker
//     [1]      flags
//                bit 0: hasArgs   (set on chunk 0 only)
//                bit 1: isLast
//                bits 2-7: reserved (must be 0)
//     [2..5]   streamId, big-endian uint32
//     [6..9]   seq, big-endian uint32 (0-indexed)
//     [10..]   if hasArgs:
//                [10..11] argsLen, big-endian uint16
//                [12..12+argsLen-1] argsJson UTF-8: { path, args? } (credit mode)
//                                   or { rpc: path, args? } (legacy, no credits)
//                [12+argsLen..] payload bytes
//              else:
//                [10..] payload bytes
//
//   Control frame (byte[0] = 0x02):
//     [0]      0x02 - control marker
//     [1]      ctrlType (0x10 = client cancel)
//     [2..5]   streamId
//     [6..]    type-specific payload
//
// Wire format (server -> client):
//   platform.send(ws, '__upload', streamIdHex, payload) where payload is one of:
//     { ok: true, data: <handler return> }
//     { ok: false, code, error }
//     { flow: 1, creditEnd }   nonterminal receiver credit (credit mode only)
//   Any of them may carry `__cap` (the adapter's maxPayloadLength) when it is
//   the first envelope on the connection; RPC responses carry it the same way.
//
// Credit mode: a sender whose chunk-0 header names `path` may send sequence
// numbers below the largest `creditEnd` it has received (initially 1, so only
// chunk 0 before the first grant). Credits are granted after authorization
// and as the handler consumes `ctx.stream`, keeping at most
// `maxBufferedChunks` chunks queued. A chunk beyond the credit fails the
// upload with FLOW_BACKPRESSURE. docs/upload-wire.md is the full contract.
//
// Per-chunk overhead is 10 bytes (12 + argsLen on chunk 0). For 64KB chunks
// that's 0.015% overhead.

export const _UPLOAD_FRAME_CHUNK = 0x01;
export const _UPLOAD_FRAME_CONTROL = 0x02;
const _UPLOAD_CTRL_CANCEL = 0x10;
const _UPLOAD_FLAG_HAS_ARGS = 0x01;
const _UPLOAD_FLAG_IS_LAST = 0x02;
const _UPLOAD_FLAG_RESERVED_MASK = 0xFC;

// Caps applied during the brief 'pending' window between chunk-0 arriving
// and the handler being resolved. Three boundaries on memory:
//   - _UPLOAD_PENDING_MAX_CHUNKS bounds queue depth for tiny chunks.
//   - _UPLOAD_PENDING_MAX_SIZE bounds total bytes per stream.
//   - state.UPLOAD_PENDING_MAX_AGGREGATE bounds total bytes across ALL streams
//     in the pending phase, so an attacker cannot multiply per-stream
//     caps by opening many concurrent connections / streamIds. Apps
//     with large legitimate concurrent uploads can raise it via
//     _setUploadCapsForTest in tests, or via a future runtime knob.
// Once the handler is resolved, per-handler caps in __uploadOptions take over.
const _UPLOAD_PENDING_MAX_CHUNKS = 64;
const _UPLOAD_PENDING_MAX_SIZE = 16 * 1024 * 1024;
// Admission before route lookup cannot depend on private handler options.
const _UPLOAD_PENDING_MAX_PER_SESSION = 4;
/** @type {WeakMap<object, number>} */
const _pendingUploadStarts = new WeakMap();

/**
 * @internal Per-WS upload registry (Map<streamId, uploadEntry>). WeakMap so
 * connections that GC before close() don't leak entries.
 * @type {WeakMap<any, Map<number, any>>}
 */
export const _wsUploads = new WeakMap();

/**
 * Uploads admitted past authorization in this process, for
 * `maxConcurrentTotal`. Uploads still awaiting authorization are bounded per
 * session instead, so a burst of starts cannot refuse every one of them. A slot
 * is released once the upload has settled AND its chain (middleware, handler)
 * has returned, so a handler that ignores its abort signal keeps occupying the
 * slot it was admitted with.
 */
let _totalActiveUploads = 0;

/** Bytes queued in `ctx.stream` across every running upload, unread by handlers. */
let _bufferedUploadBytes = 0;

/**
 * Per-tenant occupancy across sessions and endpoints: admitted uploads and
 * their unread buffered bytes. Keyed by `ctx.tenantId`; with a tenant
 * resolver, uploads it leaves unscoped share the `null` entry. Entries are
 * dropped when both counts reach zero.
 * @type {Map<string | null, { uploads: number, bytes: number }>}
 */
const _tenantUploads = new Map();

/**
 * Admitted uploads per session, held like the process slot: a cancelled
 * upload leaves the session's registry at once, but its handler may still be
 * running, so the session keeps counting it until the slot is released.
 * @type {WeakMap<object, { uploads: number }>}
 */
const _sessionSlots = new WeakMap();

/**
 * Admitted uploads per authenticated user (tenant-scoped id) across sessions,
 * for `maxConcurrentPerUser`. Anonymous uploads are charged to their session
 * instead. Entries are dropped at zero.
 * @type {Map<string, { uploads: number }>}
 */
const _userUploads = new Map();

function _recordUploadLimit(limit) {
	state.metricsInstruments?.uploadLimits?.inc({ limit });
}

function _clearUploadTimers(upload) {
	if (!upload) return;
	if (upload._totalTimer !== null) { clearTimer(upload._totalTimer); upload._totalTimer = null; }
	if (upload._chunkTimer !== null) { clearTimer(upload._chunkTimer); upload._chunkTimer = null; }
}

function _armTotalTimer(upload) {
	const ms = upload.options?.timeout;
	if (!ms || !Number.isFinite(ms) || ms <= 0 || upload.phase !== 'running') return;
	if (upload._totalTimer !== null) clearTimer(upload._totalTimer);
	upload._totalTimer = setTimer(() => {
		upload._totalTimer = null;
		if (upload.phase !== 'settled') upload.fail('TIMEOUT', 'upload timed out');
	}, ms);
}

function _resetChunkTimer(upload) {
	if (upload._chunkTimer !== null) { clearTimer(upload._chunkTimer); upload._chunkTimer = null; }
	if (upload.phase !== 'running' || upload.lastReceived || upload._reauthInflight) return;
	// Do not blame the client while the server has withheld flow-control credit.
	if (upload.flow && upload.expectedSeq >= upload.creditEnd) return;
	const ms = upload.options?.chunkTimeoutMs;
	if (!ms || !Number.isFinite(ms) || ms <= 0) return;
	upload._chunkTimer = setTimer(() => {
		upload._chunkTimer = null;
		if (upload.phase !== 'settled' && !upload.lastReceived) {
			upload.fail('TIMEOUT', 'Upload stalled while waiting for the next chunk. Increase chunkTimeoutMs in live.upload to allow longer pauses.');
		}
	}, ms);
}

function _releaseReauthHeldBytes(upload) {
	if (!upload) return;
	if (upload._reauthHeldBytes > 0) {
		_bufferedUploadBytes = Math.max(0, _bufferedUploadBytes - upload._reauthHeldBytes);
		if (upload._bucket) upload._bucket.entry.bytes = Math.max(0, upload._bucket.entry.bytes - upload._reauthHeldBytes);
		upload._reauthHeldBytes = 0;
	}
	upload._reauthHeldChunks = 0;
	upload._reauthHeld = null;
}

function _startReauth(upload) {
	upload._lastReauthBytes = upload.bytesReceived;
	if (upload._chunkTimer !== null) { clearTimer(upload._chunkTimer); upload._chunkTimer = null; }
	const run = (async () => {
		try {
			await _runGuard(upload._reauthGuardFn, upload._reauthCtx);
		} catch (err) {
			if (upload.phase !== 'settled') {
				const code = (err && /** @type {any} */ (err).code) || 'UNAUTHENTICATED';
				const msg = (err && /** @type {any} */ (err).message) || 'reauth failed';
				upload.fail(code, msg, err instanceof LiveError ? err : undefined);
			}
			return;
		}
		if (upload.phase !== 'running') {
			_releaseReauthHeldBytes(upload);
			return;
		}
		const held = upload._reauthHeld;
		while (held && held.length > 0 && upload.phase === 'running') {
			const next = held[0];
			// If chunks arrived while this guard ran and crossed another
			// reauthEvery threshold, gate them behind a follow-up guard check.
			if (upload._reauthEvery > 0 && next.bytesAt - upload._lastReauthBytes >= upload._reauthEvery) {
				upload._reauthInflight = _startReauth(upload);
				return;
			}
			held.shift();
			if (next.payload) {
				const len = next.payload.byteLength;
				_bufferedUploadBytes = Math.max(0, _bufferedUploadBytes - len);
				if (upload._bucket) upload._bucket.entry.bytes = Math.max(0, upload._bucket.entry.bytes - len);
				upload._reauthHeldBytes = Math.max(0, upload._reauthHeldBytes - len);
				upload._reauthHeldChunks = Math.max(0, upload._reauthHeldChunks - 1);
				upload.streamWrap.push(next.payload);
			}
			if (next.isLast && upload.phase === 'running') upload.streamWrap.end();
		}
		if (upload._reauthHeld && upload._reauthHeld.length === 0) upload._reauthHeld = null;
		if (upload._reauthInflight === run) upload._reauthInflight = null;
		if (upload.phase === 'running') {
			upload._grantCredit?.();
			_resetChunkTimer(upload);
		}
	})();
	return run;
}

function _releaseUploadSlot(upload) {
	_clearUploadTimers(upload);
	_releaseReauthHeldBytes(upload);
	if (!upload._slot) return;
	upload._slot = false;
	upload.streamWrap?.release();
	_totalActiveUploads = Math.max(0, _totalActiveUploads - 1);
	upload._session.uploads--;
	upload._session = null;
	const user = upload._user;
	if (user) {
		upload._user = null;
		if (--user.entry.uploads === 0 && _userUploads.get(user.key) === user.entry) _userUploads.delete(user.key);
	}
	const bucket = upload._bucket;
	if (bucket) {
		upload._bucket = null;
		bucket.entry.uploads--;
		if (bucket.entry.uploads === 0 && bucket.entry.bytes === 0 && _tenantUploads.get(bucket.key) === bucket.entry) _tenantUploads.delete(bucket.key);
	}
}

/**
 * Cached `platform.maxPayloadLength` from whichever adapter is in use.
 * Constant per-process, so we capture it the first time we see a platform
 * with the field. Piggybacked onto the first upload response per WS so
 * clients can compute an optimal chunk size automatically.
 */
let _uploadMaxFrameSize = 0;

/** Per-WS set: clients that have already received the `__cap` hint. */
const _informedAboutUploadCap = new WeakSet();

function _captureUploadMaxFrameSize(platform) {
	if (_uploadMaxFrameSize > 0) return;
	if (platform && hasPlatformCapability(platform, 'maxPayloadLength') && platform.maxPayloadLength > 0) {
		_uploadMaxFrameSize = platform.maxPayloadLength;
	}
}

/** @internal Reset auto-discovery cache. Test-only. */
export function _resetUploadAutoDiscovery() {
	_uploadMaxFrameSize = 0;
}

function _streamIdHex(streamId) {
	return (streamId >>> 0).toString(16).padStart(8, '0');
}

// - Stream diagnostics (live.upload({ diagnostics: true })) -----------------
//
// One debug `upload.stream.started` once the endpoint resolves, and one
// `upload.stream.ended` from whichever path moves the upload to 'settled'
// (each settles only from an unsettled phase, so it fires once). Payload
// bytes never appear; the path is a registered endpoint key and the stream
// id matches ctx.upload.id and the requestId of error envelopes.

/** Failure code -> `upload.stream.ended` outcome. Unlisted codes: 'rejected'. */
const _UPLOAD_OUTCOME_BY_CODE = {
	CANCELLED: 'cancelled',
	DISCONNECTED: 'disconnected',
	FLOW_BACKPRESSURE: 'backpressure',
	PAYLOAD_TOO_LARGE: 'cap-exceeded',
	OVERLOADED: 'cap-exceeded',
	TOO_MANY_UPLOADS: 'cap-exceeded',
	INVALID_REQUEST: 'invalid'
};

/** @param {string} code */
function _uploadOutcomeFor(code) {
	return Object.hasOwn(_UPLOAD_OUTCOME_BY_CODE, code) ? _UPLOAD_OUTCOME_BY_CODE[code] : 'rejected';
}

function _uploadStreamStarted(upload, path) {
	upload._diag = true;
	upload._diagPath = path;
	upload._diagStart = monotonicNow();
	emitOperationalEvent({
		source: 'svelte-realtime',
		component: 'server.upload',
		event: 'upload.stream.started',
		severity: 'debug',
		dataClass: 'pseudonymous',
		message: 'An upload stream started.',
		attributes: { path, streamId: _streamIdHex(upload.streamId), credits: upload.flow }
	});
}

/**
 * @param {any} upload
 * @param {string} outcome
 * @param {string | null} code
 */
function _uploadStreamEnded(upload, outcome, code) {
	emitOperationalEvent({
		source: 'svelte-realtime',
		component: 'server.upload',
		event: 'upload.stream.ended',
		severity: 'debug',
		dataClass: 'pseudonymous',
		message: 'An upload stream ended.',
		attributes: {
			path: upload._diagPath,
			streamId: _streamIdHex(upload.streamId),
			outcome,
			code,
			bytes: upload.bytesReceived,
			chunks: upload.expectedSeq,
			durationMs: Math.max(0, Math.round(monotonicNow() - upload._diagStart))
		}
	});
}

/**
 * The `__cap` value to attach to a response on `ws`, or 0 when the cap is
 * unknown or this connection was already told. Shared by upload envelopes and
 * RPC responses so the first envelope of either kind carries it, and a client
 * that made any call before its first upload sizes chunk 0 from the real cap.
 *
 * @param {any} ws
 * @param {import('svelte-adapter-uws').Platform} platform
 * @returns {number}
 */
export function _takeUploadCapAnnouncement(ws, platform) {
	_captureUploadMaxFrameSize(platform);
	if (_uploadMaxFrameSize === 0 || _informedAboutUploadCap.has(ws)) return 0;
	_informedAboutUploadCap.add(ws);
	return _uploadMaxFrameSize;
}

/** Announce the cap again, because the connection refused the frame that named it. @param {any} ws */
export function _forgetUploadCapAnnouncement(ws) {
	_informedAboutUploadCap.delete(ws);
}

/**
 * Send an upload response envelope. Returns false when the payload could not
 * be serialized as JSON and was replaced with an INTERNAL_ERROR reply.
 * @param {any} ws
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {number} streamId
 * @param {Record<string, any>} payload
 * @param {{ path?: string, onError?: (path: string, error: unknown, ctx: any) => void, ctx?: any }} [failureCtx]
 * @returns {boolean}
 */
function _respondUpload(ws, platform, streamId, payload, failureCtx) {
	_captureUploadMaxFrameSize(platform);
	const requestId = _streamIdHex(streamId);
	let envelope = payload && payload.ok === false && payload.requestId === undefined
		? { ...payload, requestId }
		: payload;
	let willInform = false;
	if (_uploadMaxFrameSize > 0 && !_informedAboutUploadCap.has(ws)) {
		envelope = { ...envelope, __cap: _uploadMaxFrameSize };
		willInform = true;
	}
	try {
		platform.send(ws, '__upload', requestId, envelope);
		if (willInform) _informedAboutUploadCap.add(ws);
		return true;
	} catch (err) {
		if (payload && payload.flow === 1) return true;
		const fallback = willInform
			? { ok: false, code: 'INTERNAL_ERROR', error: 'Internal server error', requestId, __cap: _uploadMaxFrameSize }
			: { ok: false, code: 'INTERNAL_ERROR', error: 'Internal server error', requestId };
		let fallbackResult;
		let fallbackThrew = false;
		try {
			fallbackResult = platform.send(ws, '__upload', requestId, fallback);
			if (willInform && fallbackResult !== 2) _informedAboutUploadCap.add(ws);
		} catch {
			fallbackThrew = true;
		}
		const fallbackDropped = fallbackThrew || fallbackResult === 2;
		const serErr = fallbackDropped ? _serializationError(envelope) : undefined;
		if (!fallbackDropped || serErr !== undefined) {
			_reportUnserializableResponse(
				'server.upload',
				failureCtx?.path ?? '__upload__',
				requestId,
				serErr ?? err,
				envelope,
				failureCtx?.onError,
				failureCtx?.ctx ?? null
			);
			return false;
		}
		return true;
	}
}

/**
 * Answer a structurally identifiable upload/control frame with the same typed
 * protocol rejection used by text and binary RPC. The dispatcher calls this
 * before upload parsing or allocation, so an incompatible client cannot enter
 * application code or consume a stream slot, while the upload handle still
 * settles immediately instead of hanging until its timeout. Frames too short
 * to carry a stream id remain malformed and are dropped.
 *
 * @param {any} ws
 * @param {ArrayBuffer} data
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {{ ok: false, code: string, error: string, protocol: unknown }} rejection
 */
export function _rejectUploadForProtocol(ws, data, platform, rejection) {
	if (!(data instanceof ArrayBuffer) || data.byteLength < 6) return;
	const view = new DataView(data);
	const streamId = view.getUint32(2, false);
	// Only the first chunk starts a call; later chunks and control frames
	// belong to one already counted.
	if (state.metricsInstruments && view.getUint8(0) === _UPLOAD_FRAME_CHUNK && data.byteLength >= 10 && view.getUint32(6, false) === 0) {
		const header = _parseUploadChunkFrame(data)?.argsHeader;
		const path = header !== null && typeof header === 'object' && 'path' in header
			? (header.rpc === undefined ? header.path : undefined) : header?.rpc;
		_recordRejectedRpc(path, rejection.code, ws);
	}
	_respondUpload(ws, platform, streamId, rejection);
}

/**
 * Parse an upload chunk frame. Returns null if the frame is malformed.
 *
 * @param {ArrayBuffer} data
 * @param {number} [maxDepth] - envelope depth bound for the chunk-0 args header;
 *   defaults to the same bound the RPC paths use. Threaded from the caller so an
 *   app that tunes `maxEnvelopeDepth` gets ONE bound across every ingress.
 */
function _parseUploadChunkFrame(data, maxDepth = _DEFAULT_MAX_ENVELOPE_DEPTH) {
	const byteLength = data.byteLength;
	if (byteLength < 10) return null;

	const view = new DataView(data);
	const flags = view.getUint8(1);

	// Reject any frame with reserved bits set so future versions can use them
	// without breaking old clients (clients should send 0 for unknown bits).
	if ((flags & _UPLOAD_FLAG_RESERVED_MASK) !== 0) return null;

	const hasArgs = (flags & _UPLOAD_FLAG_HAS_ARGS) !== 0;
	const isLast = (flags & _UPLOAD_FLAG_IS_LAST) !== 0;
	const streamId = view.getUint32(2, false);
	const seq = view.getUint32(6, false);

	// Stream-shape invariant: chunk 0 carries the args header, later chunks don't.
	if (seq === 0 && !hasArgs) return null;
	if (seq !== 0 && hasArgs) return null;

	let payloadOffset = 10;
	let argsHeader = null;

	if (hasArgs) {
		if (byteLength < 12) return null;
		const argsLen = view.getUint16(10, false);
		if (argsLen === 0) return null;
		payloadOffset = 12 + argsLen;
		if (byteLength < payloadOffset) return null;
		try {
			const argsJson = textDecoder.decode(new Uint8Array(data, 12, argsLen));
			argsHeader = JSON.parse(argsJson);
		} catch {
			return null;
		}
		// Same post-parse depth cap as the RPC envelope paths (dispatch.js):
		// the uint16 argsLen budget (~64 KB) still admits ~30000 nesting
		// levels, enough to stack-overflow a host-app recursive walker on the
		// handler args. Treated as malformed: drop the frame.
		if (exceedsEnvelopeDepth(argsHeader, maxDepth)) return null;
	}

	const payload = byteLength > payloadOffset ? data.slice(payloadOffset) : null;
	return { hasArgs, isLast, streamId, seq, argsHeader, payload };
}

/**
 * Parse an upload control frame. Returns null if malformed.
 *
 * @param {ArrayBuffer} data
 */
function _parseUploadControlFrame(data) {
	if (data.byteLength < 6) return null;
	const view = new DataView(data);
	return {
		ctrlType: view.getUint8(1),
		streamId: view.getUint32(2, false)
	};
}

/**
 * Create the async-iterable wrapper that the upload handler consumes via
 * `for await (const chunk of ctx.stream)`.
 *
 * Wires `ctrl.signal` so any abort (cancel, disconnect, cap exceeded)
 * causes a pending `next()` to reject and clears the queue.
 *
 * @param {AbortController} ctrl
 * @param {() => void} onConsume
 * @param {(delta: number) => void} onBuffered - queued byte count changes
 */
function _createUploadStream(ctrl, onConsume, onBuffered) {
	/** @type {Uint8Array[]} */
	const queue = [];
	let queuedBytes = 0;
	function clear() {
		queue.length = 0;
		if (queuedBytes !== 0) { const freed = queuedBytes; queuedBytes = 0; onBuffered(-freed); }
	}
	/** @type {{ resolve: Function, reject: Function } | null} */
	let pending = null;
	let done = false;
	/** @type {Error | null} */
	let error = null;

	function _resolveNext(value, isDone) {
		if (!pending) return;
		const r = pending; pending = null;
		r.resolve({ value, done: isDone });
	}
	function _rejectNext(err) {
		if (!pending) return;
		const r = pending; pending = null;
		r.reject(err);
	}

	function push(chunk) {
		if (done) return;
		if (pending) { _resolveNext(chunk, false); onConsume(); return; }
		queue.push(chunk);
		queuedBytes += chunk.byteLength;
		onBuffered(chunk.byteLength);
	}

	function end() {
		if (done) return;
		done = true;
		if (pending && queue.length === 0) _resolveNext(undefined, true);
	}

	function abort(err) {
		if (error) return;
		done = true;
		error = err;
		clear();
		_rejectNext(err);
	}

	const onAbort = () => {
		const reason = ctrl.signal.reason;
		const err = reason instanceof Error
			? reason
			: new LiveError('CANCELLED', typeof reason === 'string' ? reason : 'upload cancelled');
		abort(err);
	};
	if (ctrl.signal.aborted) onAbort();
	else ctrl.signal.addEventListener('abort', onAbort, { once: true });

	const stream = {
		next() {
			if (queue.length > 0) {
				const value = /** @type {Uint8Array} */ (queue.shift());
				queuedBytes -= value.byteLength;
				onBuffered(-value.byteLength);
				onConsume();
				return Promise.resolve({ value, done: false });
			}
			if (error) return Promise.reject(error);
			if (done) return Promise.resolve({ value: undefined, done: true });
			return new Promise((resolve, reject) => { pending = { resolve, reject }; });
		},
		return() {
			done = true;
			clear();
			_resolveNext(undefined, true);
			return Promise.resolve({ value: undefined, done: true });
		},
		throw(err) {
			abort(err);
			return Promise.reject(err);
		},
		[Symbol.asyncIterator]() { return this; }
	};

	return {
		stream,
		push,
		end,
		abort,
		// Drop whatever the handler left unread once the upload is over.
		release() { done = true; clear(); },
		get waiting() { return pending !== null; },
		get queueLength() { return queue.length; }
	};
}

/**
 * Release pre-handler-resolution bytes attributed to an upload back to
 * the aggregate accumulator. Idempotent: zeros _pendingAggBytes after
 * release so a second call is a no-op. Called on transition out of
 * the pending phase and on every cleanup path that might short-circuit
 * the normal pending -> running transition.
 */
function _releasePendingUploadBytes(upload) {
	if (!upload || !upload._pendingAggBytes) return;
	state.pendingUploadBytes = Math.max(0, state.pendingUploadBytes - upload._pendingAggBytes);
	upload._pendingAggBytes = 0;
}

function _releasePendingUploadStart(ws, upload) {
	if (!upload._pendingStart) return;
	upload._pendingStart = false;
	const remaining = (_pendingUploadStarts.get(ws) || 0) - 1;
	// A zero entry is weakly held and avoids allocating a map slot per upload.
	_pendingUploadStarts.set(ws, remaining);
}

/**
 * Remove an upload from the registry and decrement the global counter.
 * Idempotent.
 */
function _cleanupUpload(ws, perWs, streamId, upload) {
	if (upload) {
		_clearUploadTimers(upload);
		_releaseReauthHeldBytes(upload);
		upload.pendingChunks = null;
		_releasePendingUploadBytes(upload);
	}
	// A cancelled start may settle after this ID was reused by another upload.
	if (!perWs || perWs.get(streamId) !== upload) return;
	perWs.delete(streamId);
	if (perWs.size === 0) _wsUploads.delete(ws);
}

/**
 * Synchronously create a pending upload entry. The entry is registered in the
 * per-WS map BEFORE the async start path begins so subsequent chunks arriving
 * during setup are queued (in `pendingChunks`) instead of dropped.
 *
 * Phase transitions: 'pending' -> 'running' (after handler resolved) -> 'settled'.
 * 'settled' is also reachable directly from 'pending' on capacity rejection,
 * disconnect, or cancellation before the handler starts.
 */
function _createUploadEntry(ws, perWs, streamId, platform, path) {
	const metricsStart = state.metricsInstruments ? monotonicNow() : 0;
	let outcomeRecorded = false;
	/** @type {any} */
	const upload = {
		streamId,
		phase: 'pending',
		// Credit mode: chunks below creditEnd may be sent. Legacy uploads
		// (flow false) keep the queue-overflow rejection instead.
		flow: false,
		creditEnd: 1,
		lastReceived: false,
		_pendingStart: true,
		// Admission: a maxConcurrentTotal slot, the session's and the user's
		// counts, and the tenant's occupancy.
		_slot: false,
		_session: null,
		_user: null,
		_bucket: null,
		pendingChunks: [],
		expectedSeq: 0,
		bytesReceived: 0,
		options: null,
		streamWrap: null,
		ctrl: null,
		// Re-auth state. Populated by `_startUpload` once the guard has
		// resolved when `live.upload({ reauthEvery })` opt-in is set; left
		// unset (0 / null) for legacy uploads so the chunk pump's cheap
		// numeric check stays a single comparison on the hot path.
		_reauthEvery: 0,
		_reauthGuardFn: null,
		_reauthCtx: null,
		_lastReauthBytes: 0,
		_reauthInflight: null,
		_reauthHeld: null,
		_reauthHeldBytes: 0,
		_reauthHeldChunks: 0,
		_grantCredit: null,
		_totalTimer: null,
		_chunkTimer: null,
		recordOutcome(code) {
			if (outcomeRecorded) return;
			outcomeRecorded = true;
			if (!state.metricsInstruments) return;
			_recordRpcMetrics(_registeredPathLabel(path), code, metricsStart, ws);
		},
		// Stream diagnostics; see _uploadStreamStarted.
		_diag: false,
		_diagPath: '',
		_diagStart: 0,
		_onError: undefined,
		_ctx: null,
		fail(code, error, metadata = undefined) {
			if (upload.phase === 'settled') return;
			upload.phase = 'settled';
			_clearUploadTimers(upload);
			_releaseReauthHeldBytes(upload);
			upload.pendingChunks = null;
			_releasePendingUploadBytes(upload);
			upload.recordOutcome(code);
			if (upload._diag) _uploadStreamEnded(upload, _uploadOutcomeFor(code), code);
			const issues = copyErrorIssues(metadata);
			if (upload.ctrl) {
				try {
					const abortErr = new LiveError(code, error, metadata);
					if (issues !== undefined) /** @type {any} */ (abortErr).issues = issues;
					upload.ctrl.abort(abortErr);
				} catch {}
			}
			/** @type {any} */
			const result = { ok: false, code, error };
			if (metadata !== undefined) Object.assign(result, copyErrorMetadata(metadata));
			if (issues !== undefined) result.issues = issues;
			_respondUpload(ws, platform, streamId, result, { path: typeof path === 'string' ? path : '__upload__', onError: upload._onError, ctx: upload._ctx });
			_cleanupUpload(ws, perWs, streamId, upload);
		}
	};
	return upload;
}

/**
 * Handle a 0x01 upload chunk frame.
 *
 * @param {any} ws
 * @param {ArrayBuffer} data
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {{ beforeExecute?: Function, onError?: Function, maxEnvelopeDepth?: number }} [options]
 */
export function _handleUploadChunkFrame(ws, data, platform, options) {
	// Same normalization as the text/binary RPC ingresses in dispatch.js, so the
	// three paths cannot drift on a falsy/omitted option.
	const parsed = _parseUploadChunkFrame(data, (options && options.maxEnvelopeDepth) || _DEFAULT_MAX_ENVELOPE_DEPTH);
	if (!parsed) {
		if (_IS_DEV) console.warn('[svelte-realtime] Malformed upload chunk frame; dropping\n  See: https://svti.me/uploads');
		return;
	}

	const { isLast, streamId, seq, argsHeader, payload } = parsed;
	let perWs = _wsUploads.get(ws);

	if (seq === 0) {
		const creditMode = argsHeader !== null && typeof argsHeader === 'object' && 'path' in argsHeader;
		const metricsPath = creditMode ? (argsHeader.rpc === undefined ? argsHeader.path : undefined) : argsHeader?.rpc;
		// Graceful shutdown: reject a NEW upload, symmetric with the RPC paths.
		// Continuation frames (seq !== 0) for an already-running upload are
		// in-flight work and fall through to the normal path below.
		if (_isShuttingDown(platform)) {
			_recordRejectedRpc(metricsPath, 'UNAVAILABLE', ws);
			_respondUpload(ws, platform, streamId, {
				ok: false, code: 'UNAVAILABLE', error: 'Server is shutting down'
			});
			return;
		}
		if (perWs && perWs.has(streamId)) {
			_recordRejectedRpc(metricsPath, 'INVALID_REQUEST', ws);
			_respondUpload(ws, platform, streamId, {
				ok: false, code: 'INVALID_REQUEST', error: 'streamId already active'
			});
			return;
		}
		const pendingStarts = _pendingUploadStarts.get(ws) || 0;
		if (pendingStarts >= _UPLOAD_PENDING_MAX_PER_SESSION) {
			_recordRejectedRpc(metricsPath, 'TOO_MANY_UPLOADS', ws);
			_respondUpload(ws, platform, streamId, {
				ok: false, code: 'TOO_MANY_UPLOADS', error: 'too many uploads awaiting authorization on this session'
			});
			return;
		}
		// Aggregate pre-handler-resolution memory cap. Reject chunk-0
		// BEFORE allocating the pending entry so the registry does not
		// even hold a record of the rejected upload. The worker-wide limit
		// bounds memory across sockets while handlers are still pending.
		const initialBytes = payload ? payload.byteLength : 0;
		if (state.pendingUploadBytes + initialBytes > state.UPLOAD_PENDING_MAX_AGGREGATE) {
			_recordRejectedRpc(metricsPath, 'OVERLOADED', ws);
			_respondUpload(ws, platform, streamId, {
				ok: false, code: 'OVERLOADED',
				error: 'pending-upload aggregate buffer cap exceeded; retry shortly'
			});
			return;
		}
		if (!perWs) { perWs = new Map(); _wsUploads.set(ws, perWs); }

		const upload = _createUploadEntry(ws, perWs, streamId, platform, metricsPath);
		upload.flow = creditMode;
		upload.lastReceived = isLast;
		upload.bytesReceived = initialBytes;
		upload.expectedSeq = 1;
		upload.pendingChunks.push({ payload, isLast });
		upload._pendingAggBytes = initialBytes;
		state.pendingUploadBytes += initialBytes;
		perWs.set(streamId, upload);
		_pendingUploadStarts.set(ws, pendingStarts + 1);

		_startUpload(ws, perWs, streamId, upload, argsHeader, platform, options);
		return;
	}

	const upload = perWs?.get(streamId);
	if (!upload || upload.phase === 'settled') {
		// Late chunk for an upload that already finished or was cancelled.
		// Drop silently - common race when the handler returns early.
		return;
	}

	if (upload.lastReceived) {
		upload.fail('INVALID_REQUEST', 'upload chunk received after final chunk');
		return;
	}
	if (seq !== upload.expectedSeq) {
		upload.fail('INVALID_REQUEST', `out-of-order chunk: expected ${upload.expectedSeq}, got ${seq}`);
		return;
	}
	if (upload.flow && seq >= upload.creditEnd) {
		upload.fail('FLOW_BACKPRESSURE', 'upload chunk exceeds receiver credit');
		return;
	}
	upload.expectedSeq = seq + 1;
	if (isLast) upload.lastReceived = true;

	const payloadLen = payload ? payload.byteLength : 0;
	if (payloadLen > 0) upload.bytesReceived += payloadLen;

	if (upload.phase === 'pending') {
		// Bound memory while the handler is being resolved.
		if (upload.bytesReceived > _UPLOAD_PENDING_MAX_SIZE) {
			upload.fail(
				realtimeErrorCode(REALTIME_ERROR_IDS.UPLOAD_START_LIMIT),
				realtimeErrorMessage(REALTIME_ERROR_IDS.UPLOAD_START_LIMIT)
			);
			return;
		}
		if (upload.pendingChunks.length >= _UPLOAD_PENDING_MAX_CHUNKS) {
			upload.fail('FLOW_BACKPRESSURE', 'too many chunks queued during upload start');
			return;
		}
		// Aggregate cap also applies to follow-on chunks while pending.
		// upload.fail() releases the bytes via _releasePendingUploadBytes.
		if (state.pendingUploadBytes + payloadLen > state.UPLOAD_PENDING_MAX_AGGREGATE) {
			upload.fail('OVERLOADED', 'pending-upload aggregate buffer cap exceeded');
			return;
		}
		upload.pendingChunks.push({ payload, isLast });
		upload._pendingAggBytes += payloadLen;
		state.pendingUploadBytes += payloadLen;
		return;
	}

	// Running phase
	if (upload.bytesReceived > upload.options.maxSize) {
		upload.fail(
			realtimeErrorCode(REALTIME_ERROR_IDS.UPLOAD_MAX_SIZE),
			realtimeErrorMessage(REALTIME_ERROR_IDS.UPLOAD_MAX_SIZE)
		);
		return;
	}
	// reauthEvery: check BEFORE delivering this chunk to the handler so no
	// bytes past the threshold reach ctx.stream while async re-auth is pending.
	const needsReauth = upload._reauthInflight !== null || (
		upload._reauthEvery > 0 && upload._reauthGuardFn !== null &&
		upload.bytesReceived - upload._lastReauthBytes >= upload._reauthEvery
	);
	if (needsReauth) {
		// Enforce chunk and byte quotas BEFORE starting an async guard so an
		// overflowing frame fails immediately without pinning the upload slot.
		if (payloadLen > 0) {
			if (upload.streamWrap.queueLength + upload._reauthHeldChunks >= upload.options.maxBufferedChunks) {
				upload.fail('FLOW_BACKPRESSURE', 'upload buffer overflow - handler not draining fast enough');
				return;
			}
			const limit = _bufferedUploadBytes + payloadLen > upload.options.maxBufferedBytesTotal ? 'process_bytes'
				: upload._bucket && upload._bucket.entry.bytes + payloadLen > upload.options.maxBufferedBytesPerTenant ? 'tenant_bytes' : null;
			if (limit !== null) {
				_recordUploadLimit(limit);
				upload.fail('OVERLOADED', 'unread upload bytes exceed the buffer quota; retry shortly');
				return;
			}
		}
		if (!upload._reauthInflight) upload._reauthInflight = _startReauth(upload);
		// Skip appending empty non-final frames so zero-byte floods cannot grow _reauthHeld.
		if (payloadLen > 0 || isLast) {
			if (payloadLen > 0) {
				_bufferedUploadBytes += payloadLen;
				if (upload._bucket) upload._bucket.entry.bytes += payloadLen;
				upload._reauthHeldBytes += payloadLen;
				upload._reauthHeldChunks++;
			}
			if (!upload._reauthHeld) upload._reauthHeld = [];
			upload._reauthHeld.push({
				payload: payloadLen > 0 ? new Uint8Array(payload) : null,
				isLast,
				bytesAt: upload.bytesReceived
			});
		}
		return;
	}
	if (payloadLen > 0) {
		if (upload.streamWrap.queueLength >= upload.options.maxBufferedChunks) {
			upload.fail('FLOW_BACKPRESSURE', 'upload buffer overflow - handler not draining fast enough');
			return;
		}
		// A chunk handed straight to a waiting handler is never buffered.
		if (!upload.streamWrap.waiting) {
			const limit = _bufferedUploadBytes + payloadLen > upload.options.maxBufferedBytesTotal ? 'process_bytes'
				: upload._bucket && upload._bucket.entry.bytes + payloadLen > upload.options.maxBufferedBytesPerTenant ? 'tenant_bytes' : null;
			if (limit !== null) {
				_recordUploadLimit(limit);
				upload.fail('OVERLOADED', 'unread upload bytes exceed the buffer quota; retry shortly');
				return;
			}
		}
		upload.streamWrap.push(new Uint8Array(payload));
	}
	if (isLast) {
		if (upload._chunkTimer !== null) { clearTimer(upload._chunkTimer); upload._chunkTimer = null; }
		upload.streamWrap.end();
	} else if (payloadLen > 0) {
		// An empty frame is no progress: it must neither restart nor pause the wait.
		_resetChunkTimer(upload);
	}
}

/**
 * Handle a 0x02 upload control frame.
 *
 * @param {any} ws
 * @param {ArrayBuffer} data
 * @param {import('svelte-adapter-uws').Platform} platform
 */
export function _handleUploadControlFrame(ws, data, platform) {
	const parsed = _parseUploadControlFrame(data);
	if (!parsed) {
		if (_IS_DEV) console.warn('[svelte-realtime] Malformed upload control frame; dropping\n  See: https://svti.me/uploads');
		return;
	}

	const { ctrlType, streamId } = parsed;
	const perWs = _wsUploads.get(ws);
	const upload = perWs?.get(streamId);

	if (ctrlType === _UPLOAD_CTRL_CANCEL) {
		if (data.byteLength !== 6) {
			if (_IS_DEV) console.warn('[svelte-realtime] Malformed upload cancel control frame (expected 6 bytes); dropping\n  See: https://svti.me/uploads');
			return;
		}
		if (!upload || upload.phase === 'settled') return;
		upload.fail('CANCELLED', 'upload cancelled by client');
		return;
	}

	if (_IS_DEV) {
		console.warn(`[svelte-realtime] Unknown upload control type 0x${ctrlType.toString(16)} for stream ${_streamIdHex(streamId)}\n  See: https://svti.me/uploads`);
	}
}

/**
 * Resolve the registered live.upload handler, transition the upload from
 * 'pending' to 'running', drain queued chunks, and drive the handler with the
 * async-iterable. All response paths route through `upload.fail()` or the
 * success branch exactly once (guarded by `upload.phase`).
 *
 * @param {any} ws
 * @param {Map<number, any>} perWs
 * @param {number} streamId
 * @param {any} upload - pre-registered pending entry from _handleUploadChunkFrame
 * @param {any} argsHeader - parsed { rpc, args } from chunk 0
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {{ beforeExecute?: Function, onError?: Function }} [options]
 */
async function _startUpload(ws, perWs, streamId, upload, argsHeader, platform, options) {
	let path = '';
	/** @type {any} */ let ctx = null;
	let handlerStarted = false;
	/** @type {Promise<void> | null} */ let chainRun = null;
	let refusedByMiddleware = false;
	let chainFailed = false;
	// Set where the server itself answered the upload. A client cancel, a cap
	// overflow while pending or a disconnect also settles it, but a late next()
	// after one of those is no middleware fault worth a warning.
	let answeredByServer = false;

	// Count the upload handler as in-flight so onShutdown's drain waits for it.
	// Uploads are the longest-running handler (they span every chunk via the
	// for-await), so the drain must not resolve and let the adapter close the
	// socket mid-write. Paired with the _exitInFlight in the finally below; the
	// finally runs on every exit path (early return, throw, stream abort).
	_enterInFlight();
	try {
		// Credit-mode headers name the endpoint `path`; legacy headers `rpc`.
		// Servers without credit support answer a `path` header with this same
		// 'missing rpc path' rejection before any lookup or guard, which is how
		// a credit-mode client detects them and resends in legacy mode.
		if (upload.flow) {
			if (typeof argsHeader.path !== 'string' || argsHeader.rpc !== undefined) {
				upload.fail('INVALID_REQUEST', 'invalid upload header');
				return;
			}
			path = argsHeader.path;
		} else if (!argsHeader || typeof argsHeader.rpc !== 'string') {
			upload.fail('INVALID_REQUEST', 'missing rpc path');
			return;
		} else {
			path = argsHeader.rpc;
		}
		const args = Array.isArray(argsHeader.args) ? argsHeader.args : [];

		if (!_validPathRe.test(path)) {
			upload.fail('INVALID_REQUEST', 'Invalid path');
			return;
		}

		// The chunks that arrive during both waits have their own limit; these count the header.
		if (!_isLazyResolved()) {
			const loaded = await _whenAllLoaded(ws, argsHeader);
			if (upload.phase === 'settled') return;
			if (loaded.reason !== undefined) {
				upload.fail('OVERLOADED', loaded === _STARTING ? 'the server is still starting; retry shortly' : 'too many calls wait for a module to load; retry shortly');
				return;
			}
		}

		const registrationRevision = state.registrationRevision;
		const entry = /** @type {any} */ (registry.get(path));
		let fn;
		if (entry?.__lazy) {
			const resolved = await _resolveWhenLoaded(ws, entry, path, _streamIdHex(streamId), argsHeader);
			if (resolved.reason !== undefined) {
				upload.fail('OVERLOADED', 'too many calls wait for a module to load; retry shortly');
				return;
			}
			if (resolved.failure) throw resolved.error;
			fn = resolved.fn;
		} else fn = await _resolveRegistryEntry(path);
		if (upload.phase === 'settled') return;

		if (!fn) {
			// Unregistered, client-controlled path (from the upload chunk-0 args
			// header): fold to a bounded label, mirroring the RPC NOT_FOUND sites.
			const reply = _unknownPathReply(ws, path);
			upload.recordOutcome(reply.code === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'NOT_FOUND');
			upload.fail(reply.code, reply.error);
			return;
		}
		if (/** @type {any} */ (fn).__uploadOptions?.diagnostics === true) _uploadStreamStarted(upload, path);
		upload.ctrl = new AbortController();
		// Grant credits as the handler consumes. A grant is sent once at
		// least half the window is free, so a fast consumer costs one small
		// envelope per half window rather than one per chunk.
		const grantCredit = () => {
			if (!upload.flow || upload.phase !== 'running' || upload.lastReceived || upload._reauthInflight) return;
			const win = upload.options.maxBufferedChunks;
			const end = upload.expectedSeq + win - (upload.streamWrap.queueLength + upload._reauthHeldChunks);
			if (end - upload.creditEnd >= Math.max(1, win >>> 1)) {
				upload.creditEnd = end;
				_respondUpload(ws, platform, streamId, { flow: 1, creditEnd: end });
				// Extending an open window is receiver activity. Only resume a
				// paused deadline when the sender can start sending again.
				if (upload._chunkTimer === null) _resetChunkTimer(upload);
			}
		};
		upload._grantCredit = grantCredit;
		upload.streamWrap = _createUploadStream(upload.ctrl, grantCredit, delta => {
			_bufferedUploadBytes += delta;
			if (upload._bucket) upload._bucket.entry.bytes += delta;
		});

		const requestId = _streamIdHex(streamId);
		try {
			ctx = _buildCtx(ws.getUserData(), ws, platform, _getCtxHelpers(platform), null, null, requestId);
			ctx[CALL_PATH] = path;
			ctx[CALL_HANDLER] = fn;
		} catch (err) {
			const failure = _contextFailure(path, requestId, err, options);
			upload.fail(failure.code, failure.error);
			return;
		}
		ctx.stream = upload.streamWrap.stream;
		ctx.abortSignal = upload.ctrl.signal;
		ctx.signal = ctx.abortSignal;
		ctx.upload = { id: _streamIdHex(streamId) };
		upload._onError = options?.onError;
		upload._ctx = ctx;

		const runChain = async () => {
			const modulePath = /** @type {any} */ (fn).__modulePath || path.substring(0, path.lastIndexOf('/'));
			const guardFn = await _resolveGuard(modulePath);
			if (guardFn) await _runGuard(guardFn, ctx);
			_assertRegistrationRevision(registrationRevision);

			if (upload.phase === 'settled') return;
			// Keep pending caps active while authorization is unresolved. Handler
			// type and configured limits become visible only after access succeeds.
			const endpoint = /** @type {any} */ (fn);
			if (endpoint.__isStream) {
				if (state.maskNotFound) {
					if (_getAuthenticatedId(ctx) !== null) throw new LiveError('FORBIDDEN', 'Access denied');
					throw new LiveError('UNAUTHENTICATED', 'Authentication required');
				}
				throw new LiveError('INVALID_REQUEST', 'Not an upload endpoint');
			}
			if (!endpoint.__isUpload) throw new LiveError('INVALID_REQUEST', 'Not an upload endpoint');
			const uploadOptions = /** @type {any} */ (fn).__uploadOptions;
			if (upload.bytesReceived > uploadOptions.maxSize) throw new LiveError(
				realtimeErrorCode(REALTIME_ERROR_IDS.UPLOAD_MAX_SIZE),
				realtimeErrorMessage(REALTIME_ERROR_IDS.UPLOAD_MAX_SIZE)
			);
			if (options?.beforeExecute) {
				await options.beforeExecute(ws, path, args);
				_assertRegistrationRevision(registrationRevision);
				if (upload.phase === 'settled') return;
			}
			// The session counts its admitted uploads until their slots are
			// released, plus the starts still awaiting authorization.
			let session = _sessionSlots.get(ws);
			if (!session) { session = { uploads: 0 }; _sessionSlots.set(ws, session); }
			let othersInSession = session.uploads;
			for (const entry of perWs.values()) if (entry !== upload && !entry._slot) othersInSession++;
			if (othersInSession >= uploadOptions.maxConcurrentPerSession) { _recordUploadLimit('session'); throw new LiveError('TOO_MANY_UPLOADS', 'too many concurrent uploads on this session'); }
			// One user across all of their sessions; an anonymous caller is its session.
			const uid = _getAuthenticatedId(ctx);
			const userKey = uid === null ? null : (ctx.tenantId ?? '') + '\0' + String(uid);
			const user = userKey === null ? session : (_userUploads.get(userKey) || { uploads: 0 });
			if (user.uploads >= uploadOptions.maxConcurrentPerUser) { _recordUploadLimit('user'); throw new LiveError('TOO_MANY_UPLOADS', 'too many concurrent uploads for this user'); }
			if (_totalActiveUploads >= uploadOptions.maxConcurrentTotal) { _recordUploadLimit('process'); throw new LiveError('TOO_MANY_UPLOADS', 'too many concurrent uploads'); }
			// Without a tenant resolver there is no tenant to divide uploads by;
			// with one, uploads it leaves unscoped share one tenant's quota.
			const tenantKey = ctx.tenantId ?? null;
			const tenant = tenantKey !== null || _isTenancyEnabled() ? (_tenantUploads.get(tenantKey) || { uploads: 0, bytes: 0 }) : null;
			if (tenant && tenant.uploads >= uploadOptions.maxConcurrentPerTenant) { _recordUploadLimit('tenant'); throw new LiveError('TOO_MANY_UPLOADS', 'too many concurrent uploads for this tenant'); }
			// The chunks queued while pending enter the stream unread on admission.
			const queued = upload._pendingAggBytes;
			if (_bufferedUploadBytes >= uploadOptions.maxBufferedBytesTotal || _bufferedUploadBytes + queued > uploadOptions.maxBufferedBytesTotal) { _recordUploadLimit('process_bytes'); throw new LiveError('OVERLOADED', 'unread upload bytes exceed the buffer quota; retry shortly'); }
			if (tenant && (tenant.bytes >= uploadOptions.maxBufferedBytesPerTenant || tenant.bytes + queued > uploadOptions.maxBufferedBytesPerTenant)) { _recordUploadLimit('tenant_bytes'); throw new LiveError('OVERLOADED', 'unread upload bytes exceed the buffer quota; retry shortly'); }
			if (upload.bytesReceived > uploadOptions.maxSize) throw new LiveError(
				realtimeErrorCode(REALTIME_ERROR_IDS.UPLOAD_MAX_SIZE),
				realtimeErrorMessage(REALTIME_ERROR_IDS.UPLOAD_MAX_SIZE)
			);

			const _retryAfter = _checkRegistryRateLimit(fn, path, ctx);
			if (_retryAfter !== null) {
				const err = new LiveError('RATE_LIMITED', 'Too many requests');
				/** @type {any} */ (err).retryAfter = _retryAfter;
				throw err;
			}

			upload._slot = true;
			_totalActiveUploads++;
			session.uploads++;
			upload._session = session;
			if (userKey !== null) {
				user.uploads++;
				_userUploads.set(userKey, user);
				upload._user = { key: userKey, entry: user };
			}
			if (tenant) {
				tenant.uploads++;
				_tenantUploads.set(tenantKey, tenant);
				upload._bucket = { key: tenantKey, entry: tenant };
			}
			upload.options = uploadOptions;
			upload.phase = 'running';
			_releasePendingUploadStart(ws, upload);
			{
				const drained = upload.pendingChunks;
				upload.pendingChunks = null;
				_releasePendingUploadBytes(upload);
				for (let i = 0; i < drained.length; i++) {
					const chunk = drained[i];
					if (chunk.payload && chunk.payload.byteLength > 0) {
						if (upload.streamWrap.queueLength >= uploadOptions.maxBufferedChunks) {
							throw new LiveError('FLOW_BACKPRESSURE', 'upload buffer overflow - handler not draining fast enough');
						}
						upload.streamWrap.push(new Uint8Array(chunk.payload));
					}
					if (chunk.isLast) upload.streamWrap.end();
				}
			}
			_armTotalTimer(upload);
			grantCredit();
			_resetChunkTimer(upload);

			// Capture guard + ctx for reauthEvery so the chunk pump can
			// re-run the same gate against the live ctx without re-resolving
			// the module path. Stored on the upload entry so the receive
			// path can fire it from a non-async context.
			if (uploadOptions.reauthEvery > 0 && guardFn) {
				upload._reauthGuardFn = guardFn;
				upload._reauthCtx = ctx;
				upload._reauthEvery = uploadOptions.reauthEvery;
				upload._lastReauthBytes = upload.bytesReceived;
			}

			_assertRegistrationRevision(registrationRevision);
			handlerStarted = true;
			const result = await _handlerOf(fn)(ctx, ...args);
			while (upload.phase !== 'settled' && upload._reauthInflight) await upload._reauthInflight;
			_assertRegistrationRevision(registrationRevision);
			if (upload.phase !== 'settled') {
				upload.phase = 'settled';
				_clearUploadTimers(upload);
				answeredByServer = true;
				const serialized = _respondUpload(ws, platform, streamId, { ok: true, data: result }, { path, onError: options?.onError, ctx });
				upload.recordOutcome(serialized ? '' : 'INTERNAL_ERROR');
				if (upload._diag) _uploadStreamEnded(upload, serialized ? 'completed' : 'handler-failed', serialized ? null : 'INTERNAL_ERROR');
			}
		};
		// The handler's answer goes out as soon as it returns, so middleware
		// work after next() (logging, cleanup) does not delay or change it. A
		// middleware that does not wait for next() therefore races the chain:
		// whichever settles the upload first answers, once. The chain promise
		// is kept so a middleware that drops or swallows next() cannot leave
		// the upload unanswered, or cleaned up under a running handler.
		// Once the upload is answered, a next() runs neither an inner
		// middleware nor the guard and handler, and rejects, as on RPC. Only a
		// server answer warns: the client settles uploads by cancelling too.
		const late = () => {
			if (upload.phase !== 'settled') return null;
			if (answeredByServer) emitOperationalEvent({
				source: 'svelte-realtime',
				component: 'server.upload',
				event: 'upload.middleware.next-after-answer',
				severity: 'warn',
				dataClass: 'application',
				message: 'A middleware called next() after the upload was answered; the rest of the chain did not run.',
				attributes: { path }
			});
			const refused = Promise.reject(new Error('middleware called next() after the upload was answered'));
			refused.catch(() => {});
			return refused;
		};
		const middlewareResult = await _runWithMiddleware(ctx, () => {
			chainRun = runChain();
			chainRun.catch(() => { chainFailed = true; });
			return chainRun;
		}, late);
		if (upload.phase !== 'settled') {
			// If nothing settled the upload yet, the middleware's return value
			// answers, as on RPC: a failure envelope refuses with its code. Otherwise the chain's own outcome
			// stands, including a failure the middleware caught. A middleware
			// that never called next() is a server bug.
			if (middlewareResult && middlewareResult.ok === false && typeof middlewareResult.code === 'string') {
				refusedByMiddleware = true;
				const err = new LiveError(middlewareResult.code, typeof middlewareResult.error === 'string' ? middlewareResult.error : middlewareResult.code, middlewareResult);
				const issues = copyErrorIssues(middlewareResult);
				if (issues !== undefined) /** @type {any} */ (err).issues = issues;
				throw err;
			}
			if (!chainRun) throw new Error('middleware returned without calling next() and without a failure envelope');
			await chainRun;
			if (upload.phase !== 'settled') throw new Error('upload chain ended without settling the upload');
		}
		upload.recordOutcome('');
	} catch (err) {
		if (upload.phase !== 'settled') {
			upload.phase = 'settled';
			_clearUploadTimers(upload);
			_releaseReauthHeldBytes(upload);
			answeredByServer = true;
			// Queued bytes go back now; a chain still running keeps only its
			// start slot, released when it ends.
			upload.pendingChunks = null;
			_releasePendingUploadBytes(upload);
			const code = err instanceof LiveError ? err.code : 'INTERNAL_ERROR';
			upload.recordOutcome(code);
			if (upload._diag) {
				// Guards, middleware and admission limits refuse; the handler fails,
				// also when a middleware turned its failure into an envelope.
				_uploadStreamEnded(upload, handlerStarted && (chainFailed || !refusedByMiddleware) ? 'handler-failed'
					: _uploadOutcomeFor(code) === 'cap-exceeded' ? 'cap-exceeded' : 'rejected', code);
			}
			if (err instanceof LiveError) {
				/** @type {any} */
				const result = { ok: false, code: err.code, error: err.message };
				if ('params' in err || 'details' in err || 'retryAfter' in err) Object.assign(result, copyErrorMetadata(err));
				const issues = copyErrorIssues(err);
				if (issues !== undefined) result.issues = issues;
				_respondUpload(ws, platform, streamId, result, { path, onError: options?.onError, ctx });
			} else {
				_report(options, 'onError', path, err, ctx);
				emitOperationalEvent({
					source: 'svelte-realtime',
					component: 'server.upload',
					event: 'upload.execution.failed',
					severity: 'error',
					dataClass: 'application',
					message: 'An upload handler failed; the client received an internal error.',
					attributes: { path, error: diagnosticErrorMessage(err), help: 'https://svti.me/uploads' }
				});
				printDevStack(err);
				_respondUpload(ws, platform, streamId, { ok: false, code: 'INTERNAL_ERROR', error: 'Internal server error' });
			}
		} else {
			upload.recordOutcome(err instanceof LiveError ? err.code : 'INTERNAL_ERROR');
		}
		// Make sure any pending for-await wakes up if we exited via throw.
		if (upload.ctrl && !upload.ctrl.signal.aborted) {
			try { upload.ctrl.abort(err instanceof Error ? err : new Error(String(err))); } catch {}
		}
	} finally {
		// A chain the middleware did not wait for still owns the stream and its
		// slot until it ends; the settle above aborted it if it was refused.
		if (chainRun) await /** @type {Promise<void>} */ (chainRun).catch(() => {});
		// Cancellation releases payload bytes immediately, but a still-running
		// guard keeps its admission slot until it settles, preventing cancel/retry
		// loops from starting unbounded asynchronous authorization work.
		if (upload._reauthInflight) await upload._reauthInflight.catch(() => {});
		_releasePendingUploadStart(ws, upload);
		_exitInFlight();
		_cleanupUpload(ws, perWs, streamId, upload);
		_releaseUploadSlot(upload);
	}
}

/**
 * Drain in-flight uploads owned by `ws`. Called from `close()`.
 * Each upload's signal is aborted so the handler's `for await` wakes up
 * and any cleanup the user wired runs. No response is sent (the WS is closed).
 *
 * @param {any} ws
 */
export function _drainUploadsOnClose(ws) {
	const perWs = _wsUploads.get(ws);
	if (!perWs) return;
	for (const [streamId, upload] of perWs) {
		_clearUploadTimers(upload);
		_releaseReauthHeldBytes(upload);
		if (upload.phase !== 'settled' && upload._diag) _uploadStreamEnded(upload, 'disconnected', 'DISCONNECTED');
		upload.phase = 'settled';
		upload.recordOutcome('DISCONNECTED');
		if (upload.ctrl) {
			try { upload.ctrl.abort(new LiveError('DISCONNECTED', 'connection closed')); } catch {}
		}
		upload.pendingChunks = null;
		_cleanupUpload(ws, perWs, streamId, upload);
	}
	_wsUploads.delete(ws);
}

/**
 * Drain in-flight uploads owned by `ws` and immediately release their admission
 * slots so test-environment cleanup does not leak process/user/tenant quotas
 * into later tests. Production `close()` keeps `_drainUploadsOnClose()` semantics
 * where slots release when the aborted handler unwinds.
 *
 * @internal
 * @param {any} ws
 */
export function _drainUploadsForTest(ws) {
	const perWs = _wsUploads.get(ws);
	const uploads = perWs ? [...perWs.values()] : [];
	_drainUploadsOnClose(ws);
	for (const upload of uploads) {
		_releasePendingUploadStart(ws, upload);
		_releasePendingUploadBytes(upload);
		_releaseUploadSlot(upload);
	}
	_sessionSlots.delete(ws);
}
