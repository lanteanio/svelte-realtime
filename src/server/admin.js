// @ts-check
// The admin / observability HTTP handler: a framework-agnostic Web `Request` ->
// `Response` router for the admin plane. It owns the SECURITY gate (mandatory,
// fail-closed) and serves the `introspect()` snapshot plus the dead-letter-queue
// commands, exact-id transport diagnostics, and the dead-letter queue. Routing
// is mount-prefix agnostic (final path segment for single-segment commands, path
// tail for the multi-segment DLQ commands), so it serves the same commands
// whether mounted at the adapter's default `/__realtime`, a custom
// `websocket.adminPath`, or a `+server.js` route at any path.
//
// Configured via `realtime({ admin: { requires } })`. Without it there is no
// admin handler at all (fail-closed by absence); with it, every request runs the
// app's `requires(request)` auth check before any data is gathered, and anything
// other than a strict `true` (including a throwing check) is denied. Returns Web
// `Response` so it drops straight into a SvelteKit `+server.js` route, and the
// adapter can plumb uWS <-> Request/Response onto the reserved path.

import { introspect } from './introspect.js';
import { getDeadLetter, replayDeadLetter } from './webhooks.js';
import { _PAGE_MAX_LIMIT, _PAGE_MAX_BYTES } from './dead-letter.js';
import { state } from './state.js';
import { hasPlatformCapability } from './platform-contract.js';
import { monotonicNow } from '../shared/runtime.js';

// `no-store` so an admin snapshot can never linger in a shared/intermediary cache
// (defense-in-depth - the endpoint is already auth-gated and typically same-origin).
const _JSON_HEADERS = { 'content-type': 'application/json', 'cache-control': 'no-store' };

/** @type {WeakMap<import('../server.js').DeadLetterStore, Promise<void>>} */
const _pagePreparation = new WeakMap();

/** @param {import('../server.js').DeadLetterStore} store */
function _preparePages(store) {
	if (typeof store.ready !== 'function') return;
	let pending = _pagePreparation.get(store);
	if (!pending) {
		pending = Promise.resolve().then(() => store.ready()).catch(error => {
			_pagePreparation.delete(store);
			throw error;
		});
		_pagePreparation.set(store, pending);
	}
	return pending;
}

/** What the replay command takes in its body. The topic is in the address. */
const _REPLAY_BODY = ['dryRun', 'ids', 'limit'];

/** @param {any} body @param {number} status */
function _json(body, status) {
	return new Response(JSON.stringify(body), { status, headers: _JSON_HEADERS });
}

/** Decode a single URL path segment (the topic in a DLQ path), tolerating a malformed encoding. */
function _decodeSegment(seg) {
	try { return decodeURIComponent(seg); } catch { return seg; }
}

/**
 * A query value as the integer it spells, or NaN, so a value that cannot be
 * read is refused instead of a guessed default taking its place.
 * @param {string | null} value
 */
function _queryInteger(value) {
	return value !== null && /^[0-9]{1,15}$/.test(value) ? Number(value) : NaN;
}

/**
 * One dead-letter record as JSON text, whatever it holds. Event data is
 * application-defined: a record that cannot be serialized (a BigInt, a cycle,
 * a throwing toJSON) is listed with `data: null` and `unserializable: true`,
 * and when another field is the cause, with its id alone.
 * @param {any} record
 */
function _recordJson(record) {
	try {
		const text = JSON.stringify(record);
		if (typeof text === 'string') return text;
	} catch { /* listed without its data below */ }
	try {
		const text = JSON.stringify({ ...record, toJSON: undefined, data: null, unserializable: true });
		if (typeof text === 'string') return text;
	} catch { /* a field other than the data cannot be serialized either */ }
	const id = record !== null && typeof record === 'object' && typeof record.id === 'string' ? record.id : null;
	return JSON.stringify({ id, data: null, unserializable: true });
}

/**
 * A dead-letter listing answer with every record serialized on its own, so
 * one record that cannot be serialized does not take its page, and with it
 * every older record, away from the operator.
 * @param {Record<string, unknown>} body @param {unknown} records
 */
function _listing(body, records) {
	const parts = Array.isArray(records) ? records.map(_recordJson) : [];
	return new Response(JSON.stringify(body).slice(0, -1) + ',"records":[' + parts.join(',') + ']}', { status: 200, headers: _JSON_HEADERS });
}

/**
 * Build the admin request handler from `realtime({ admin })`. Throws if
 * `requires` is not a function - the route is fail-closed, so an auth check is
 * mandatory and a missing one is a configuration error, not a silent open door.
 * @param {{ requires: (request: Request) => boolean | Promise<boolean> }} adminConfig
 * @returns {(request: Request) => Promise<Response>}
 */
export function _createAdminHandler(adminConfig) {
	const requires = adminConfig && adminConfig.requires;
	if (typeof requires !== 'function') {
		throw new Error('[svelte-realtime] realtime({ admin }): admin.requires must be a function (request) => boolean | Promise<boolean>. The admin route is fail-closed, so an auth check is mandatory.');
	}
	return async function admin(request) {
		// Fail-closed auth gate: only a strict `true` admits. A non-true return
		// (false / undefined / a truthy non-true value) denies, and a throwing gate
		// denies too - an error in the auth check must never leak the snapshot.
		let allowed = false;
		try {
			allowed = (await requires(request)) === true;
		} catch {
			allowed = false;
		}
		if (!allowed) return _json({ error: 'forbidden' }, 403);

		let url;
		try {
			url = new URL(request.url);
		} catch {
			return _json({ error: 'bad request' }, 400);
		}
		// Route by the FINAL path segment, so the handler is mount-prefix agnostic:
		// it serves the same commands no matter what prefix it is mounted under -
		// the adapter's default `/__realtime`, a custom `websocket.adminPath`, or a
		// SvelteKit `+server.js` route at any path. Trailing slashes a proxy may
		// append are trimmed first. The auth gate already ran above, and the
		// handler is only reached on a path it was explicitly mounted on, so
		// matching the command segment within that namespace is safe. (Future
		// multi-segment commands, e.g. DLQ replay, match their own path tail.)
		const pathname = url.pathname.replace(/\/+$/, '');
		const method = request.method || 'GET';

		// Detailed cross-worker divergence evidence is never part of a log or
		// public/default snapshot. The opaque id emitted by the adapter resolves
		// here only AFTER the mandatory auth gate above has admitted the request.
		let m;
		if ((m = pathname.match(/\/diagnostics\/([^/]+)$/))) {
			if (method !== 'GET') return _json({ error: 'method not allowed' }, 405);
			const diagnosticId = _decodeSegment(m[1]);
			if (diagnosticId.length === 0 || diagnosticId.length > 128) {
				return _json({ error: 'diagnostic not found' }, 404);
			}
			const platform = /** @type {any} */ (state.cronPlatform);
			let diagnostic = null;
			try {
				if (platform && hasPlatformCapability(platform, 'diagnostic')) {
					diagnostic = await platform.diagnostic(diagnosticId);
				}
			} catch {
				diagnostic = null;
			}
			if (!diagnostic) return _json({ error: 'diagnostic not found' }, 404);
			return _json(diagnostic, 200);
		}

		// Dead-letter queue (undeliverable outbound webhooks). Multi-segment
		// commands matched by path tail so they stay mount-prefix agnostic.
		if ((m = pathname.match(/\/dlq\/([^/]+)\/replay$/))) {
			if (method !== 'POST') return _json({ error: 'method not allowed' }, 405);
			const topic = _decodeSegment(m[1]);
			// The list next to this command reads its options from the address.
			// Here one of them would go unseen, and everything would be sent.
			for (const name of url.searchParams.keys()) {
				if (['dryrun', 'ids', 'id', 'limit'].includes(name.toLowerCase().replace(/\[.*|[^a-z0-9]/g, ''))) {
					return _json({ error: 'bad request', message: name + ' belongs in the JSON body, not in the address' }, 400);
				}
			}
			let body = {};
			try {
				const text = await request.text();
				if (text) body = JSON.parse(text);
			} catch {
				return _json({ error: 'bad request' }, 400);
			}
			if (body === null || typeof body !== 'object' || Array.isArray(body)) {
				return _json({ error: 'bad request', message: 'the body must be a JSON object such as {"dryRun":true}' }, 400);
			}
			const unknown = Object.keys(body).find((name) => !_REPLAY_BODY.includes(name));
			if (unknown !== undefined) {
				return _json({ error: 'bad request', message: 'unknown option ' + JSON.stringify(unknown) + ', use ' + _REPLAY_BODY.join(', ') }, 400);
			}
			const b = /** @type {any} */ (body);
			let out;
			try {
				out = await replayDeadLetter({
					topic,
					ids: b.ids === null ? undefined : b.ids,
					dryRun: b.dryRun === null ? undefined : b.dryRun,
					limit: b.limit === null ? undefined : b.limit,
					initiator: 'admin'
				});
			} catch (err) {
				if (/** @type {any} */ (err)?.code === 'INVALID_REQUEST') return _json({ error: 'bad request', message: /** @type {any} */ (err).message }, 400);
				throw err;
			}
			return _json(out, 200);
		}
		if ((m = pathname.match(/\/dlq\/([^/]+)$/))) {
			if (method !== 'GET') return _json({ error: 'method not allowed' }, 405);
			const topic = _decodeSegment(m[1]);
			const store = getDeadLetter();
			if (!store) return _json({ enabled: false, topic, count: 0, records: [], next: null }, 200);
			// Store methods may be sync (in-memory) or async (Redis/Postgres); await tolerates both.
			// A store that pages answers one bounded page and its continuation.
			// The ceilings are checked here as well, so one answer stays bounded
			// whatever the store itself would accept.
			if (typeof store.page === 'function') {
				const query = url.searchParams;
				/** @type {{ topic: string, limit?: number, maxBytes?: number, after?: string }} */
				const filter = { topic };
				if (query.has('limit')) {
					filter.limit = _queryInteger(query.get('limit'));
					if (!(filter.limit >= 1 && filter.limit <= _PAGE_MAX_LIMIT)) {
						return _json({ error: 'bad request', message: 'limit must be an integer from 1 to ' + _PAGE_MAX_LIMIT }, 400);
					}
				}
				if (query.has('maxBytes')) {
					filter.maxBytes = _queryInteger(query.get('maxBytes'));
					if (!(filter.maxBytes >= 1 && filter.maxBytes <= _PAGE_MAX_BYTES)) {
						return _json({ error: 'bad request', message: 'maxBytes must be an integer from 1 to ' + _PAGE_MAX_BYTES }, 400);
					}
				}
				if (query.has('after')) filter.after = /** @type {string} */ (query.get('after'));
				const preparation = _preparePages(store);
				await preparation;
				let page, count;
				try {
					page = await store.page(filter);
					count = await store.count({ topic });
				} catch (err) {
					// A store marks an argument it refuses with this code. A TypeError
					// without it (a failed fetch in a driver) is the store's own failure.
					if (!page && /** @type {any} */ (err)?.code === 'INVALID_REQUEST') return _json({ error: 'bad request', message: /** @type {any} */ (err).message }, 400);
					// An older writer can make a prepared index incomplete. Recheck
					// on the next authorized read without clearing newer preparation.
					if (preparation && _pagePreparation.get(store) === preparation) _pagePreparation.delete(store);
					throw err;
				}
				return _listing({ enabled: true, topic, count, next: page.next }, page.records);
			}
			const lim = parseInt(url.searchParams.get('limit') || '', 10);
			const limit = Number.isInteger(lim) && lim > 0 ? Math.min(lim, _PAGE_MAX_LIMIT) : 100;
			return _listing({ enabled: true, topic, count: await store.count({ topic }) }, await store.list({ topic, limit }));
		}
		if (pathname.endsWith('/dlq')) {
			if (method !== 'GET') return _json({ error: 'method not allowed' }, 405);
			const store = getDeadLetter();
			if (!store) return _json({ enabled: false, total: 0, byTopic: {}, oldest: null, newest: null }, 200);
			return _json({ enabled: true, ...(await store.summary()) }, 200);
		}

		const sub = pathname.slice(pathname.lastIndexOf('/') + 1);

		if (sub === 'metrics') {
			// The pause-aware lifeline scrape: serves the PRE-SERIALIZED snapshot
			// the live.metrics lifeline interval renders in the background, so a
			// scrape costs O(1) at request time and keeps answering while the
			// process is melting - no serialization work joins the overloaded
			// loop. The snapshot age rides a header so the scraper can tell a
			// fresh read from a wedged renderer.
			if (method !== 'GET') return _json({ error: 'method not allowed' }, 405);
			const lifeline = state.metricsLifeline;
			if (!lifeline || lifeline.text === null) {
				return _json({ error: 'metrics lifeline not enabled', hint: 'live.metrics(registry, { lifeline: true })' }, 503);
			}
			return new Response(lifeline.text, {
				status: 200,
				headers: {
					'content-type': 'text/plain; version=0.0.4; charset=utf-8',
					'x-snapshot-age-ms': String(Math.max(0, Math.round(monotonicNow() - lifeline.at)))
				}
			});
		}

		if (sub === 'introspect') {
			const opts = {
				handlers: url.searchParams.get('handlers') === 'true',
				topics: url.searchParams.get('topics') === 'true'
			};
			return _json(introspect(opts), 200);
		}
		return _json({ error: 'not found' }, 404);
	};
}
