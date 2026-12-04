// @ts-check
import { createHash } from 'node:crypto';
import { _getAuthenticatedId } from './identity.js';
import { _isTenancyEnabled } from './tenant.js';

/** @typedef {{ maxTopics: number, maxTopicsPerTenant: number, maxTopicsPerPrincipal: number }} TopicLimits */
/** @typedef {{ tenantId: string | null, user: unknown }} TopicCaller */

/** @type {TopicLimits} */
let limits = { maxTopics: 10_000, maxTopicsPerTenant: 1_000, maxTopicsPerPrincipal: 100 };

/** @param {Partial<TopicLimits>} options */
export function _configureTopicMetadata(options) {
	if (options === null || typeof options !== 'object' || Array.isArray(options)) {
		throw new TypeError('[svelte-realtime] realtime({ topicMetadata }) requires an options object');
	}
	for (const key of Object.keys(options)) {
		if (key !== 'maxTopics' && key !== 'maxTopicsPerTenant' && key !== 'maxTopicsPerPrincipal') {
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
	limits = { maxTopics, maxTopicsPerTenant, maxTopicsPerPrincipal };
}

/**
 * Reserve exact metadata before an asynchronous subscribe. Successful
 * admissions retain the name for replay and redaction after disconnect.
 * The first pending attempt owns the slot. Concurrent attempts on that name
 * share it. A name that never admitted releases all its capacity when its last
 * attempt settles.
 */
export function createTopicReservations() {
	/** @type {Map<string, { pending: number, releaseCapacity: (() => void) | null }>} */
	const entries = new Map();
	/** @type {Map<string | null, { count: number, principals: Map<string | null, number> }>} */
	const tenants = new Map();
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
				const releaseCapacity = () => {
					const count = (tenant.principals.get(principal) ?? 0) - 1;
					if (count === 0) tenant.principals.delete(principal);
					else tenant.principals.set(principal, count);
					if (--tenant.count === 0) tenants.delete(tenantId);
				};
				entry = { pending: 0, releaseCapacity };
				entries.set(topic, entry);
			}
			entry.pending++;
			return (/** @type {boolean} */ admitted) => {
				if (admitted) entry.releaseCapacity = null;
				if (--entry.pending === 0 && entry.releaseCapacity && entries.get(topic) === entry) {
					entries.delete(topic);
					entry.releaseCapacity();
				}
			};
		},
		/** @param {string} topic */
		retained: (topic) => entries.get(topic)?.releaseCapacity === null,
		clear() {
			entries.clear();
			tenants.clear();
		}
	};
}
