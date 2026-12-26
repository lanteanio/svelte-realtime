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

/**
 * The code of a backend error, which carries no data: its `code`, or the first word of a Redis reply such as `OOM` or `READONLY`.
 * @param {any} error
 * @returns {string | undefined}
 */
function _reasonOf(error) {
	try {
		// The code of the wrapper says no more than the outcome does.
		if (error?.code === 'REPLAY_STORAGE_FAILED' && error.cause) error = error.cause;
		if (typeof error?.code === 'string' && /^\w{1,64}$/.test(error.code)) return error.code;
		if (error?.name === 'ReplyError') return /^[A-Z]{2,32}(?= )/.exec(error.message)?.[0];
	} catch { /* A driver's accessor must not hide the failure. */ }
}

/** @param {string} [outcome] @param {any} [error] what the buffer answered or threw */
export function _reportReplayFailure(outcome, error) {
	// Backend errors and wire topics can both contain tenant or application data.
	const known = outcome && _incompleteOutcomes.has(outcome) ? outcome : 'indeterminate';
	const reason = _reasonOf(error);
	emitOperationalEvent({
		source: 'svelte-realtime', component: 'server.replay', event: 'replay.publish.incomplete',
		severity: known === 'degraded' ? 'warn' : 'error', dataClass: 'operational',
		message: 'A replay publish reported incomplete storage, maintenance or live delivery.',
		attributes: reason === undefined ? { outcome: known } : { outcome: known, reason }
	});
}

/** @param {any} result */
function _reportIfIncomplete(result) {
	if (_incompleteOutcomes.has(result?.outcome)) _reportReplayFailure(result.outcome, result.error);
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
	if (typeof result.then === 'function') Promise.resolve(result).then(_reportIfIncomplete).catch(error => _reportReplayFailure(undefined, error));
	else _reportIfIncomplete(result);
}
