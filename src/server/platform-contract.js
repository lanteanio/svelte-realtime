// @ts-check
import * as adapter from 'svelte-adapter-uws/platform-contract';

const { definePlatformContract, assertPlatformContract, TEST_PLATFORM_CONTRACT, INVALID_PLATFORM_CONTRACT } = adapter;
const ADAPTER_GUIDANCE = 'Use svelte-adapter-uws >= 0.6.0 or supply an explicit platformContract for the alternate adapter.';
function unsupportedAdapter() {
	return Object.assign(new TypeError('svelte-realtime requires svelte-adapter-uws >= 0.6.0 for platform contract validation.'), {
		code: 'PLATFORM_ACTIVATION_FAILED'
	});
}
if (typeof definePlatformContract !== 'function' || typeof assertPlatformContract !== 'function' || !TEST_PLATFORM_CONTRACT?.members) {
	throw unsupportedAdapter();
}

// Lazy imports resolve in the server runtime after the Vite alias has gone.
// Take their package from the same provider as the worker contract.
export const adapterPackage = adapter.PLATFORM_CONTRACT.adapter;

/**
 * Worker-scoped capabilities `svelte-realtime` consumes from its declared
 * `svelte-adapter-uws` peer floor. Every member here is present in both
 * `PLATFORM_CONTRACT` (production uWS + Vite dev) and `TEST_PLATFORM_CONTRACT`
 * (`createTestServer`), excluding sampler subscriptions (`onPressure`,
 * `onPublishRate`) that `svelte-realtime` does not call.
 */
const REALTIME_REQUIRED_MEMBERS = Object.freeze([
	'authorizeDelivery',
	'authorizeWireSubscribe',
	'batch',
	'closedWsAborts',
	'diagnostic',
	'forEachSubscriber',
	'hlc',
	'introspect',
	'maxPayloadLength',
	'monotonic',
	'now',
	'pressure',
	'processId',
	'publish',
	'publishBatched',
	'publishWire',
	'publishWireBatch',
	'random',
	'registerWireCodec',
	'relayCoalesced',
	'request',
	'requestTopic',
	'send',
	'sendCoalesced',
	'sendWire',
	'sendWireBatch',
	'subscribe',
	'subscribers',
	'trace',
	'traceContext',
	'unsubscribe'
]);

/** @type {Record<string, import('svelte-adapter-uws/platform-contract').PlatformMemberRequirement>} */
const realtimeMembers = Object.create(null);
for (const name of REALTIME_REQUIRED_MEMBERS) {
	const spec = TEST_PLATFORM_CONTRACT.members[name];
	if (!spec || spec.context !== 'worker') throw unsupportedAdapter();
	realtimeMembers[name] = spec;
}

/**
 * Default worker platform contract validated by `realtime().init({ platform })`
 * when `platformContract` is omitted.
 */
export const REALTIME_PLATFORM_CONTRACT = definePlatformContract({
	schemaVersion: 1,
	adapter: 'svelte-realtime',
	members: realtimeMembers
});

const NO_CAPABILITIES = Object.freeze(Object.fromEntries(REALTIME_REQUIRED_MEMBERS.map(name => [name, false])));

/** @typedef {Readonly<Record<string, boolean>>} Capabilities */
/** @type {WeakMap<object, Capabilities>} */
const workers = new WeakMap();
/** @type {WeakMap<object, Capabilities>} */
let views = new WeakMap();
/** @type {WeakMap<object, object>} */
const parents = new WeakMap();

/**
 * Plain-object transforms such as bus.wrap() cannot express their source
 * through a prototype. A transform may narrow the worker's capabilities.
 * @param {any} derived @param {any} source
 */
export function linkPlatformCapabilities(derived, source) {
	if (!derived || derived === source || (typeof derived !== 'object' && typeof derived !== 'function')) return;
	if (parents.get(derived) === source) return;
	parents.set(derived, source);
	views.delete(derived);
}

/** Where a platform takes a coalesced value for its watchers. The buses of the extensions use the same name. */
export const NOTIFY_COALESCED = Symbol.for('svelte-realtime.received-coalesced.v1');

/**
 * Tell the watchers of a topic about a value that went out as a coalesced one.
 * @param {any} platform @param {string} topic @param {string} event @param {any} data
 * @param {boolean} [isOwn] whether the sockets have a copy, so that the watchers can take `data` itself
 */
export function _notifyCoalesced(platform, topic, event, data, isOwn) {
	// A transform of an application can leave the symbol out.
	for (let at = platform; at; at = parents.get(at)) {
		if (at[NOTIFY_COALESCED]) return at[NOTIFY_COALESCED](topic, event, data, isOwn);
	}
}

/** @param {any} platform @param {string} name */
function _matchesKind(platform, name) {
	let value;
	try { value = platform[name]; } catch { return false; }
	const kind = realtimeMembers[name].kind;
	if (kind === 'object|null') return value === null || typeof value === 'object' || typeof value === 'function';
	if (kind === 'object') return value !== null && (typeof value === 'object' || typeof value === 'function');
	return typeof value === kind;
}

/** Find the worker of a connection, request view or bus wrapper.
 * @param {object} platform
 * @returns {Capabilities | undefined}
 */
function _inherited(platform) {
	let parent = platform;
	for (let hops = 0; hops < 32; hops++) {
		try { parent = parents.get(parent) ?? Object.getPrototypeOf(parent); } catch { return; }
		if (!parent || parent === Object.prototype || parent === Function.prototype) return;
		const caps = workers.get(parent) ?? views.get(parent);
		if (caps) return caps;
	}
}

/** @type {Map<number, Capabilities>} */
const tables = new Map();

/** Resolve a stable platform once. Wrappers can omit worker methods but
 * cannot re-enable a capability excluded from the worker declaration.
 * Each connection has a platform of its own, and nearly all of them can do the
 * same, so platforms with the same capabilities share one table of 1.7 kB.
 * @param {object} platform @param {Capabilities} [declared]
 */
function _resolveView(platform, declared) {
	// One bit for each member. A number keeps 53 of them apart.
	let content = 0, bit = 1;
	for (const name of REALTIME_REQUIRED_MEMBERS) {
		if ((!declared || declared[name]) && _matchesKind(platform, name)) content += bit;
		bit *= 2;
	}
	let caps = tables.get(content);
	if (!caps) {
		/** @type {Record<string, boolean>} */
		const effective = Object.create(null);
		REALTIME_REQUIRED_MEMBERS.forEach((name, index) => { effective[name] = Math.floor(content / 2 ** index) % 2 === 1; });
		tables.set(content, caps = Object.freeze(effective));
	}
	views.set(platform, caps);
	return caps;
}

/** @param {any} platform @param {string} name */
export function hasPlatformCapability(platform, name) {
	if (!platform) return false;
	const caps = workers.get(platform) ?? views.get(platform);
	if (caps) return caps[name] === true;
	// Direct unit calls without activation need only the requested member.
	const parent = _inherited(platform);
	return parent ? _resolveView(platform, parent)[name] : _matchesKind(platform, name);
}

/** @param {any} platform @returns {Capabilities} */
export function getPlatformCapabilities(platform) {
	if (!platform || (typeof platform !== 'object' && typeof platform !== 'function')) return NO_CAPABILITIES;
	return workers.get(platform) ?? views.get(platform) ?? _resolveView(platform, _inherited(platform));
}

/**
 * Resolve an adapter platform contract once at `realtime()` creation time.
 *
 * Defaults to `REALTIME_PLATFORM_CONTRACT` when omitted or `null`. Explicit
 * contracts (such as `PLATFORM_CONTRACT`, `TEST_PLATFORM_CONTRACT`, or an
 * alternate adapter's declaration) are validated and frozen once, and every
 * required worker-scoped member for this configuration is checked up front.
 *
 * @param {import('svelte-adapter-uws/platform-contract').PlatformContract | null | undefined} input
 * @param {string} label
 * @param {ReadonlyArray<string | readonly [string, string]>} [required=[]]
 */
export function resolvePlatformContract(input, label, required = []) {
	const contract = input === undefined || input === null
		? REALTIME_PLATFORM_CONTRACT
		: definePlatformContract(/** @type {Parameters<typeof definePlatformContract>[0]} */ (input));
	/** @param {string} name @param {string} kind */
	const hasWorkerKind = (name, kind) => {
		const member = contract.members[name];
		return member !== undefined && member.context === 'worker' && member.kind === kind;
	};
	for (const req of required) {
		const name = typeof req === 'string' ? req : req[0];
		const kind = typeof req === 'string' ? 'function' : req[1];
		if (!hasWorkerKind(name, kind)) {
			const error = new TypeError(
				`${label}: platform contract must declare worker member ${name}${kind === 'function' ? '()' : ` (${kind})`}`
			);
			/** @type {any} */ (error).code = INVALID_PLATFORM_CONTRACT;
			throw error;
		}
	}
	/** @type {Record<string, boolean>} */
	const rawCaps = Object.create(null);
	for (const name of REALTIME_REQUIRED_MEMBERS) {
		rawCaps[name] = hasWorkerKind(name, realtimeMembers[name].kind);
	}
	const capabilities = Object.freeze(rawCaps);
	return {
		contract,
		capabilities,
		/** Validate `platform` against the contract in worker context and bind its capabilities. @param {any} platform */
		assertWorker(platform) {
			try {
				assertPlatformContract(platform, contract, { context: 'worker' });
			} catch (error) {
				if (error instanceof TypeError) error.message += ' ' + ADAPTER_GUIDANCE;
				throw error;
			}
			workers.set(platform, capabilities);
			// A reload can activate an existing worker under a different contract.
			views = new WeakMap();
		}
	};
}
