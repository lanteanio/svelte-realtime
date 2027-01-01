// @ts-check

export const SOURCE_GAP_EVENT = '__realtime.gap';

/** @param {any} value */
export function isPlainObject(value) {
	if (!value || typeof value !== 'object') return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/**
 * Whether an event is a notice that a source outside the server lost some. The
 * adapter marks complete notices itself and copies no such mark from the wire.
 * @param {any} envelope
 * @returns {boolean}
 */
export function isSourceGapNotice(envelope) {
	return envelope?.sourceGap === true && Object.hasOwn(envelope, 'sourceGap');
}

/** @param {string | null | undefined} topic @param {any} data */
export function isValidSourceGapPayload(topic, data) {
	if (typeof topic !== 'string' || topic === '' || topic.startsWith('__')) return false;
	if (!isPlainObject(data)) return false;
	if (!Object.hasOwn(data, 'source') || typeof data.source !== 'string' || !/\S/.test(data.source)) return false;
	if (Object.hasOwn(data, 'reason') && data.reason !== undefined && typeof data.reason !== 'string') return false;
	return true;
}
