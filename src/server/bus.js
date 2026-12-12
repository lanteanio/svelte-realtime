// @ts-check
import { _requireClusterGenerationStore, _refreshAggregateTopology } from './aggregate-generation.js';
import { state } from './state.js';

export const COALESCED_RELAY_AVAILABLE = Symbol();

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
