// @ts-check

const rawKey = (/** @type {string} */ name) => name;

// Keep the extensions client's key builder paired with its command client.
// Only Redis keys are namespaced, never the wire topics or hash fields.
// A raw client may already prefix its own commands.
/** @param {any} platform */
export function _roomRedis(platform) {
	const client = platform?.redis;
	if (!client) return null;
	return client.redis && typeof client.key === 'function'
		? { redis: client.redis, key: (/** @type {string} */ name) => client.key(name) }
		: { redis: client, key: rawKey };
}

// Owner and directory reads and writes must agree on whether to use the
// shared store or the local Map, even for partial Redis implementations.
/** @param {any} platform */
export function _roomHashStore(platform) {
	const store = _roomRedis(platform);
	const r = store?.redis;
	return r && typeof r.hincrby === 'function' && typeof r.hgetall === 'function'
		&& typeof r.hdel === 'function' && typeof r.hget === 'function' ? store : null;
}

export const _OWNER_KEY_PREFIX = '__live-room-owner:';
