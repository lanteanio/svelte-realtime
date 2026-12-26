// @ts-check
import { _aggregateBySource, _derivedBySource, _effectBySource, _topicWsCounts, state } from './state.js';
import { _afterInit, _isHmrReloading, _isLazyResolved, _lazyGeneration, _resolveAllLazy } from './lazy.js';
import { emitRuntimeFailure } from './runtime-failure.js';

// One reference per topic per active bus, for the watchers of this worker and
// for the pages with an open stream. The bus's own socket hooks count apart.
// A pending batch is shared by concurrent subscribers to the same source.
// `pagesOnly` marks a bus that the application starts itself: it also follows
// the sources of its watchers itself.
/** @typedef {{ bus: any, topics: Map<string, Promise<void> | null>, joining: Map<string, number>, scheduled: number, pagesOnly: boolean }} Follows */
/** @type {WeakMap<object, Follows>} */
const active = new WeakMap();

/** @param {Follows} owner @param {string} source */
function watched(owner, source) {
	return _topicWsCounts.has(source) ||
		(!owner.pagesOnly && (_derivedBySource.has(source) || _effectBySource.has(source) || _aggregateBySource.has(source)));
}

/** @param {object} bus @param {boolean} pagesOnly @returns {Follows} */
function own(bus, pagesOnly) {
	const owner = active.get(bus) ?? { bus, topics: new Map(), joining: new Map(), scheduled: -1, pagesOnly };
	owner.pagesOnly = pagesOnly;
	active.set(bus, owner);
	return owner;
}

/** @param {unknown} error */
function report(error) {
	emitRuntimeFailure({
		component: 'server.reactive', event: 'reactive.source.follow-failed', severity: 'error',
		message: 'A topic could not be followed or left. Check the sharded bus connection, its topic limit and the Redis permissions.'
	}, { error });
}

/** @param {Follows} owner @param {string} source */
async function release(owner, source) {
	if (owner.topics.get(source) !== null || watched(owner, source) || owner.joining.has(source)) return;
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
				// Closing the last view can race subscription admission.
				if (!watched(owner, source)) release(owner, source).catch(report);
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
		if (!watched(owner, source)) await release(owner, source);
		if (active.get(bus) !== owner || _isHmrReloading()) return;
	}
	if (!owner.pagesOnly) await follow(owner, [..._derivedBySource.keys(), ..._effectBySource.keys(), ..._aggregateBySource.keys()]);
	// One by one: a topic that a visitor chose must not keep the server from
	// starting or the other pages from their events.
	await Promise.all([..._topicWsCounts.keys()].filter(topic => topics.get(topic) !== null)
		.map(topic => follow(owner, [topic]).catch(report)));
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
	return refresh(own(bus, false));
}

/**
 * Follow the topic of a stream that a page has just opened, so that events of
 * other workers reach it. Undefined when there is nothing to wait for.
 * @param {string} topic
 * @returns {Promise<void> | undefined}
 */
export function followPageTopic(topic) {
	const bus = state.bus;
	if (!bus) return;
	const known = active.get(bus);
	if (known?.topics.get(topic) === null) return;
	if (!known && (typeof bus.followBatch !== 'function' || typeof bus.unfollow !== 'function')) return;
	const owner = known ?? own(bus, true);
	return follow(owner, [topic]).then(() => { if (!known) refresh(owner).catch(report); }, error => {
		// Without a running subscriber no bus delivers anything here. The start
		// of realtime() or the next stream follows the open topics.
		if (error?.code !== 'BUS_NOT_ACTIVE') {
			report(error);
			throw error;
		}
		if (owner.pagesOnly && active.get(bus) === owner) active.delete(bus);
	});
}

/** Forget a bus that the application wired itself and now takes away. @param {object} bus */
export function forgetPageTopics(bus) {
	if (active.get(bus)?.pagesOnly) stopWatcherSources(bus)?.catch(report);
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
	if (!owner || owner.pagesOnly) return;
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
					if (!watched(owner, source)) release(owner, source).catch(report);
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
