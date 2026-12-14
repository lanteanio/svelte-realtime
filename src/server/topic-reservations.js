// @ts-check
import { createHash } from 'node:crypto';
import { createPiiRedactor } from './pii-redact.js';
import { _getAuthenticatedId } from './identity.js';
import { _isTenancyEnabled, _stripAnyTenantTopic, _stripSharedTopic } from './tenant.js';
import { _declaredStreamTopic, _topicWsCounts, _declaredRedact, _topicRedact } from './state.js';

/** @typedef {{ prefix: string, replay?: boolean, piiRedact?: Function, onError?: Function }} TopicFamily */
/** @typedef {{ maxTopics: number, maxTopicsPerTenant: number, maxTopicsPerPrincipal: number, families?: readonly TopicFamily[] }} TopicLimits */
/** @typedef {{ tenantId: string | null, user: unknown }} TopicCaller */

/** @type {TopicLimits} */
let limits = { maxTopics: 10_000, maxTopicsPerTenant: 1_000, maxTopicsPerPrincipal: 100 };

// A family is an explicit reservation of a logical namespace, independent
// of the stream modules the current worker happens to have evaluated.
/** @type {Map<string, TopicFamily>} */
const families = new Map();

let pendingAdmissions = 0;
export function beginTopicAdmission() { pendingAdmissions++; }
export function endTopicAdmission() { pendingAdmissions--; }

/** Whether any declared namespace writes the replay buffer. */
export function hasReplayFamilies() {
	for (const family of families.values()) if (family.replay) return true;
	return false;
}

/** @param {string} logical @param {Map<string, TopicFamily>} [policies] */
export function topicFamily(logical, policies = families) {
	if (!policies.size || typeof logical !== 'string') return;
	// Scope belongs to the wire topic and its replay buffer. Family policies
	// use the logical namespace for both shared and tenant declarations.
	logical = _stripSharedTopic(logical);
	const end = logical.indexOf(':');
	if (end > 0) return policies.get(logical.slice(0, end + 1));
}

/** @param {readonly TopicFamily[]} list */
function validateFamilies(list) {
	if (!Array.isArray(list)) throw new TypeError('topicMetadata.families must be an array');
	/** @type {Map<string, TopicFamily>} */
	const next = new Map();
	for (const item of list) {
		const { prefix, replay = false, piiRedact, onError } = item ?? {};
		if (typeof prefix !== 'string' || prefix.startsWith('__') || !/^[a-zA-Z0-9_-]{1,128}:$/.test(prefix) || next.has(prefix) ||
			typeof replay !== 'boolean' || (!replay && !piiRedact) ||
			(piiRedact !== undefined && (typeof piiRedact !== 'function' || piiRedact.constructor?.name === 'AsyncFunction')) ||
			(onError !== undefined && (!piiRedact || typeof onError !== 'function')) ||
			Object.keys(item).some(k => !['prefix', 'replay', 'piiRedact', 'onError'].includes(k))) {
			throw new TypeError('Each topicMetadata family needs a unique namespace ending in : and replay or a synchronous piiRedact function');
		}
		const checked = piiRedact && createPiiRedactor(piiRedact);
		const prior = families.get(prefix);
		if (families.size && (!prior || prior.replay !== replay || prior.piiRedact !== checked || prior.onError !== onError)) {
			throw new TypeError('Restart the worker to change a topicMetadata family policy');
		}
		next.set(prefix, Object.freeze({ prefix, replay, piiRedact: checked, onError }));
	}
	if (families.size && next.size !== families.size) throw new TypeError('Restart the worker to remove topicMetadata families');
	for (const topic of _declaredStreamTopic) {
		if (topicFamily(topic, next)) throw new TypeError('A topicMetadata family overlaps a static stream or channel');
	}
	for (const registry of [_declaredRedact, _topicRedact]) {
		for (const [name, entry] of registry) {
			const logical = _stripAnyTenantTopic(name);
			const family = topicFamily(logical, next);
			if (family && (entry.redact !== family.piiRedact || entry.onError !== (family.onError ?? null))) {
				throw new TypeError('A topicMetadata family conflicts with an existing redactor');
			}
		}
	}
	return next;
}

/** @param {Partial<TopicLimits>} options @param {(next: Map<string, TopicFamily>) => void} preflight */
export function _configureTopicMetadata(options, preflight) {
	if (options === null || typeof options !== 'object' || Array.isArray(options)) {
		throw new TypeError('[svelte-realtime] realtime({ topicMetadata }) requires an options object');
	}
	for (const key of Object.keys(options)) {
		if (key !== 'maxTopics' && key !== 'maxTopicsPerTenant' && key !== 'maxTopicsPerPrincipal' && key !== 'families') {
			throw new TypeError('[svelte-realtime] Unknown topicMetadata option: ' + key);
		}
	}
	const { maxTopics = 10_000 } = options;
	const { maxTopicsPerTenant = Number.isSafeInteger(maxTopics) ? Math.max(2, Math.floor(maxTopics / 10)) : 0 } = options;
	const { maxTopicsPerPrincipal = Number.isSafeInteger(maxTopicsPerTenant) ? Math.max(1, Math.floor(maxTopicsPerTenant / 10)) : 0 } = options;
	if (!Number.isSafeInteger(maxTopics) || !Number.isSafeInteger(maxTopicsPerTenant) || !Number.isSafeInteger(maxTopicsPerPrincipal) ||
		maxTopicsPerPrincipal < 1 || maxTopicsPerPrincipal >= maxTopicsPerTenant || maxTopicsPerTenant >= maxTopics) {
		throw new TypeError('[svelte-realtime] topicMetadata limits must be integers with 1 <= maxTopicsPerPrincipal < maxTopicsPerTenant < maxTopics');
	}
	const next = options.families === undefined ? null : validateFamilies(options.families);
	if (!families.size && next?.size) {
		if (pendingAdmissions) throw new TypeError('Configure topicMetadata families before subscribing or after pending admissions settle');
		for (const name of _topicWsCounts.keys()) {
			if (topicFamily(_stripAnyTenantTopic(name), next)) throw new TypeError('Configure topicMetadata families before subscribing or after subscribers leave');
		}
		preflight(next);
		for (const [prefix, family] of next) families.set(prefix, family);
	}
	limits = { maxTopics, maxTopicsPerTenant, maxTopicsPerPrincipal };
	return next;
}

/**
 * Reserve exact metadata before an asynchronous subscribe. Successful
 * admissions retain the name for replay and redaction after disconnect.
 * The first pending attempt owns the slot. Concurrent attempts on that name
 * share it. A name that never admitted releases all its capacity when its last
 * attempt settles.
 */
export function createTopicReservations() {
	/** @typedef {{ pending: number, retained: boolean, tenantId: string | null, principal: string | null }} Reservation */
	/** @type {Map<string, Reservation>} */
	const entries = new Map();
	/** @type {Map<string | null, { count: number, principals: Map<string | null, number> }>} */
	const tenants = new Map();
	/** @param {string} name @param {Reservation} entry */
	function release(name, { tenantId, principal }) {
		entries.delete(name);
		const tenant = tenants.get(tenantId);
		if (!tenant) return;
		const count = (tenant.principals.get(principal) ?? 0) - 1;
		if (count === 0) tenant.principals.delete(principal);
		else tenant.principals.set(principal, count);
		if (--tenant.count === 0) tenants.delete(tenantId);
	}
	return {
		/** @param {string} topic @param {TopicCaller | undefined} [caller] */
		reserve(topic, caller) {
			let entry = entries.get(topic);
			if (!entry) {
				if (entries.size >= limits.maxTopics) return false;
				const tenantId = caller?.tenantId ?? null;
				let tenant = tenants.get(tenantId);
				if (tenant && (tenantId !== null || _isTenancyEnabled()) && tenant.count >= limits.maxTopicsPerTenant) return false;
				const identity = _getAuthenticatedId(caller);
				// Store a bounded fingerprint and put anonymous connections in the
				// same bucket across reconnects. Session and topic arguments cannot
				// create a new accounting identity for the same authenticated user.
				const principal = identity === null ? null : createHash('sha256').update(identity, 'utf16le').digest('hex');
				const held = tenant?.principals.get(principal) ?? 0;
				if (held >= limits.maxTopicsPerPrincipal) return false;
				if (!tenant) {
					tenant = { count: 0, principals: new Map() };
					tenants.set(tenantId, tenant);
				}
				tenant.count++;
				tenant.principals.set(principal, held + 1);
				entry = { pending: 0, retained: false, principal, tenantId };
				entries.set(topic, entry);
			}
			entry.pending++;
			return (/** @type {boolean} */ admitted) => {
				if (admitted) entry.retained = true;
				if (--entry.pending === 0 && !entry.retained && entries.get(topic) === entry) {
					release(topic, entry);
				}
			};
		},
		/** @param {string} topic */
		retained: (topic) => entries.get(topic)?.retained === true,
		// Transfer local accounting only after the replacement route exists.
		// Never clear the buffer or change a cursor on any worker.
		/** @param {(name: string, family: TopicFamily) => boolean} promote */
		promoteIdle(promote) {
			for (const [name, entry] of entries) {
				if (entry.pending || _topicWsCounts.has(name)) continue;
				const family = topicFamily(_stripAnyTenantTopic(name));
				if (family && promote(name, family)) {
					release(name, entry);
				}
			}
		},
		clear() {
			entries.clear();
			tenants.clear();
		}
	};
}
