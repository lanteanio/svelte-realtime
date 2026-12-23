// @ts-check
// What a replay buffer answered, and the marker of a platform whose own
// publish asks the buffer. Imports no publish code, so both sides can use it.
import { emitOperationalEvent } from '../shared/diagnostic.js';

/**
 * Public well-known marker: a user-managed platform proxy that already
 * routes replay-eligible publishes through `platform.replay.publish(...)`
 * itself can opt out of the framework's auto-routing by setting this
 * symbol-keyed property to `true`. Without the marker, the framework's
 * `_publish` would call `platform.replay.publish(platform, ...)`, which
 * internally calls `platform.publish(topic, event, data)` -- the user
 * proxy's intercept would then call `replay.publish(target, ...)` again,
 * doubling the Redis write. The marker lets the framework defer to the
 * user proxy in that case.
 *
 * Most users should drop their bespoke `wrapWithReplay` proxy and let the
 * framework own routing; the marker is a back-compat escape hatch.
 */
export const WRAPPED_FOR_REPLAY = Symbol.for('svelte-realtime.wrapped-for-replay');

export const _incompleteOutcomes = new Set(['storage-rejected', 'degraded', 'retention-failed', 'fanout-failed', 'indeterminate']);

/** @param {string} [outcome] */
export function _reportReplayFailure(outcome) {
	// Backend errors and wire topics can both contain tenant or application data.
	const known = outcome && _incompleteOutcomes.has(outcome) ? outcome : 'indeterminate';
	emitOperationalEvent({
		source: 'svelte-realtime', component: 'server.replay', event: 'replay.publish.incomplete',
		severity: known === 'degraded' ? 'warn' : 'error', dataClass: 'operational',
		message: 'A replay publish reported incomplete storage, maintenance or live delivery.',
		attributes: { outcome: known }
	});
}

/** @param {any} result */
function _reportIfIncomplete(result) {
	if (_incompleteOutcomes.has(result?.outcome)) _reportReplayFailure(result.outcome);
}

/**
 * Observe what a marked wrapper's own publish returned. Its caller rarely
 * waits for the buffer, so a rejection would otherwise end the process and a
 * failed write would go unnoticed. A boolean says nothing about storage.
 * @param {any} platform
 * @param {any} result an object, from `platform.publish`
 */
export function _observeWrapperPublish(platform, result) {
	if (!platform[WRAPPED_FOR_REPLAY]) return;
	if (typeof result.then === 'function') Promise.resolve(result).then(_reportIfIncomplete).catch(() => _reportReplayFailure());
	else _reportIfIncomplete(result);
}
