// @ts-check
// In-memory dead-letter store for undeliverable outbound webhooks. When a
// webhook delivery exhausts its retries (or is blocked by the SSRF gate, loops,
// etc.), `_fireWebhookOut` retains the event here so an operator can inspect it
// and replay it once the endpoint recovers - instead of the event being reported
// then dropped. Opt-in (a DLQ retains attacker-influenced event data): wire it
// with `realtime({ webhooks: { deadLetter: true } })` or
// `configureWebhooks({ deadLetter })`. A cluster deployment passes a durable
// store instance (Redis / Postgres) with the same interface.

import { createHash } from 'node:crypto';
import { now, monotonicNow, randomUuid } from '../shared/runtime.js';
import { emitOperationalEvent } from '../shared/diagnostic.js';
import { _TENANT_TOPIC_NS, _SHARED_TOPIC_NS, _topicInTenant, _isSharedTopic, _validTenantId } from './tenant.js';
import { _sharedParticipantKey } from './identity.js';

// A forget tombstone lives long enough to catch a webhook delivery that was
// already in flight when `live.forget` ran and only fails (and would be
// captured) AFTER the purge swept the store. Sized well above a normal retry
// budget; a single delivery whose total duration (initial attempt + all
// backoff) exceeds this is a narrow documented residual.
const _DEAD_LETTER_TOMBSTONE_MS = 10 * 60 * 1000;

// Tombstone map keys for the untenanted and explicitly shared scopes. Neither
// can collide with a valid tenant id ([a-zA-Z0-9_-], non-empty).
const _NULL_SCOPE = '';
const _SHARED_SCOPE = '@s';

/**
 * The scope a wire topic belongs to: the tenant id of an `@t/<id>/...` topic,
 * `_SHARED_SCOPE` for an `@s/...` topic, `_NULL_SCOPE` for an untenanted topic,
 * or `undefined` for a malformed `@t/` topic that no scope contains (the same
 * partition `_topicInTenant` / `_isSharedTopic` draw, so a tombstone lookup and
 * a purge scan always agree).
 * @param {string} topic
 * @returns {string | undefined}
 */
function _topicScope(topic) {
	if (typeof topic !== 'string') return _NULL_SCOPE;
	if (topic.startsWith(_SHARED_TOPIC_NS)) return _SHARED_SCOPE;
	if (!topic.startsWith(_TENANT_TOPIC_NS)) return _NULL_SCOPE;
	const slash = topic.indexOf('/', _TENANT_TOPIC_NS.length);
	return slash > _TENANT_TOPIC_NS.length ? topic.slice(_TENANT_TOPIC_NS.length, slash) : undefined;
}

/**
 * The user a `forgetUserId` result names. `live.forget` takes the id as text,
 * so a number or bigint counts as its text, like the id of a connected user.
 * @param {unknown} value
 * @returns {string | null | undefined} null for no user, undefined for a value that names nobody
 */
function _forgetSubject(value) {
	if (value == null || value === '') return null;
	if (typeof value === 'string') return value;
	return typeof value === 'bigint' || Number.isFinite(value) ? String(value) : undefined;
}

const _MAX_KEY_LENGTH = 256;
const _PAGE_DEFAULT_LIMIT = 100;
export const _PAGE_MAX_LIMIT = 1000;
const _PAGE_DEFAULT_BYTES = 1048576;
export const _PAGE_MAX_BYTES = 67108864;

/** @typedef {{ id: string, failedAt: number, topic: string }} DeadLetterPosition */
/** @typedef {DeadLetterPosition & { record: DeadLetterRecord }} DeadLetterEntry */
/** @typedef {{ values: DeadLetterPosition[], start: number }} DeadLetterIndex */
const _EMPTY_POSITION = { id: '', failedAt: 0, topic: '' };

/** @param {DeadLetterPosition} a @param {DeadLetterPosition} b */
function _comparePosition(a, b) {
	if (a.failedAt !== b.failedAt) return a.failedAt < b.failedAt ? -1 : 1;
	if (a.id.length !== b.id.length) return a.id.length - b.id.length;
	return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
}

/** @param {DeadLetterIndex} index @param {DeadLetterPosition} position */
function _positionAt(index, position) {
	let low = index.start;
	let high = index.values.length;
	while (low < high) {
		const mid = low + ((high - low) >>> 1);
		if (_comparePosition(index.values[mid], position) < 0) low = mid + 1;
		else high = mid;
	}
	return low;
}

/** @param {DeadLetterIndex} index @param {DeadLetterPosition} position */
function _insertPosition(index, position) {
	const values = index.values;
	if (values.length === index.start || _comparePosition(values[values.length - 1], position) < 0) values.push(position);
	else values.splice(_positionAt(index, position), 0, position);
}

/** @param {DeadLetterIndex} index @param {DeadLetterPosition} position */
function _removePosition(index, position) {
	const values = index.values;
	if (values[index.start] === position) {
		// Release erased payload references immediately without moving every
		// retained position on each capacity eviction.
		values[index.start++] = _EMPTY_POSITION;
		if (index.start === values.length) {
			values.length = 0;
			index.start = 0;
		} else if (index.start >= 1024 && index.start * 2 >= values.length) {
			index.values = values.slice(index.start);
			index.start = 0;
		}
	} else if (values[values.length - 1] === position) values.pop();
	else values.splice(_positionAt(index, position), 1);
}

/**
 * What a page charges for a retained payload: the UTF-8 length of its JSON
 * text. The store keeps payloads as live values that their owner can still
 * change, so a page measures each one when it reads it and a capture pays
 * nothing. A payload whose serialization throws (a cycle, a BigInt, a
 * throwing toJSON) has no finite size and never shares a page; one with no
 * JSON text (undefined, a function, a symbol) is charged nothing.
 * @param {unknown} data
 */
function _payloadBytes(data) {
	let text;
	try { text = JSON.stringify(data); } catch { return Infinity; }
	return text === undefined ? 0 : Buffer.byteLength(text);
}

/**
 * Remove a set of positions from an index in one pass.
 * @param {DeadLetterIndex} index @param {Set<DeadLetterPosition>} gone
 */
function _removePositions(index, gone) {
	const kept = [];
	for (let i = index.start; i < index.values.length; i++) {
		if (!gone.has(index.values[i])) kept.push(index.values[i]);
	}
	index.values = kept;
	index.start = 0;
}

/**
 * The error for an argument `page` refuses. The code sets it apart from a
 * TypeError a storage driver raises on its own (a failed fetch, a missing
 * method), which is a failure of the store and not of the request.
 * @param {string} message
 */
function _refused(message) {
	return Object.assign(new TypeError(message), { code: 'INVALID_REQUEST' });
}

/** @param {string | undefined} topic */
function _pageScope(topic) {
	return topic === undefined ? null : createHash('sha256').update(JSON.stringify(topic)).digest('hex');
}

/**
 * The store-wide identity of a capture key: keys are scoped to their webhook
 * and to the tenant scope of the record's topic, so a callback key that repeats
 * across tenants never merges their records.
 * @param {string} webhookId @param {string} topic @param {string} key
 */
function _scopedKey(webhookId, topic, key) {
	return JSON.stringify([webhookId, _topicScope(topic) ?? null, key]);
}

/** @param {unknown} key */
function _validKey(key) {
	if (typeof key !== 'string' || key.length === 0 || key.length > _MAX_KEY_LENGTH) {
		throw new TypeError('dead-letter: key must be a non-empty string of at most ' + _MAX_KEY_LENGTH + ' characters');
	}
	return key;
}

/**
 * @typedef {object} DeadLetterRecord
 * @property {string} id - Monotonic per-store record id.
 * @property {string} webhookId - The outbound-webhook registration path (for replay lookup).
 * @property {string} topic - The source topic whose publish triggered the webhook.
 * @property {string} event - The event name.
 * @property {unknown} data - The original event payload (needed to replay).
 * @property {number} attempts - Delivery attempts made (0 = a config / gate failure, never sent).
 * @property {string} error - The redacted terminal error message.
 * @property {number} failedAt - Wall-clock ms (runtime seam) when the delivery gave up.
 * @property {{ traceparent: string, tracestate?: string } | null} traceContext
 *   W3C context captured for a later replay.
 * @property {string | null} userId - The authoring userId extracted at capture time
 *   by the store's `forgetUserId` option (null when unset or not extractable).
 *   Right-to-erasure attribution: the event payload is app-defined, so the store
 *   cannot tell whose event a record holds without the extractor.
 * @property {string | null} key - The capture key the record was added under
 *   (null for an unkeyed add). Held only while the record is retained.
 */

/**
 * Depth and oldest record of each built-in store, for the background metrics.
 * @type {WeakMap<object, () => { depth: number, oldestAt: number }>}
 */
const _builtinStats = new WeakMap();

/**
 * The depth and the oldest record's `failedAt` of a store made by
 * `createDeadLetterStore`, or null for any other store.
 * @param {unknown} store
 * @returns {{ depth: number, oldestAt: number } | null}
 */
export function _deadLetterStats(store) {
	const stats = store && typeof store === 'object' ? _builtinStats.get(store) : undefined;
	return stats ? stats() : null;
}

/**
 * Create an in-memory dead-letter store: a bounded, insertion-ordered ring with
 * an optional TTL. The default store. A cluster deployment substitutes a durable
 * store exposing the same methods.
 *
 * @param {{ max?: number, ttlMs?: number }} [options] - `max` caps retained
 *   records (oldest evicted first; default 1000); `ttlMs` drops records older
 *   than the TTL on access (default 0 = no TTL).
 */
/**
 * Stores built by `createDeadLetterStore`. They live in one process, so an
 * erasure treats their purge as that process's own in-memory step.
 * @type {WeakSet<object>}
 */
const _memoryStores = new WeakSet();

/**
 * Whether a dead-letter store is the built-in in-memory store.
 * @param {unknown} store
 */
export function _isMemoryDeadLetterStore(store) {
	return store !== null && typeof store === 'object' && _memoryStores.has(store);
}

export function createDeadLetterStore(options = {}) {
	const max = options.max ?? 1000;
	if (!Number.isInteger(max) || max <= 0) {
		throw new Error('dead-letter: max must be a positive integer, the number of events to keep');
	}
	const ttlMs = options.ttlMs === Infinity ? 0 : options.ttlMs ?? 0;
	if (!Number.isInteger(ttlMs) || ttlMs < 0) {
		throw new Error('dead-letter: ttlMs must be a whole number of milliseconds, such as 24 * 60 * 60 * 1000, or 0 to keep events without a time limit');
	}
	if (options.forgetUserId !== undefined && typeof options.forgetUserId !== 'function') {
		throw new Error('dead-letter: forgetUserId must be a function ({ topic, event, data }) => userId');
	}
	// Right-to-erasure: a retained event payload is app-defined, so the store
	// cannot tell whose event it holds. When set, this extracts the authoring
	// userId at capture time so `live.forget` can drop the forgotten user's
	// dead-lettered events (else a later replay re-emits them). Unset =>
	// records are not user-purgeable (same contract as the durable stores'
	// forgetUserId option).
	const forgetUserId = options.forgetUserId;
	const forgetTenantId = options.forgetTenantId;
	let _reportedSubject = false;
	if (forgetTenantId !== undefined && typeof forgetTenantId !== 'function') {
		throw new TypeError('dead-letter: forgetTenantId must be a function');
	}
	/** @type {Map<string, DeadLetterEntry>} insertion-ordered */
	const records = new Map();
	// Both indexes hold the entries themselves, ordered by (failedAt, id). A
	// page seeks directly to its boundary and never reads another topic's
	// records or earlier pages.
	/** @type {DeadLetterIndex} */
	const ordered = { values: [], start: 0 };
	/** @type {Map<string, DeadLetterIndex>} */
	const byTopic = new Map();
	const pageIdentity = randomUuid();
	/** @type {Map<string, string>} scoped capture key -> its record id */
	const keys = new Map();
	let seq = 0;
	// Forget tombstones: the most recent purge time per (tenant scope, authoring
	// userId). A record whose delivery was already in flight when `live.forget`
	// ran (started before the purge, fails after it) is captured by `add` AFTER
	// the purge scanned the store, so without this it would resurrect the
	// forgotten user's event. Mirrors the idempotency store's racing-commit
	// tombstone. Keyed by scope as well as user so erasing a user in one tenant
	// never suppresses a late capture for an equal userId in another tenant.
	// Nested maps rather than a joined string key: an extracted userId is app
	// data and may contain any delimiter. Swept by age so the maps stay bounded
	// to recent erasures.
	/** @type {Map<string, Map<string, number>>} tenant scope -> authoring userId -> last purge time (monotonic ms) */
	const purgedAt = new Map();

	// Drop expired records on access. O(n) over a bounded store; webhook failures
	// are rare, so this is never a hot path. No reliance on monotone time - a
	// backward clock jump simply keeps a record a little longer.
	function _expire() {
		if (!ttlMs) return;
		const cutoff = now() - ttlMs;
		/** @type {DeadLetterEntry[] | undefined} */
		let expired;
		for (const rec of records.values()) {
			if (rec.failedAt < cutoff) (expired ??= []).push(rec);
		}
		if (expired) _dropMany(expired);
	}

	// A single removal goes through here and several at once through
	// `_dropMany`; both release the capture key with the record, so a key
	// never outlives it.
	/** @param {string} id @param {DeadLetterEntry} entry */
	function _drop(id, entry) {
		records.delete(id);
		if (entry.record.key !== null) keys.delete(_scopedKey(entry.record.webhookId, entry.topic, entry.record.key));
		_removePosition(ordered, entry);
		const topicIndex = byTopic.get(entry.topic);
		if (topicIndex) {
			_removePosition(topicIndex, entry);
			if (topicIndex.values.length === topicIndex.start) byTopic.delete(entry.topic);
		}
	}

	// Removing several records moves the rest of each index once, not once per
	// record: an erasure or an expiry sweep can match a large share of the queue.
	/** @param {DeadLetterEntry[]} entries */
	function _dropMany(entries) {
		if (entries.length === 1) {
			_drop(entries[0].id, entries[0]);
			return;
		}
		const gone = new Set(entries);
		const topics = new Set();
		for (const entry of entries) {
			records.delete(entry.id);
			if (entry.record.key !== null) keys.delete(_scopedKey(entry.record.webhookId, entry.topic, entry.record.key));
			topics.add(entry.topic);
		}
		_removePositions(ordered, gone);
		for (const topic of topics) {
			const topicIndex = byTopic.get(topic);
			if (!topicIndex) continue;
			_removePositions(topicIndex, gone);
			if (topicIndex.values.length === 0) byTopic.delete(topic);
		}
	}

	// Drop tombstones older than the window: any delivery in flight across such an
	// old purge has long since failed-and-been-dropped or succeeded, so the
	// tombstone has done its job. Keeps the map bounded to recent erasures.
	function _sweepTombstones() {
		if (purgedAt.size === 0) return;
		const cutoff = monotonicNow() - _DEAD_LETTER_TOMBSTONE_MS;
		for (const [scope, users] of purgedAt) {
			for (const [u, t] of users) {
				if (t < cutoff) users.delete(u);
			}
			if (users.size === 0) purgedAt.delete(scope);
		}
	}

	const store = {
		/** `add` honors `key`, so a capture may repeat a write whose reply was lost. */
		keyedAdd: true,
		sharedParticipantKeys: !!forgetUserId && !!forgetTenantId,

		/**
		 * Retain an undeliverable event. Returns the record id (the receipt), or
		 * `null` when a forget tombstone drops the record (its delivery was in
		 * flight when `live.forget` ran) or its failedAt is already at or past
		 * the TTL boundary. Evicts the oldest record when over `max`.
		 * With a `key`, the add is idempotent per webhook while the keyed record is
		 * retained: a repeat returns the original id and changes nothing. The key
		 * is the delivery's identity, so the content of a repeat is not compared.
		 * @param {Omit<DeadLetterRecord, 'id' | 'userId' | 'key'> & { key?: string | null, startedAt?: number }} rec
		 *   `startedAt` is the delivery start time as a MONOTONIC stamp (threaded by
		 *   `_fireWebhookOut` via `monotonicNow`); used only for the forget-race
		 *   tombstone, never stored.
		 * @returns {string | null}
		 */
		add(rec) {
			const key = rec.key == null ? null : _validKey(rec.key);
			_expire();
			_sweepTombstones();
			// Extract the authoring userId FIRST so a forget tombstone can drop a
			// record whose delivery raced a purge. purgeUser scans only records
			// already present, so a late-arriving in-flight capture would otherwise
			// resurrect the forgotten user's event past a confirmed erasure.
			let userId = null;
			if (_isSharedTopic(rec.topic)) {
				// The leader may be receiving another worker's event. Only the
				// application can identify its subject from the published data.
				if (!forgetUserId || !forgetTenantId) throw new Error('Shared dead letters require forgetUserId and forgetTenantId');
				const input = { topic: rec.topic, event: rec.event, data: rec.data };
				const result = forgetUserId(input);
				if (result !== null) {
					const id = _forgetSubject(result);
					if (id == null) throw new TypeError('Shared forgetUserId must return a user id or explicit null');
					const tenant = forgetTenantId(input);
					userId = _sharedParticipantKey(tenant === null ? null : _validTenantId(tenant), id);
				}
			} else if (forgetUserId) {
				try {
					const subject = _forgetSubject(forgetUserId({ topic: rec.topic, event: rec.event, data: rec.data }));
					if (subject !== undefined) userId = subject;
					else if (!_reportedSubject) {
						_reportedSubject = true;
						emitOperationalEvent({
							source: 'svelte-realtime', component: 'server.webhook', event: 'erasure.forget-user-id.invalid',
							severity: 'warn', dataClass: 'operational',
							message: 'forgetUserId returned a value that is not a string, finite number, bigint, null or undefined. live.forget cannot find the dead letter it was called for.',
							attributes: { store: 'dead-letter' }
						});
					}
				} catch { /* extractor best-effort */ }
			}
			if (userId !== null) {
				const scope = _topicScope(rec.topic);
				const tomb = scope === undefined ? undefined : purgedAt.get(scope)?.get(userId);
				// The delivery began at rec.startedAt (a MONOTONIC stamp threaded by
				// `_fireWebhookOut`). A purge at-or-after the delivery start means
				// live.forget ran while this delivery was in flight, so dropping the
				// record completes the erasure (the same at-or-before-acquire test the
				// idempotency store applies to a racing commit). Both sides are monotonic
				// so the comparison is step-immune. A caller that does not thread
				// startedAt falls back to the current monotonic time (never the wall
				// `failedAt`, which would mix clock domains): an unattributed start is
				// treated as "now" so a tombstone cannot discard it based on a guess.
				const startedAt = typeof rec.startedAt === 'number' ? rec.startedAt : monotonicNow();
				if (tomb !== undefined && tomb >= startedAt) return null;
			}
			if (key !== null) {
				const held = keys.get(_scopedKey(rec.webhookId, rec.topic, key));
				if (held !== undefined) return held;
			}
			const failedAt = Number.isFinite(rec.failedAt) ? rec.failedAt : now();
			if (ttlMs && failedAt <= now() - ttlMs) return null;
			const id = String(++seq);
			/** @type {DeadLetterRecord} */
			const record = {
				id,
				webhookId: rec.webhookId,
				topic: rec.topic,
				event: rec.event,
				data: rec.data,
				attempts: rec.attempts | 0,
				error: rec.error,
				failedAt,
				traceContext: rec.traceContext ?? null,
				userId,
				key
			};
			const position = { id, failedAt: record.failedAt, topic: record.topic, record };
			records.set(id, position);
			_insertPosition(ordered, position);
			let topicIndex = byTopic.get(record.topic);
			if (!topicIndex) byTopic.set(record.topic, topicIndex = { values: [], start: 0 });
			_insertPosition(topicIndex, position);
			if (key !== null) keys.set(_scopedKey(record.webhookId, record.topic, key), id);
			while (records.size > max) {
				const oldest = records.entries().next().value;
				if (oldest === undefined) break;
				_drop(oldest[0], oldest[1]);
			}
			return id;
		},

		/** @param {string} id @returns {DeadLetterRecord | null} */
		get(id) {
			_expire();
			return records.get(id)?.record || null;
		},

		/** @param {string} id @returns {boolean} */
		remove(id) {
			const rec = records.get(id);
			if (rec === undefined) return false;
			_drop(id, rec);
			return true;
		},

		/**
		 * Right-to-erasure purge: drop every record inside the tenant scope whose
		 * capture-time `userId` stamp matches. The scope is the record's topic,
		 * the same rule the durable stores apply: a tenantId matches only topics
		 * under that tenant's `@t/<id>/` namespace, and `null` matches only
		 * untenanted topics, so an equal userId in another tenant survives.
		 * Records captured without a `forgetUserId` extractor carry no stamp and
		 * are not user-attributable (documented limitation, same contract as the
		 * durable stores). O(n) over the bounded ring.
		 * @param {string | null} tenantId
		 * @param {string} userId
		 * @returns {number}
		 */
		purgeUser(tenantId, userId) {
			if (typeof userId !== 'string' || userId.length === 0) return 0;
			if (tenantId != null && typeof tenantId !== 'string') {
				throw new Error('dead-letter: purgeUser tenantId must be a string or null');
			}
			// Same falsy-is-untenanted reading as `_topicInTenant`, so the purge
			// scan and the tombstone always name one scope.
			if (!tenantId) tenantId = null;
			// Tombstone FIRST: a delivery already in flight when this purge runs is
			// captured (add) only after we return, so record the purge time so that
			// late add() drops it. Recorded even with zero matching records - the
			// in-flight delivery may fail moments later. The purge time and the
			// delivery start time are both MONOTONIC (runtime `monotonicNow`): a
			// backward wall-clock step (NTP correction) could otherwise make
			// purgeTime < startedAt and resurrect the erased user's payload, and the
			// ~1s-cached wall clock could stamp a purge and a genuinely-later new
			// delivery identically and over-drop the new one. Monotonic time is
			// step-immune and sub-ms, closing both.
			const nowMono = monotonicNow();
			const scope = tenantId === null ? _NULL_SCOPE : tenantId;
			let users = purgedAt.get(scope);
			if (users === undefined) purgedAt.set(scope, users = new Map());
			users.set(userId, nowMono);
			// Also tombstone and purge the user's shared-surface participant key
			// under `@s/`, so records from shared outbound webhooks keyed by the
			// shared participant key are erased without affecting another tenant's
			// equal userId.
			const sharedKey = _sharedParticipantKey(tenantId, userId);
			let sharedUsers = purgedAt.get(_SHARED_SCOPE);
			if (sharedUsers === undefined) purgedAt.set(_SHARED_SCOPE, sharedUsers = new Map());
			sharedUsers.set(sharedKey, nowMono);
			_sweepTombstones();
			const matched = [];
			for (const rec of records.values()) {
				if ((rec.record.userId === userId && _topicInTenant(tenantId, rec.topic))
					|| (rec.record.userId === sharedKey && _isSharedTopic(rec.topic))) {
					matched.push(rec);
				}
			}
			if (matched.length > 0) _dropMany(matched);
			return matched.length;
		},

		/**
		 * Count retained records, optionally for one topic.
		 * @param {{ topic?: string }} [filter]
		 * @returns {number}
		 */
		count(filter) {
			_expire();
			if (!filter || filter.topic === undefined) return records.size;
			let n = 0;
			for (const rec of records.values()) if (rec.topic === filter.topic) n++;
			return n;
		},

		/**
		 * List retained records newest-first, optionally for one topic, capped by
		 * `limit` (default 100).
		 * @param {{ topic?: string, limit?: number }} [filter]
		 * @returns {DeadLetterRecord[]}
		 */
		list(filter = {}) {
			_expire();
			const limit = Number.isInteger(filter.limit) && filter.limit > 0 ? filter.limit : 100;
			const all = [...records.values()];
			const out = [];
			for (let i = all.length - 1; i >= 0 && out.length < limit; i--) {
				if (filter.topic === undefined || all[i].topic === filter.topic) out.push(all[i].record);
			}
			return out;
		},

		/**
		 * Examine at most `limit` candidates in descending (failedAt, id) order
		 * and return at most `maxBytes` of payload. Expired candidates count
		 * against `limit`, so an empty page can still have a continuation.
		 * @param {{ topic?: string, limit?: number, maxBytes?: number, after?: string | null }} [filter]
		 * @returns {{ records: DeadLetterRecord[], next: string | null }}
		 */
		page(filter = {}) {
			const limit = filter.limit === undefined ? _PAGE_DEFAULT_LIMIT : filter.limit;
			if (!Number.isInteger(limit) || limit < 1 || limit > _PAGE_MAX_LIMIT) {
				throw _refused('dead-letter: page limit must be an integer from 1 to ' + _PAGE_MAX_LIMIT);
			}
			const maxBytes = filter.maxBytes === undefined ? _PAGE_DEFAULT_BYTES : filter.maxBytes;
			if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > _PAGE_MAX_BYTES) {
				throw _refused('dead-letter: page maxBytes must be an integer from 1 to ' + _PAGE_MAX_BYTES);
			}
			if (filter.topic !== undefined && typeof filter.topic !== 'string') {
				throw _refused('dead-letter: page topic must be a string');
			}
			const scope = _pageScope(filter.topic);
			/** @type {DeadLetterPosition | null} */
			let boundary = null;
			if (filter.after != null) {
				const token = filter.after;
				let cursor;
				if (typeof token === 'string' && token.length > 0 && token.length <= 4096 && /^[A-Za-z0-9_-]+$/.test(token)) {
					try { cursor = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')); } catch { /* invalid cursor */ }
				}
				if (!Array.isArray(cursor) || cursor.length !== 5 || cursor[0] !== 1 || cursor[1] !== pageIdentity || cursor[2] !== scope ||
					!Array.isArray(cursor[3]) || cursor[3].length !== 2 || !Number.isFinite(cursor[3][0]) ||
					typeof cursor[3][1] !== 'string' || !/^[1-9][0-9]*$/.test(cursor[3][1]) || cursor[4] !== 'desc') {
					throw _refused('dead-letter: invalid page cursor for this store and topic');
				}
				boundary = { failedAt: cursor[3][0], id: cursor[3][1], topic: filter.topic ?? '' };
			}
			const index = filter.topic === undefined ? ordered : byTopic.get(filter.topic) ?? { values: [], start: 0 };
			const end = boundary ? _positionAt(index, boundary) : index.values.length;
			const start = Math.max(index.start, end - limit);
			const cutoff = ttlMs ? now() - ttlMs : -Infinity;
			const out = [];
			let used = 0;
			// Index of the oldest candidate this call examined.
			let stop = start;
			for (let i = end - 1; i >= start; i--) {
				const position = index.values[i];
				if (position.failedAt < cutoff) continue;
				const entry = records.get(position.id);
				if (!entry) continue;
				// The payload is read once per record and call: the record is
				// copied first and measured from the copy.
				const copy = { ...entry.record, id: position.id, failedAt: position.failedAt, topic: position.topic };
				const bytes = _payloadBytes(copy.data);
				// The first record of a page is exempt from the byte budget: a
				// record larger than the budget is returned alone, so a traversal
				// always moves past it. The candidate that would overrun the
				// budget has been measured but is not returned, and the cursor
				// stops before it, so it opens the next page.
				if (out.length > 0 && used + bytes > maxBytes) {
					stop = i + 1;
					break;
				}
				used += bytes;
				out.push(copy);
			}
			// Retain the key, not an offset or a reference to the boundary record:
			// removals and newer insertions between calls do not shift the cursor.
			const last = stop < end ? index.values[stop] : null;
			const next = stop > index.start && last
				? Buffer.from(JSON.stringify([1, pageIdentity, scope, [last.failedAt, last.id], 'desc'])).toString('base64url')
				: null;
			return { records: out, next };
		},

		/**
		 * Counts-only summary: total, per-topic counts, and the oldest / newest
		 * `failedAt`. No event data - cheap and PII-light for a dashboard tile.
		 * @returns {{ total: number, byTopic: Record<string, number>, oldest: number | null, newest: number | null }}
		 */
		summary() {
			_expire();
			const counts = new Map();
			let oldest = null;
			let newest = null;
			for (const rec of records.values()) {
				counts.set(rec.topic, (counts.get(rec.topic) || 0) + 1);
				if (oldest === null || rec.failedAt < oldest) oldest = rec.failedAt;
				if (newest === null || rec.failedAt > newest) newest = rec.failedAt;
			}
			/** @type {Record<string, number>} */
			const byTopic = {};
			for (const [topic, count] of counts) {
				Object.defineProperty(byTopic, topic, { value: count, enumerable: true, configurable: true, writable: true });
			}
			return { total: records.size, byTopic, oldest, newest };
		},

		clear() {
			records.clear();
			ordered.values.length = 0;
			ordered.start = 0;
			byTopic.clear();
			keys.clear();
			purgedAt.clear();
		}
	};
	_memoryStores.add(store);
	// Records are kept in insertion order, so the first one failed first.
	_builtinStats.set(store, () => {
		_expire();
		const first = records.values().next().value;
		return { depth: records.size, oldestAt: first ? first.failedAt : 0 };
	});
	return store;
}
