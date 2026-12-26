// @ts-check
import { _requireClusterGenerationStore, _refreshAggregateTopology } from './aggregate-generation.js';
import { emitRuntimeFailure } from './runtime-failure.js';
import { state } from './state.js';
import { forgetPageTopics } from './watcher-sources.js';

export const COALESCED_RELAY_AVAILABLE = Symbol();

// Even a worker with no listeners must tell the sharded bus to use Redis
// instead of the adapter's sibling relay. Older buses keep their own routing.
const FOLLOW_SIGNALS = Symbol.for('svelte-realtime.follow-signals.v1');
/** @typedef {{ active: boolean }} SignalSession */
/** @type {WeakMap<object, SignalSession>} */
const signalSessions = new WeakMap();
/** @typedef {{ session: SignalSession, release?: () => void }} SignalFollow */
/** @type {WeakMap<object, Map<string, SignalFollow>>} */
const signalTopics = new WeakMap();

/** @param {any} bus */
export function _startSignalRouting(bus) {
	if (bus?.[FOLLOW_SIGNALS]?.() === true && !signalSessions.get(bus)?.active) {
		signalSessions.set(bus, { active: true });
	}
}

/** @param {object} bus */
export function _stopSignalRouting(bus) {
	// setBus(null) can precede deactivation. Closing sockets still own
	// their counts until this bus is installed for a new activation.
	const session = signalSessions.get(bus);
	if (session) session.active = false;
}

/** @param {'follow' | 'unfollow'} operation @param {unknown} error */
function signalFailure(operation, error) {
	emitRuntimeFailure({
		component: 'server.signals',
		event: 'signal.subscription.failed', severity: 'error',
		message: 'The sharded bus could not update a signal subscription.',
		attributes: { operation }
	}, { error });
}

/** @param {object} ws @param {string} topic */
export async function _followSignal(ws, topic) {
	const bus = /** @type {any} */ (state.bus);
	const session = signalSessions.get(bus);
	let topics = signalTopics.get(ws);
	const previous = topics?.get(topic);
	// A socket may outlive a change of bus. Retire its old follow even
	// when the replacement keeps signals local.
	if (topics && previous) {
		if (previous.session === session) return;
		topics.delete(topic);
		previous.release?.();
	}
	if (!session?.active) return;
	if (!topics) {
		topics = new Map();
		signalTopics.set(ws, topics);
	}

	// A rejected follow already rolls back its count. A close during admission
	// must therefore wait for success before releasing this socket's share.
	/** @type {SignalFollow} */
	const owner = { session };
	topics.set(topic, owner);
	try {
		await bus.follow(topic);
	} catch (error) {
		if (topics.get(topic) === owner) topics.delete(topic);
		if (session.active) signalFailure('follow', error);
		return;
	}
	async function release() {
		// Deactivation cleared the counts. A later activation owns its own.
		if (signalSessions.get(bus) !== session) return;
		try { await bus.unfollow(topic); } catch (error) { signalFailure('unfollow', error); }
	}
	if (topics.get(topic) !== owner) return release();
	owner.release = release;
}

/** @param {object} ws */
export function _closeSignals(ws) {
	const topics = signalTopics.get(ws);
	if (!topics) return;
	signalTopics.delete(ws);
	for (const owner of topics.values()) owner.release?.();
	topics.clear();
}

/**
 * An alternate worker can omit native relay while a dynamically installed bus
 * supplies its own relay. Only the bus shim can opt into that second path.
 * @param {{ relayCoalesced?: Function }} platform
 * @param {boolean} native
 */
export function _canRelayCoalesced(platform, native) {
	if (!native && !state.bus) return false;
	const relay = platform.relayCoalesced;
	return typeof relay === 'function' && (/** @type {any} */ (relay)[COALESCED_RELAY_AVAILABLE]?.() ?? native);
}

/**
 * WeakRef + ephemeron WeakMap sync hooks so wrapped platforms update
 * `platform.relayCoalesced` when the process-wide bus is installed, swapped,
 * or cleared without retaining closed platform instances. Keeping the sync
 * closure in a WeakMap keyed by `platform` ensures the closure's capture of
 * `platform` does not defeat the WeakRef.
 * @type {Set<WeakRef<object>>}
 */
const _busRelayPlatforms = new Set();
/** @type {WeakMap<object, () => void>} */
const _busRelaySyncByPlatform = new WeakMap();
const _busRelayFinalizer = typeof FinalizationRegistry === 'function'
	? new FinalizationRegistry((ref) => { _busRelayPlatforms.delete(ref); })
	: null;

/**
 * Register a wrapped platform's `relayCoalesced` sync callback.
 * @param {object} platform
 * @param {() => void} sync
 */
export function _registerBusRelaySync(platform, sync) {
	if (typeof WeakRef !== 'function') return;
	if (!_busRelaySyncByPlatform.has(platform)) {
		const ref = new WeakRef(platform);
		_busRelayPlatforms.add(ref);
		if (_busRelayFinalizer) _busRelayFinalizer.register(platform, ref);
	}
	_busRelaySyncByPlatform.set(platform, sync);
}

function _notifyBusRelaySyncers() {
	for (const ref of _busRelayPlatforms) {
		const platform = ref.deref();
		if (platform === undefined) {
			_busRelayPlatforms.delete(ref);
			continue;
		}
		const sync = _busRelaySyncByPlatform.get(platform);
		if (sync) sync();
	}
}

/**
 * Write the process-wide bus. Validated like `configureCron({ bus })`
 * - must expose `.wrap(platform)` or be `null`. Mirrored into the
 * legacy `state.cronBus` alias so the existing cron tick keeps reading the
 * canonical value without surgery. Bumps `state.busEpoch` so memoized
 * `bus.wrap(...)` caches (per-platform, computed lazily by the
 * reactive wrap and the RPC message hooks) invalidate on swap.
 * @param {{ wrap: (platform: any) => any, resolvePublishData?: (data: unknown) => unknown } | null} bus
 */
export function _setBus(bus) {
	if (bus !== null && (typeof bus !== 'object' || typeof bus.wrap !== 'function')) {
		throw new Error('[svelte-realtime] setBus: bus must expose a .wrap(platform) method or be null');
	}
	if (bus) _requireClusterGenerationStore('bus');
	if (bus) _startSignalRouting(bus);
	else if (state.bus) _stopSignalRouting(state.bus);
	if (state.bus && state.bus !== bus) forgetPageTopics(state.bus);
	state.bus = bus;
	state.cronBus = bus;
	state.busEpoch++;
	_refreshAggregateTopology();
	_notifyBusRelaySyncers();
}

/** Read the process-wide bus (or null when no cluster intent is wired). */
export function _getBus() {
	return state.bus;
}
