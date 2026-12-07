// @ts-check

export const SOURCE_GAP_EVENT = '__realtime.gap';

/** @param {any} value */
function isPlainObject(value) {
	if (!value || typeof value !== 'object') return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/**
 * Validate whether a received topic envelope is a canonical external-source
 * gap notice.
 *
 * When `requireAdapterMark` is true (`adapterClient.features?.sourceGap === true`),
 * the adapter validated the raw JSON wire frame before dropping wire metadata
 * (`type`, `id`, non-numeric `seq`/`j`, `epoch`, binary origin) and marked
 * valid notices with `envelope.sourceGap === true`. We still verify retained
 * fields defensively.
 *
 * When `requireAdapterMark` is false (older adapter clients without
 * `features.sourceGap`), validate every field retained on the projected
 * envelope so legitimate notices continue recovering streams while sequenced
 * game/replay frames, malformed payloads, invalid jitter bounds, and system
 * topics are rejected and left on the ordinary application path.
 *
 * @param {any} envelope
 * @param {string | null | undefined} expectedTopic
 * @param {boolean} [requireAdapterMark]
 * @returns {boolean}
 */
export function isValidSourceGapNotice(envelope, expectedTopic, requireAdapterMark = false) {
	if (!isPlainObject(envelope)) return false;
	if (requireAdapterMark && (!Object.hasOwn(envelope, 'sourceGap') || envelope.sourceGap !== true)) return false;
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
	if (typeof expectedTopic !== 'string' || expectedTopic === '' || expectedTopic.startsWith('__')) return false;
	if (!Object.hasOwn(envelope, 'topic') || envelope.topic !== expectedTopic) return false;
	if (!Object.hasOwn(envelope, 'data')) return false;
	const data = envelope.data;
	if (!isPlainObject(data)) return false;
	if (!Object.hasOwn(data, 'source') || typeof data.source !== 'string' || !/\S/.test(data.source)) return false;
	if (Object.hasOwn(data, 'reason') && data.reason !== undefined && typeof data.reason !== 'string') return false;
	return true;
}
