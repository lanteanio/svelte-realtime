// @ts-check

/**
 * Publishers remembered per cursor key, or per presence key and field. Every
 * reconnect of one identity publishes under a fresh publisher id, so a
 * long-lived entry accumulates them; only the most recently active can still
 * have a frame in flight, so the least recently active is forgotten first.
 */
export const _ORDER_MARKS_MAX = 4;

/**
 * Does a cursor / presence-field frame carry an ordering token? `_p` names the
 * publishing connection and `_n` counts that connection's publishes.
 * @param {any} data
 */
export function _isOrdered(data) {
	return typeof data._p === 'string' && typeof data._n === 'number';
}

/**
 * Admit an ordered frame unless its publisher has already delivered this
 * sequence or a later one, and record it as that publisher's newest. Frames
 * from different publishers are never ordered against each other: no clock is
 * shared between two connections, or between the replicas behind them, that
 * could decide it, so they apply in arrival order.
 * @param {Map<string, number>} marks
 * @param {any} data
 * @returns {boolean} false when the frame is superseded
 */
export function _admitOrdered(marks, data) {
	const p = data._p;
	const seen = marks.get(p);
	if (seen !== undefined) {
		if (data._n <= seen) return false;
		if (marks.size > 1) marks.delete(p);
	} else if (marks.size >= _ORDER_MARKS_MAX) {
		marks.delete(marks.keys().next().value);
	}
	marks.set(p, data._n);
	return true;
}
