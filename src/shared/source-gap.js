// @ts-check

export const SOURCE_GAP_EVENT = '__realtime.gap';

/** @param {any} value */
export function isPlainObject(value) {
	if (!value || typeof value !== 'object') return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/**
 * Validate whether a received topic envelope is a canonical external-source
 * gap notice.
 *
 * The adapter marks complete notices before projecting the wire frame.
 * Check the mark and the retained envelope fields.
 *
 * @param {any} envelope
 * @param {string | null | undefined} expectedTopic
 * @returns {boolean}
 */
export function isValidSourceGapNotice(envelope, expectedTopic) {
	if (!isPlainObject(envelope)) return false;
	if (!Object.hasOwn(envelope, 'sourceGap') || envelope.sourceGap !== true) return false;
	if (!Object.hasOwn(envelope, 'event') || envelope.event !== SOURCE_GAP_EVENT) return false;
	if (
		Object.hasOwn(envelope, 'type') ||
		Object.hasOwn(envelope, 'seq') ||
		Object.hasOwn(envelope, 'id') ||
		Object.hasOwn(envelope, 'epoch')
	) return false;
	if (Object.hasOwn(envelope, 'j')) {
		const j = envelope.j;
		if (j !== undefined && (typeof j !== 'number' || !Number.isFinite(j) || j < 0 || j > 60000)) return false;
	}
	if (!Object.hasOwn(envelope, 'topic') || envelope.topic !== expectedTopic) return false;
	if (!Object.hasOwn(envelope, 'data')) return false;
	return isValidSourceGapPayload(expectedTopic, envelope.data);
}

/** @param {string | null | undefined} topic @param {any} data */
export function isValidSourceGapPayload(topic, data) {
	if (typeof topic !== 'string' || topic === '' || topic.startsWith('__')) return false;
	if (!isPlainObject(data)) return false;
	if (!Object.hasOwn(data, 'source') || typeof data.source !== 'string' || !/\S/.test(data.source)) return false;
	if (Object.hasOwn(data, 'reason') && data.reason !== undefined && typeof data.reason !== 'string') return false;
	return true;
}
