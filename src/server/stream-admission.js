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

/** Count of live ctx entries currently holding recorded stream admissions. */
let _active = 0;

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
		_active++;
	}
	byOwner.set(owner, args);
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
	if (_active === 0) return false;
	const byOwner = _admissions.get(ctx);
	if (byOwner === undefined) return false;
	const recorded = byOwner.get(owner);
	if (recorded === undefined) return false;
	byOwner.delete(owner);
	if (byOwner.size === 0 && _admissions.delete(ctx)) _active--;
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
	if (_active > 0 && ctx !== null && typeof ctx === 'object' && _admissions.delete(ctx)) {
		_active--;
	}
}
