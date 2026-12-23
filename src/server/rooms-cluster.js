// @ts-check
import { _roomStore } from './room-redis.js';
import { _readRoom, _registerRoomSurfaces } from './room-instances.js';

/**
 * Cluster-shared roster for `live.room` enumeration (`<export>.rooms()`). Used
 * when `platform.redis` is wired by the host app (extensions client or raw
 * ioredis-shaped client). Falls back to the in-process
 * registry in `room.js` when absent, preserving zero-config dev behavior.
 *
 * Storage layout (one Redis HASH per enumerable room export):
 *   key:    `__live-rooms:{enumId}`   (enumId = the export's stable module path)
 *   fields: 'c:{topic}' -> integer (cluster-wide subscriber count for the room)
 *           'm:{topic}' -> JSON `{ args, meta }` (the room's card, captured once)
 *   and the bookkeeping room-membership-script.js describes.
 *
 * room.js submits the number of sockets each server has in a room through
 * room-instances.js. The server whose write takes the count from 0 to 1 opens
 * the room ('created', its card stands), the one whose write takes it to 0
 * closes it ('deleted'), every other write reports the new count ('updated').
 */

// The enumeration pub/sub channel is `_ENUM_TOPIC_PREFIX + enumId`. Both the
// adapter wire-topic gate and the cluster bus envelope validator cap a topic at
// 256 chars (svelte-adapter-uws isValidWireTopic / extensions bus-validate
// isValidBusTopic), so an over-long id would make the bus SILENTLY drop the
// cross-instance deltas. `_stableEnumId` keeps the id under that budget.
//
// Under multi-tenancy the delta channel is additionally prefixed to
// `@t/<tenantId>/rooms-enum:<enumId>`. A near-budget enum id plus the tenant
// prefix can exceed the 256-char cap and lose that ONE tenant's own cross-instance
// deltas (its `.list()` still works - the Redis roster key has no cap). That is the
// same length budget every tenant-scoped wire topic shares (app data topics are not
// length-capped either); the tenant id cap is the framework's headroom contribution.
// This budget stays unconditional (no tenant reservation) so the single-tenant enum
// id - and its wire topic and Redis roster key - is byte-identical to pre-tenancy.
export const _ENUM_TOPIC_PREFIX = 'rooms-enum:';
const _ENUM_ID_MAX = 256 - _ENUM_TOPIC_PREFIX.length;

// FNV-1a (32-bit), kept in 32-bit unsigned space via Math.imul + >>> 0 so the
// result is identical across engines (every replica must agree), base36 encoded.
function _hash36(s) {
	let h = 2166136261;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return (h >>> 0).toString(36);
}

/**
 * A cluster-stable, bus-safe enumeration id derived from an export's module path
 * (`rel/name`). The path is used verbatim in every realistic case, so the Redis
 * roster key and the pub/sub topic stay human-readable in logs and redis-cli. A
 * pathologically long path - one that would push the `rooms-enum:` topic past the
 * 256-char cap and make the cluster bus silently drop its deltas - is truncated
 * with a deterministic hash suffix: every replica derives the SAME id (so they
 * still agree), the prefix keeps it legible, and the suffix keeps two long paths
 * that share a prefix from colliding.
 *
 * @param {string} path
 * @returns {string}
 */
export function _stableEnumId(path) {
	const id = typeof path === 'string' ? path : String(path);
	if (id.length <= _ENUM_ID_MAX) return id;
	const suffix = '-' + _hash36(id);
	return id.slice(0, _ENUM_ID_MAX - suffix.length) + suffix;
}

/**
 * Return the cluster-wide active-rooms snapshot together with whether the
 * Redis read failed (so stream loaders can keep existing client state and
 * retry on recovery instead of serving an empty list as authoritative).
 *
 * @param {any} platform
 * @param {string} enumId
 * @param {import('./room-instances.js').RoomView} [view]
 * @returns {Promise<{ list: Array<{ topic: string, args: any[], count: number, meta: any }> | null, version: number, failed: boolean }>}
 */
export async function _clusterRoomsRead(platform, enumId, view) {
	if (!_roomStore(platform)) return { list: null, version: 0, failed: false };
	try {
		const all = await _readRoom(platform, 'rooms', enumId, async (redis, hash) => {
			const value = await redis.hgetall(hash);
			return { index: value['@'], changes: value['+'], value: value['#'] ? value : {} };
		}, view);
		const list = [];
		for (const field of Object.keys(all)) {
			if (!field.startsWith('c:')) continue;
			const topic = field.slice(2);
			const count = parseInt(all[field], 10);
			const raw = all['m:' + topic];
			if (!(count > 0) || !raw) continue;
			try {
				const card = JSON.parse(raw);
				list.push({ topic, args: Array.isArray(card.args) ? card.args : [], count, meta: card.meta });
			} catch { /* skip corrupt card */ }
		}
		return { list, version: Number(all['#']) || 0, failed: false };
	} catch {
		return { list: [], version: 0, failed: true };
	}
}

/**
 * Return the cluster-wide active-rooms snapshot for an export as
 * `[{ topic, args, count, meta }, ...]`. Returns null when platform.redis is
 * missing (the caller then returns the in-memory registry snapshot).
 *
 * @param {any} platform
 * @param {string} enumId
 * @returns {Promise<Array<{ topic: string, args: any[], count: number, meta: any }> | null>}
 */
export async function _clusterRoomsList(platform, enumId) {
	return (await _clusterRoomsRead(platform, enumId)).list;
}

_registerRoomSurfaces({
	readRooms: async (/** @type {any} */ platform, /** @type {string} */ enumId) => {
		const { list, version, failed } = await _clusterRoomsRead(platform, enumId);
		return { value: list ?? [], version, failed };
	}
});
