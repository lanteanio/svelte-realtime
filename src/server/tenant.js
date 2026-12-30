// @ts-check
import { LiveError } from './live-error.js';
import { _assertPlainOption, _plainValue } from './plain-value.js';

/**
 * Multi-tenancy scoping (`live.tenant` / `realtime({ tenant })`). Tenant
 * isolation is a SECURITY boundary, not a feature knob: when a tenant resolver
 * is configured, the framework derives a server-trusted tenant id for each
 * connection (`ctx.tenantId`) and auto-scopes every topic and key so two tenants
 * can never share a stream, presence roster, idempotency slot, lock, or replay
 * buffer. It is strictly OPT-IN - with no resolver every helper here is a single
 * null-check returning its input unchanged, so the single-tenant path is
 * byte-identical and zero-cost.
 *
 * The tenant id is NEVER read off the wire. It comes only from the resolver over
 * the authenticated `ctx.user` (= `ws.getUserData()`), the same server-trusted
 * identity the guard system already depends on.
 */

// Tenant ids are validated to this charset at the trust boundary so the prefix
// delimiters (`/` in topics, `\0` in keys) can never appear inside an id - that
// is what makes `tenantId + delimiter + rest` injection-safe (a tenant id with a
// raw delimiter could otherwise collide with another tenant's namespace).
const _VALID_TENANT_ID = /^[a-zA-Z0-9_-]+$/;

// Bound the wire prefix `@t/<id>/` to at most 68 characters; a 64-character
// tenant id comfortably fits a slug or UUID. The prefix and logical topic share
// the adapter/bus 256-character topic budget. Room-enumeration ids retain their
// unconditional budget, so callers must also leave room for their tenant prefix.
export const _MAX_TENANT_ID_LEN = 64;

// The reserved topic namespace for tenant-scoped wire topics. `@` is not `__`, so
// a scoped topic still passes the reserved-prefix guard and the cluster bus
// validator. Pure prepend, so it COMMUTES with suffixing (`prefix(X) + ':presence'
// === prefix(X + ':presence')`) - the property the room sub-topic derivation relies on.
export const _TENANT_TOPIC_NS = '@t/';

// The reserved topic namespace for explicitly shared wire topics (`scope: 'shared'`).
// Strictly disjoint from both bare topics and `@t/<id>/` tenant wire topics, and
// commutes with suffixing (`@s/X + ':presence' === @s/(X + ':presence')`). Applied
// unconditionally even when tenancy is disabled so turning tenancy on later never
// renames persisted document, alarm, replay, or privacy keys.
export const _SHARED_TOPIC_NS = '@s/';

/**
 * Validate a surface declaration `scope` option. Accepts only `undefined`,
 * `'tenant'`, or `'shared'` (defaulting `undefined` to `'tenant'`) and throws
 * a `LiveError('VALIDATION', ...)` on any other value.
 * @param {unknown} scope
 * @returns {'tenant' | 'shared'}
 */
export function _validateScope(scope) {
	if (scope === undefined || scope === 'tenant') return 'tenant';
	if (scope === 'shared') return 'shared';
	throw new LiveError(
		'VALIDATION',
		"scope must be 'tenant' or 'shared'; got " + JSON.stringify(scope) + '.'
	);
}

/**
 * Whether a wire topic belongs to the explicitly shared `@s/` namespace.
 * @param {unknown} topic
 * @returns {boolean}
 */
export function _isSharedTopic(topic) {
	return typeof topic === 'string' && topic.startsWith(_SHARED_TOPIC_NS);
}

/**
 * Prefix a logical topic with the shared namespace `@s/`.
 * @param {string} topic
 * @returns {string}
 */
export function _sharedTopic(topic) {
	return _SHARED_TOPIC_NS + topic;
}

/**
 * Inverse of `_sharedTopic`: strip `@s/` from a shared wire topic back to its
 * logical topic, or return unchanged when it does not carry the shared prefix.
 * @param {string} topic
 * @returns {string}
 */
export function _stripSharedTopic(topic) {
	return typeof topic === 'string' && topic.startsWith(_SHARED_TOPIC_NS)
		? topic.slice(_SHARED_TOPIC_NS.length)
		: topic;
}

/**
 * Validate a logical topic targeting an explicitly shared surface at
 * declaration or subscription time. Refuses non-strings, empty strings, and
 * reserved prefixes (`__`, `@t/`, `@s/`).
 * @param {unknown} topic
 */
export function _assertLogicalSharedTopic(topic) {
	if (typeof topic !== 'string') {
		throw new LiveError('INVALID_REQUEST', 'Topic function must return a string, got ' + typeof topic);
	}
	if (topic.length === 0) {
		throw new LiveError('INVALID_REQUEST', 'Shared topic must be a non-empty string');
	}
	if (topic.startsWith('__') || topic.startsWith(_TENANT_TOPIC_NS) || topic.startsWith(_SHARED_TOPIC_NS)) {
		throw new LiveError('INVALID_REQUEST', 'Reserved topic prefix');
	}
}

/**
 * Validate a logical topic passed to an explicit shared publisher
 * (`ctx.shared.*` or `live.shared.*`). Refuses non-strings, empty strings, and
 * reserved wire prefixes (`__`, `@t/`, `@s/`).
 * @param {unknown} topic
 * @param {string} surface
 */
export function _assertPublishSharedTopic(topic, surface) {
	if (typeof topic !== 'string' || topic.length === 0) {
		throw new LiveError('INVALID_TOPIC', surface + '() requires a non-empty string topic.');
	}
	if (topic.charCodeAt(0) === 95 && topic.charCodeAt(1) === 95) {
		throw new LiveError('INVALID_TOPIC', surface + "() refuses '__'-prefixed topics (framework-internal channels).");
	}
	if (topic.startsWith(_TENANT_TOPIC_NS)) {
		throw new LiveError('INVALID_TOPIC', surface + "() refuses '@t/'-prefixed topics (tenant wire channels); pass the logical topic.");
	}
	if (topic.startsWith(_SHARED_TOPIC_NS)) {
		throw new LiveError('INVALID_TOPIC', surface + "() refuses '@s/'-prefixed topics; pass the logical topic without '@s/'.");
	}
}

/**
 * Refuse a manual `'@s/'`-prefixed wire topic on a logical-topic publish boundary.
 * @param {unknown} topic
 * @param {string} surface
 */
export function _assertNotSharedPrefix(topic, surface) {
	if (typeof topic === 'string' && topic.startsWith(_SHARED_TOPIC_NS)) {
		throw new LiveError(
			'INVALID_TOPIC',
			surface + "() refuses '@s/'-prefixed topics; those are reserved for explicitly shared wire channels. " +
			'Use ctx.shared.publish(...) or live.shared.publish(...) with the logical topic.'
		);
	}
}

/**
 * Validate a tenant id and return it, or throw a loud error. A misconfigured
 * resolver returning a bad id must FAIL (a silently-dropped id would disable
 * scoping = a leak), so this never returns null for a bad input.
 * @param {unknown} id
 * @returns {string}
 */
export function _validTenantId(id) {
	if (typeof id !== 'string' || !_VALID_TENANT_ID.test(id) || id.length > _MAX_TENANT_ID_LEN) {
		throw new LiveError(
			'VALIDATION',
			"tenant id must be a non-empty string of [a-zA-Z0-9_-], at most " + _MAX_TENANT_ID_LEN + " chars; got " + JSON.stringify(id) +
			'.\n  The tenant resolver and live.tenant(id) require a delimiter-safe, length-bounded id.\n  See: https://svti.me/tenant'
		);
	}
	return id;
}

/** @param {string} message @returns {never} */
function _invalidTenantConfig(message) {
	throw new LiveError('VALIDATION', 'live.tenant(id, config): ' + message);
}

/** Validate data fields without invoking accessors. This runs only on registration.
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} allowed
 * @returns {Record<string, PropertyDescriptor>}
 */
function _tenantConfigFields(value, path, allowed) {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) _invalidTenantConfig(path + ' must be a plain object.');
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) _invalidTenantConfig(path + ' must be a plain object.');
	const fields = Object.getOwnPropertyDescriptors(value);
	for (const key of Reflect.ownKeys(fields)) {
		if (path === 'config' && key === 'quota') _invalidTenantConfig('quota is not supported. Tenant scoping does not install budget enforcement; configure admission in the owning adapter or application.');
		if (typeof key !== 'string' || !allowed.includes(key)) _invalidTenantConfig(path + ' has an unknown field: ' + String(key) + '.');
		if (!('value' in fields[key])) _invalidTenantConfig(path + '.' + key + ' must be a data field, not an accessor.');
	}
	return fields;
}

/** Validate and snapshot the public metadata carrier. No budget is enforced here.
 * @param {unknown} config
 * @returns {import('../server.js').TenantConfig}
 */
export function _validateTenantConfig(config) {
	const fields = _tenantConfigFields(config, 'config', ['metadata']);
	if (fields.metadata?.value === undefined) return Object.freeze({});
	const values = _tenantConfigFields(fields.metadata.value, 'config.metadata', ['entitlement', 'caps']);
	/** @type {{entitlement?: string, caps?: import('../server.js').TenantCaps}} */
	const metadata = {};
	const entitlement = values.entitlement?.value;
	if (entitlement !== undefined) {
		if (typeof entitlement !== 'string' || entitlement.length > 64 || !_VALID_TENANT_ID.test(entitlement)) _invalidTenantConfig('config.metadata.entitlement must be a non-empty [a-zA-Z0-9_-] label of at most 64 chars.');
		metadata.entitlement = entitlement;
	}
	if (values.caps?.value !== undefined) {
		const limits = _tenantConfigFields(values.caps.value, 'config.metadata.caps', ['windowMs', 'actions', 'bytes', 'recipientDeliveries', 'storedBytes']);
		const windowMs = limits.windowMs?.value;
		if (!Number.isSafeInteger(windowMs) || windowMs <= 0) _invalidTenantConfig('config.metadata.caps.windowMs must be a positive safe integer.');
		/** @type {{windowMs: number, actions?: number, bytes?: number, recipientDeliveries?: number, storedBytes?: number}} */
		const caps = { windowMs };
		for (const key of /** @type {const} */ (['actions', 'bytes', 'recipientDeliveries', 'storedBytes'])) {
			const value = limits[key]?.value;
			if (value === undefined) continue;
			if (!Number.isSafeInteger(value) || value < 0) _invalidTenantConfig('config.metadata.caps.' + key + ' must be a non-negative safe integer.');
			caps[key] = value;
		}
		metadata.caps = Object.freeze(caps);
	}
	return Object.freeze({ metadata: Object.freeze(metadata) });
}

/**
 * Global tenant-config registry (tenant id -> config object), populated by
 * `live.tenant(id, config)`. This is application metadata; storing it does not
 * install budget enforcement or configure an adapter or extension. Applications
 * can read the same registered value through the tenant handle.
 * @type {Map<string, import('../server.js').TenantConfig>}
 * @internal
 */
export const _tenantConfigRegistry = new Map();

/**
 * Prefix a logical topic with the tenant namespace, or return it unchanged when
 * there is no tenant. `tenantId` is assumed already validated (the resolver /
 * handle validate at the boundary), so this stays a hot-path-cheap concat.
 * @param {string | null | undefined} tenantId
 * @param {string} topic
 * @returns {string}
 */
export function _tenantTopic(tenantId, topic) {
	return tenantId ? _TENANT_TOPIC_NS + tenantId + '/' + topic : topic;
}

/**
 * Validate a logical topic without constructing its tenant wire name.
 * @param {string | null | undefined} tenantId
 * @param {string} topic
 */
export function _assertLogicalTenantTopic(tenantId, topic) {
	if (typeof topic !== 'string') {
		throw new LiveError('INVALID_REQUEST', 'Topic function must return a string, got ' + typeof topic);
	}
	if (topic.startsWith(_SHARED_TOPIC_NS) || (!tenantId && topic.startsWith(_TENANT_TOPIC_NS))) {
		throw new LiveError('INVALID_REQUEST', 'Reserved topic prefix');
	}
}

/**
 * Resolve a client-influenced logical topic into its wire topic for `tenantId`.
 * Scoped connections wrap the whole logical name under `@t/<tenantId>/`; an
 * unscoped (null-tenant) connection refuses `@t/`-prefixed names with
 * `INVALID_REQUEST` so it cannot enter another tenant's wire namespace, while
 * ordinary names return unchanged. `@s/` is refused unconditionally.
 * @param {string | null | undefined} tenantId
 * @param {string} topic
 * @returns {string}
 */
export function _resolveTenantTopic(tenantId, topic) {
	_assertLogicalTenantTopic(tenantId, topic);
	return _tenantTopic(tenantId, topic);
}

/**
 * Resolve a logical topic into its wire topic according to the declared surface
 * `scope`: `'shared'` always resolves to `@s/<logical>` (refusing reserved
 * prefixes); `'tenant'` (or omitted) delegates to `_resolveTenantTopic`.
 * @param {'tenant' | 'shared' | undefined} scope
 * @param {string | null | undefined} tenantId
 * @param {string} topic
 * @returns {string}
 */
export function _resolveSurfaceTopic(scope, tenantId, topic) {
	if (scope === 'shared') {
		_assertLogicalSharedTopic(topic);
		return _sharedTopic(topic);
	}
	return _resolveTenantTopic(tenantId, topic);
}

/**
 * Strip a surface wire topic back to its logical name according to `scope`.
 * @param {'tenant' | 'shared' | undefined} scope
 * @param {string | null | undefined} tenantId
 * @param {string} wireTopic
 * @returns {string}
 */
export function _stripSurfaceTopic(scope, tenantId, wireTopic) {
	return scope === 'shared' ? _stripSharedTopic(wireTopic) : _stripTenantTopic(tenantId, wireTopic);
}

/**
 * Prefix a derived key (idempotency / lock / roster) with the tenant, or return
 * it unchanged. The tenant segment is FIRST and `\0`-delimited; a validated id has
 * no `\0`, so the concatenation is unambiguous even when the rest of the key
 * contains colons (e.g. an IPv6 rate-limit key).
 * @param {string | null | undefined} tenantId
 * @param {string} key
 * @returns {string}
 */
export function _tenantKey(tenantId, key) {
	return tenantId ? tenantId + '\0' + key : key;
}

/**
 * Whether a WIRE topic falls inside a tenant scope. With a `tenantId`, true iff
 * the topic carries that tenant's namespace prefix; with `null`, true iff the
 * topic carries NO tenant prefix (the single-tenant default). `live.forget`
 * uses this to scope a per-user purge to one tenant's topics, so a null-tenant
 * erasure can never reach another tenant's rooms and vice versa.
 * @param {string | null | undefined} tenantId
 * @param {string} topic
 * @returns {boolean}
 */
export function _topicInTenant(tenantId, topic) {
	if (typeof topic !== 'string') return false;
	if (tenantId) return topic.startsWith(_TENANT_TOPIC_NS + tenantId + '/');
	return !topic.startsWith(_TENANT_TOPIC_NS) && !topic.startsWith(_SHARED_TOPIC_NS);
}

/**
 * Inverse of `_tenantTopic`: strip the tenant namespace from a WIRE topic back to
 * the logical topic. Returns the topic unchanged when there is no tenant or when
 * it does not carry this tenant's prefix (so it is safe to apply to an already-
 * logical topic). Used where framework code holds a wire topic but must surface
 * the logical one to the app - e.g. a room-enumeration snapshot entry - so the
 * single-tenant and multi-tenant shapes match. The round trip holds:
 * `_stripTenantTopic(id, _tenantTopic(id, x)) === x`.
 * @param {string | null | undefined} tenantId
 * @param {string} topic
 * @returns {string}
 */
export function _stripTenantTopic(tenantId, topic) {
	if (!tenantId) return topic;
	const prefix = _TENANT_TOPIC_NS + tenantId + '/';
	return typeof topic === 'string' && topic.startsWith(prefix) ? topic.slice(prefix.length) : topic;
}

/**
 * Strip the tenant prefix from a WIRE topic WITHOUT knowing the tenant id.
 * Used at publish chokepoints (e.g. redactor resolution) that hold the
 * tenant-scoped wire string but not the id: `@t/<id>/<logical>` -> `<logical>`.
 * Returns the topic unchanged when it carries no tenant prefix.
 *
 * @param {string} topic
 * @returns {string}
 */
export function _stripAnyTenantTopic(topic) {
	if (typeof topic !== 'string' || !topic.startsWith(_TENANT_TOPIC_NS)) return topic;
	const slash = topic.indexOf('/', _TENANT_TOPIC_NS.length);
	return slash === -1 ? topic : topic.slice(slash + 1);
}

/** The configured resolver, or null (opt-in: null = no tenancy = zero cost). */
let _tenantResolver = null;

/**
 * Install the tenant resolver. Called from `realtime({ tenant })`. Pass null to
 * disable. The resolver maps the authenticated user (ws.getUserData()) to a
 * tenant id string, or null/undefined for an unscoped connection.
 * @param {((user: any) => (string | null | undefined)) | null} fn
 */
export function _setTenantResolver(fn) {
	if (fn !== null && typeof fn !== 'function') {
		throw new LiveError('VALIDATION', 'realtime({ tenant }) must be a function (user) => id | null, or null to disable.');
	}
	_assertPlainOption(fn, 'realtime: tenant', 'Look the tenant up in the upgrade hook and keep it in the user data.');
	_tenantResolver = fn;
}

/** Reset to the unscoped default (test helper). @internal */
export function _resetTenantResolver() {
	_tenantResolver = null;
}

/**
 * Whether a tenant resolver is configured at all. With none, no connection can
 * ever be scoped, so `@t/` carries no meaning and the per-publish namespace
 * guards are pure cost - `_buildCtx` uses this to keep the single-tenant default
 * path on the bare helpers, as documented at the top of this module.
 * @returns {boolean}
 */
export function _isTenancyEnabled() {
	return _tenantResolver !== null;
}

/**
 * Resolve the server-trusted tenant id for a connection's user, or null when no
 * resolver is configured or the resolver returns no tenant. A non-null result is
 * validated (a bad id throws loudly rather than silently disabling scoping).
 * @param {any} user
 * @returns {string | null}
 */
export function _resolveTenant(user) {
	if (_tenantResolver === null) return null;
	const id = _plainValue(_tenantResolver(user), 'realtime: tenant');
	if (id === null || id === undefined) return null;
	return _validTenantId(id);
}

/**
 * A scoped publisher targeting a DIFFERENT tenant than the connection's own - the
 * explicit cross-tenant escape hatch (`ctx.tenant(otherId).publish(...)`), for
 * admin/system handlers that must publish into another tenant. Validates the
 * target id. Routes through the connection's internal scoped wire-publish
 * (`helpers.publishScoped || helpers.publish`), so cluster fan-out and replay
 * behave normally; the topic is prefixed for the TARGET tenant exactly once.
 * @param {(topic: string, event: string, data: any, options?: any, logical?: string) => any} publishWire
 * @param {unknown} id
 * @returns {{ tenantId: string, publish: (topic: string, event: string, data: any, options?: any) => any }}
 */
export function _makeTenantScope(publishWire, id) {
	const tenantId = _validTenantId(id);
	return {
		tenantId,
		publish(topic, event, data, options) {
			if (typeof topic === 'string' && topic.length >= 2 && topic.charCodeAt(0) === 95 && topic.charCodeAt(1) === 95) {
				throw new LiveError('INVALID_TOPIC', "tenant.publish() refuses '__'-prefixed topics (framework-internal channels).");
			}
			_assertNotSharedPrefix(topic, 'tenant.publish');
			return publishWire(typeof topic === 'string' ? _tenantTopic(tenantId, topic) : topic, event, data, options, topic);
		}
	};
}

/**
 * Publish a logical topic into the explicitly shared `@s/` wire namespace via
 * the framework's scoped wire publisher. Passing `wire` as both the wire topic
 * and logical metadata key keeps shared replay/redaction/coalescing registries
 * (`@s/<logical>`) strictly disjoint from tenant-scoped `<logical>`.
 * @param {(topic: string, event: string, data: any, options?: any, logical?: string) => any} publishWire
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {any} [options]
 * @param {string} [surface]
 */
export function _publishShared(publishWire, topic, event, data, options, surface = 'shared.publish') {
	_assertPublishSharedTopic(topic, surface);
	const wire = _sharedTopic(topic);
	return publishWire(wire, event, data, options, wire);
}
