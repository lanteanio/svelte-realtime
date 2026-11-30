// @ts-check

/**
 * Admissions recorded by a `live.scoped` stream's access filter during one
 * subscribe, keyed by that subscribe's ctx and then by the scoped wrapper.
 * The loader call that follows takes its own entry and skips the repeat
 * predicate check. Dispatch drops whatever is left when the subscribe settles
 * (a channel, replay, delta or fromSeq answer never calls the loader), so a
 * record never outlives the call that made it.
 *
 * @type {WeakMap<object, Map<Function, any[]>>}
 */
const _admissions = new WeakMap();

/** Set once any scoped stream records, so other apps skip the cleanup. */
let _recorded = false;

/**
 * @param {object} ctx
 * @param {Function} owner The scoped wrapper whose predicate admitted
 * @param {any[]} args The stream args the predicate admitted
 */
export function _recordStreamAdmission(ctx, owner, args) {
	let byOwner = _admissions.get(ctx);
	if (byOwner === undefined) {
		byOwner = new Map();
		_admissions.set(ctx, byOwner);
	}
	byOwner.set(owner, args);
	_recorded = true;
}

/**
 * Take the admission `owner` recorded for `ctx`, if it was for exactly these
 * args (compared by identity). The record is removed either way, so a
 * mismatch or a second call checks the predicate again.
 *
 * @param {object} ctx
 * @param {Function} owner
 * @param {any[]} args
 * @returns {boolean}
 */
export function _takeStreamAdmission(ctx, owner, args) {
	if (!_recorded) return false;
	const byOwner = _admissions.get(ctx);
	if (byOwner === undefined) return false;
	const recorded = byOwner.get(owner);
	if (recorded === undefined) return false;
	byOwner.delete(owner);
	if (recorded.length !== args.length) return false;
	for (let i = 0; i < args.length; i++) {
		if (recorded[i] !== args[i]) return false;
	}
	return true;
}

/**
 * Drop every admission recorded for `ctx`. Called when a stream subscribe or
 * a server-side stream load settles, on every exit.
 *
 * @param {object} ctx
 */
export function _endStreamAdmissions(ctx) {
	if (_recorded && ctx !== null && typeof ctx === 'object') _admissions.delete(ctx);
}
