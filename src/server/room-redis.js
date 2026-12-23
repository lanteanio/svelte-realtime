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

let _warned = false;

// Rosters, owners and lobbies are shared when the client can run scripts in a
// pipeline, as every ioredis client can. Reads and writes have to agree on it.
/** @param {any} platform */
export function _roomStore(platform) {
	const store = _roomRedis(platform);
	if (!store) return null;
	const { redis } = store;
	if (typeof redis.eval === 'function' && typeof redis.pipeline === 'function' && typeof redis.hgetall === 'function') return store;
	if (!_warned) {
		_warned = true;
		console.warn(
			'[svelte-realtime] platform.redis cannot run scripts in a pipeline, so rooms are not shared between servers. Assign the extensions Redis client or an ioredis client.\n' +
			'  See: https://svti.me/presence'
		);
	}
	return null;
}

export const _PRESENCE_KEY_PREFIX = '__live-presence:';
export const _OWNER_KEY_PREFIX = '__live-room-owner:';
export const _ROOMS_KEY_PREFIX = '__live-rooms:';
