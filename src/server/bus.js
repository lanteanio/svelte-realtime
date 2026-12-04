// @ts-check
import { _requireClusterGenerationStore, _refreshAggregateTopology } from './aggregate-generation.js';
import { state } from './state.js';

/**
 * WeakRef-backed sync hooks so wrapped platforms update `platform.relayCoalesced`
 * when the process-wide bus is installed, swapped, or cleared without retaining
 * closed platform instances.
 * @type {Set<{ ref: WeakRef<object>, sync: () => void }>}
 */
const _busRelaySyncers = new Set();

/**
 * Register a wrapped platform's `relayCoalesced` sync callback.
 * @param {object} platform
 * @param {() => void} sync
 */
export function _registerBusRelaySync(platform, sync) {
	if (typeof WeakRef !== 'function') return;
	_busRelaySyncers.add({ ref: new WeakRef(platform), sync });
}

function _notifyBusRelaySyncers() {
	for (const entry of _busRelaySyncers) {
		if (entry.ref.deref() === undefined) {
			_busRelaySyncers.delete(entry);
			continue;
		}
		entry.sync();
	}
}

/**
 * Write the process-wide bus. Validated like `configureCron({ bus })`
 * - must expose `.wrap(platform)` or be `null`. Mirrored into the
 * legacy `state.cronBus` alias so the existing cron tick keeps reading the
 * canonical value without surgery. Bumps `state.busEpoch` so memoized
 * `bus.wrap(...)` caches (per-platform, computed lazily by the
 * reactive wrap and the RPC message hooks) invalidate on swap.
 * @param {{ wrap: (platform: any) => any } | null} bus
 */
export function _setBus(bus) {
	if (bus !== null && (typeof bus !== 'object' || typeof bus.wrap !== 'function')) {
		throw new Error('[svelte-realtime] setBus: bus must expose a .wrap(platform) method or be null');
	}
	if (bus) _requireClusterGenerationStore();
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
