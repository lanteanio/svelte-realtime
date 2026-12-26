// @ts-check
import { _aggregateBySource, _derivedBySource, _effectBySource, state } from './state.js';
import { _afterInit, _isHmrReloading, _isLazyResolved, _lazyGeneration, _resolveAllLazy } from './lazy.js';
import { emitRuntimeFailure } from './runtime-failure.js';

// One reference per source per active bus, independent of socket references.
// A pending batch is shared by concurrent subscribers to the same source.
/** @typedef {{ bus: any, topics: Map<string, Promise<void> | null>, joining: Map<string, number>, scheduled: number }} Follows */
/** @type {WeakMap<object, Follows>} */
const active = new WeakMap();

/** @param {string} source */
function watched(source) {
	return _derivedBySource.has(source) || _effectBySource.has(source) || _aggregateBySource.has(source);
}

/** @param {unknown} error */
function report(error) {
	emitRuntimeFailure({
		component: 'server.reactive', event: 'reactive.source.follow-failed', severity: 'error',
		message: 'A watcher subscription could not be updated. Check the sharded bus connection and topic limit.'
	}, { error });
}

/** @param {Follows} owner @param {string} source */
async function release(owner, source) {
	if (owner.topics.get(source) !== null || watched(source) || owner.joining.has(source)) return;
	if (_isHmrReloading() || active.get(owner.bus) !== owner) return;
	owner.topics.delete(source);
	await owner.bus.unfollow(source);
}

/** @param {Follows} owner @param {Iterable<string>} sources */
async function follow(owner, sources) {
	const pending = new Set();
	const add = new Set();
	for (const source of sources) {
		const held = owner.topics.get(source);
		if (held === undefined) add.add(source);
		else if (held) pending.add(held);
	}
	if (add.size) {
		const request = Promise.resolve(owner.bus.followBatch([...add])).then(() => {
			if (active.get(owner.bus) !== owner) return;
			for (const source of add) {
				owner.topics.set(source, null);
				// Closing the last dynamic view can race subscription admission.
				if (!watched(source)) release(owner, source).catch(report);
			}
		}, error => {
			for (const source of add) owner.topics.delete(source);
			throw error;
		});
		for (const source of add) owner.topics.set(source, request);
		pending.add(request);
	}
	await Promise.all(pending);
}

/** @param {Follows} owner */
async function refresh(owner) {
	const { bus, topics } = owner;
	if (active.get(bus) !== owner || _isHmrReloading()) return;
	for (const source of topics.keys()) {
		if (!watched(source)) await release(owner, source);
		if (active.get(bus) !== owner || _isHmrReloading()) return;
	}
	await follow(owner, [..._derivedBySource.keys(), ..._effectBySource.keys(), ..._aggregateBySource.keys()]);
}

/** @param {object} bus */
export function stopWatcherSources(bus) {
	const owner = active.get(bus);
	active.delete(bus);
	// Redis deactivation clears all references, including pending admissions.
	// A custom bus without teardown still needs its references balanced.
	if (!owner || typeof owner.bus.deactivate === 'function') return;
	return Promise.all([...owner.topics].map(async ([source, ready]) => {
		if (ready) { try { await ready; } catch { return; } }
		await owner.bus.unfollow(source);
	}));
}

/** @param {object} bus */
export function startWatcherSources(bus) {
	const owner = active.get(bus) ?? { bus, topics: new Map(), joining: new Map(), scheduled: -1 };
	active.set(bus, owner);
	return refresh(owner);
}

// Coalesce synchronous declaration changes. During hot reload, wait for
// either the new registry or its restored predecessor before dropping topics.
export function refreshWatcherSources() {
	const owner = state.bus && active.get(state.bus);
	const generation = _lazyGeneration;
	if (!owner || owner.scheduled === generation || _isHmrReloading()) return;
	owner.scheduled = generation;
	Promise.resolve().then(async () => {
		// Coalesce registrations during a drain without blocking a replacement
		// registry on an import that may never settle.
		try {
			while (!_isLazyResolved()) {
				if (active.get(owner.bus) !== owner || _isHmrReloading() || generation !== _lazyGeneration) return;
				await _afterInit(_resolveAllLazy);
			}
		} finally {
			if (owner.scheduled === generation) owner.scheduled = -1;
		}
		if (generation !== _lazyGeneration) return;
		return refresh(owner);
	}).catch(report);
}

// Reserve inputs before subscribing the socket to the output. Otherwise a
// failed input could leave an output counted by the adapter's bus hooks.
/** @param {string[]} sources */
export function reserveDerivedSources(sources) {
	const owner = state.bus && active.get(state.bus);
	if (!owner) return;
	const { joining } = owner;
	for (const source of sources) joining.set(source, (joining.get(source) ?? 0) + 1);
	return {
		ready: follow(owner, sources),
		release() {
			for (const source of sources) {
				const count = joining.get(source) ?? 0;
				if (count > 1) joining.set(source, count - 1);
				else {
					joining.delete(source);
					if (!watched(source)) release(owner, source).catch(report);
				}
			}
		}
	};
}

/** @param {string} source */
export function releaseWatcherSource(source) {
	const owner = state.bus && active.get(state.bus);
	if (owner && !_isHmrReloading()) release(owner, source).catch(report);
}
