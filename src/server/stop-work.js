// @ts-check
import { emitOperationalEvent } from '../shared/diagnostic.js';
import { monotonicNow, setTimer } from '../shared/runtime.js';
import { _flushDeferredPublishes } from './publish-helpers.js';
import { _awaitedDerived, _countHeldEffects, _startHeldWork } from './reactive.js';
import { effectRegistry, webhookOutRegistry } from './state.js';
import { _awaitedJobs, _awaitedWrites, _beginStopRound, _endStopRound } from './work-lane.js';

/** How often a running stop looks again while work is left. */
const POLL_MS = 25;
/** As many rounds of held work as a reactive chain has hops. A loop through a debounce has no end. */
const MAX_ROUNDS = 9;

function* lanes() {
	for (const registry of [effectRegistry, webhookOutRegistry]) {
		for (const entry of registry.values()) if (entry.lane?.metered) yield entry.lane;
	}
}

/**
 * Finish what the handlers of a stopping server have left behind: send the
 * values that `publishThrottled` and `publishDebounced` hold, then wait for the
 * effect calls, webhook deliveries and replay writes that run or wait now and for
 * those that they cause. Events that other servers send meanwhile do not prolong
 * the wait.
 * @param {number} budgetMs
 * @returns {Promise<number>} how much of that work is left
 */
export async function _finishWork(budgetMs) {
	const start = monotonicNow();
	// A publish of this very turn reaches its lanes in the microtasks after it.
	for (let i = 0; i < 4; i++) await null;
	_beginStopRound(lanes());
	const busy = () => _awaitedJobs() !== 0 || _awaitedWrites() !== 0 || _awaitedDerived().length !== 0;
	const send = () => {
		const waits = _flushDeferredPublishes();
		return (budgetMs > 0 && _startHeldWork()) || waits;
	};
	let rounds = 1;
	let waiting = send() || busy();
	while (waiting) {
		const leftMs = budgetMs - (monotonicNow() - start);
		if (leftMs <= 0) break;
		// Once nothing runs, one timer turn lets publishes of the last call arrive.
		await new Promise((resolve) => setTimer(resolve, Math.min(busy() ? POLL_MS : 1, leftMs)));
		if (!busy()) waiting = send() && rounds++ < MAX_ROUNDS;
	}
	// Values that calls have held since the last round.
	_flushDeferredPublishes();
	for (let i = 0; i < 4; i++) await null;
	let left = _countHeldEffects();
	/** @type {Array<{ kind: string, path?: string, calls: number }>} */
	const unfinished = _awaitedDerived();
	const writes = _awaitedWrites();
	if (writes !== 0) unfinished.push({ kind: 'replay', calls: writes });
	unfinished.push(..._endStopRound());
	for (const work of unfinished) {
		left += work.calls;
		emitOperationalEvent({
			source: 'svelte-realtime', component: 'server.lifecycle', event: 'shutdown.work.unfinished',
			severity: 'warn', dataClass: 'operational',
			message: 'The server stops before all work that its handlers started has finished.',
			attributes: work
		});
	}
	return left;
}
