// @ts-check
import { _roomStore } from './room-redis.js';
import { reportUnsharedState } from './deployment-error.js';
import { _platformPublish, UNSEQUENCED } from './publish-helpers.js';
import { live, realtime } from '../server.js';
import { wallEpoch, setTimer, clearTimer } from '../shared/runtime.js';
import { _runGuard } from './dispatch.js';
import { LiveError } from './live-error.js';
import { REALTIME_ERROR_IDS, realtimeErrorMessage } from '../error-registry.js';
import { emitRuntimeFailure } from './runtime-failure.js';
import { _validSegmentRe } from './validate.js';
import { _IS_DEV } from './env.js';
import { state, _presenceRef, _topicWsCounts } from './state.js';
import { _clusterPresenceAcquire, _clusterPresenceReplace, _rosterRow, _removeCursorIfDeparted, _retireCursorPublisher, _clusterPresenceRelease, _clusterPresenceRead, _presenceRosterEntry, _retirePresenceRef, _isImmediatePresenceClose } from './presence.js';
import { _clusterRoomsRead, _stableEnumId, _ENUM_TOPIC_PREFIX } from './rooms-cluster.js';
import { _resolveHistoryConfig, _createHistoryStore, _freezeSnapshot } from './history-compensation.js';
import { _getSurfaceIdentityKey } from './identity.js';
import { _tenantTopic, _resolveSurfaceTopic, _stripSurfaceTopic, _tenantKey, _TENANT_TOPIC_NS, _SHARED_TOPIC_NS, _sharedTopic, _validateScope } from './tenant.js';
import { _registerEnumGate, _filterEnumSnapshot } from './rooms-gate.js';
import { ORDERED } from './worker-sequence.js';
import { _ownerOnJoin, _ownerOnLeave, _ownerTransfer, _ownerGet, _ownerRead, _ownerEmit, _ownerClaimResolve, _ownerClaimAwait, _presenceClaimResolve, _presenceClaimAwait, _claimBarriersClear } from './room-owner.js';
import {
	_setMembership, _platformRoot, _watchRoom, _versioned,
	_isRoomInstanceShuttingDown, _markDegradedSnapshot, _reloadLater
} from './room-instances.js';
import { _endStay, _addHeld, _releaseEnded } from './member-fields.js';
import { _withReplayTopic } from './replay-routing.js';
import { _findUnserializableLocation } from './response-serialize.js';
import { _bindAlarmCtx } from './alarm.js';
import { _assertPlainOption, _plainValue } from './plain-value.js';
import { _assertMergeStrategy, _assertRpcWrapperTarget, _assertStreamLoaderTransport } from './stream-declaration.js';

// Reserve optional surfaces too, so enabling one cannot change an action's meaning.
const _NAMESPACE_MEMBERS = new Set(['data', 'presence', 'cursors', 'owner', 'rooms']);

/** @param {any} ctx @param {string} topic @param {Parameters<typeof _ownerEmit>[2]} change
 * @param {Parameters<typeof _ownerEmit>[3]} [publishWire] */
function _publishOwnerChange(ctx, topic, change, publishWire = ctx._publishWire) {
	if (ctx.platform?.replay) _withReplayTopic(topic + ':owner', () => _ownerEmit(topic, ctx.tenantId, change, publishWire, ctx.platform));
	else _ownerEmit(topic, ctx.tenantId, change, publishWire, ctx.platform);
}

import { topicSuffix } from './topic-input.js';
import { _checkOptionNames } from './option-names.js';

const _reportLocalLists = () => reportUnsharedState('room-lists',
	'Each worker keeps its own list of room members and open rooms. A page starts with the list of its own worker, and somebody who reloads or closes one of two tabs can disappear from the lists of all pages while still in the room. ' +
	'Set platform.redis = createRedisClient(...) from svelte-adapter-uws-extensions/redis, or run one I/O worker.');

// A room publishes its own streams on its topic plus one of these endings. A
// room whose topic ends in one would share that topic with a stream of another
// room, and its guard would be asked in place of the other room's guard.
const _ROOM_STREAM_ENDINGS = [':presence', ':owner', ':cursors', ':reactions'];

/** @param {unknown} topic */
function _assertRoomTopic(topic) {
	if (typeof topic !== 'string') return;
	for (const ending of _ROOM_STREAM_ENDINGS) {
		if (topic.endsWith(ending)) {
			throw new LiveError('INVALID_TOPIC', "A room topic cannot end in ':presence', ':owner', ':cursors' or ':reactions'. These endings name the streams of a room. To keep such an id, put it elsewhere in the topic, for example 'board:' + id + ':room'.");
		}
	}
}

// Seam: the shared topic-fn resolver (_callTopicFn) and the rollback marker
// set (_rollingBack) stay in server.js - the staying stream-subscribe rollback
// path writes _rollingBack and the room onUnsubscribe reads it. Set at init
// (mirrors installSmooth).
let _callTopicFn, _isRollingBack;
let _leadingScopedLoaderChecks, _scopedStreamFilter, _copyLoaderGate, _assertGateRoute, _hasNestedStream, _nestedStreamError;
export function installRoom(seams) {
	_callTopicFn = seams.callTopicFn;
	_isRollingBack = seams.isRollingBack;
	_leadingScopedLoaderChecks = seams.leadingScopedLoaderChecks;
	_scopedStreamFilter = seams.scopedStreamFilter;
	_copyLoaderGate = seams.copyLoaderGate;
	_assertGateRoute = seams.assertGateRoute;
	_hasNestedStream = seams.hasNestedStream;
	_nestedStreamError = seams.nestedStreamError;
}

/**
 * Create a collaborative room that bundles data stream, presence, cursors, and room-scoped RPC.
 *
 * @param {{ topic: (ctx: any, ...args: any[]) => string, init: (ctx: any, ...args: any[]) => Promise<any>, presence?: (ctx: any) => any, cursors?: boolean | { throttle?: number }, actions?: Record<string, Function>, guard?: Function, onJoin?: Function, onLeave?: Function, merge?: string, key?: string }} config
 * @returns {any}
 */

// Per-export enumeration topic counter. It seeds a unique default id before the
// registry binds the stable one: `__setEnumId` (called from the registration
// path with the export's module path) swaps in a cluster-stable id so two
// replicas of one export agree on both the pub/sub topic and the Redis roster
// key. The client always reaches the stream through the generated path, never
// the raw string, so the default counter is invisible to apps.
let _roomsEnumSeq = 0;

export const _roomRegister = function room(config) {
	_checkOptionNames('live.room', config);
	const {
		topic: topicFn,
		init: initFn,
		presence: presenceFn,
		cursors: cursorConfig,
		actions,
		guard: guardFn,
		onJoin,
		onLeave,
		merge: mergeMode = 'crud',
		key: keyField = 'id',
		meta: metaFn,
		enumerable: enumerableFlag,
		owner: ownerFlag,
		ownerOnly,
		onOwnerChange,
		alarm: alarmCfg,
		scope: rawScope
	} = config;
	_assertMergeStrategy(mergeMode, 'live.room');
	const scope = _validateScope(rawScope);
	const isShared = scope === 'shared';

	if (actions) {
		for (const action of Object.keys(actions)) {
			if (_NAMESPACE_MEMBERS.has(action)) {
				throw new Error(
					`[svelte-realtime] live.room() action '${action}' has the name of a member the generated client namespace already provides. Rename the action.\n  See: https://svti.me/rooms`
				);
			}
		}
	}
	const actionEntries = actions ? Object.entries(actions) : [];
	for (const [action, fn] of actionEntries) {
		if (_validSegmentRe.test(action)) {
			_assertRpcWrapperTarget('live.room() action ' + JSON.stringify(action), fn);
			if (typeof fn === 'function') _assertGateRoute(fn);
		}
	}

	if (alarmCfg !== undefined) {
		if (typeof alarmCfg !== 'object' || alarmCfg === null || typeof alarmCfg.onAlarm !== 'function') {
			throw new Error('[svelte-realtime] live.room() alarm must be an object { onAlarm: (ctx) => {...} } - the handler that runs when ctx.setAlarm fires.');
		}
		if (alarmCfg.misfireMs !== undefined && (typeof alarmCfg.misfireMs !== 'number' || !Number.isFinite(alarmCfg.misfireMs) || alarmCfg.misfireMs < 0)) {
			throw new Error('[svelte-realtime] live.room() alarm.misfireMs must be a non-negative finite number (ms of tolerated lateness before a fire is skipped).');
		}
	}

	// Room enumeration (opt-in: a `meta` function or `enumerable`). When on, a
	// per-export registry tracks which of this room's topics currently have
	// subscribers (and how many), so `game.rooms()` can render a live lobby
	// browser. Off by default - a room without it installs no registry hooks and
	// no enumeration stream, so it is byte-identical to before.
	//
	// `enumerable` also accepts a predicate `(ctx, room) => boolean` that makes
	// visibility per-caller: it runs with the requesting connection's ctx
	// against each room - in the snapshot and, via the enumeration gate, on
	// every live delta per subscriber - and a room it denies never reaches that
	// caller's wire (no existence, no count, no meta).
	if (metaFn !== undefined && typeof metaFn !== 'function') {
		throw new Error('[svelte-realtime] live.room() meta must be a function (args) => ({ ... })\n  See: https://svti.me/rooms');
	}
	_assertPlainOption(metaFn, 'live.room: meta', 'Build it from the arguments of the room.');
	_assertPlainOption(presenceFn, 'live.room: presence', 'Look the value up in the upgrade hook and keep it in ctx.user.');
	if (enumerableFlag !== undefined && typeof enumerableFlag !== 'boolean' && typeof enumerableFlag !== 'function') {
		throw new Error('[svelte-realtime] live.room() enumerable must be true, false, or a predicate (ctx, room) => boolean\n  See: https://svti.me/rooms');
	}
	const isEnumerable = enumerableFlag === true || typeof enumerableFlag === 'function' || typeof metaFn === 'function';
	const listPredicate = typeof enumerableFlag === 'function' ? enumerableFlag : null;

	// Room ownership (opt-in: `owner: true`). The first member to join a room
	// holds the owner role; when the owner leaves (after the presence grace
	// window) the role passes deterministically to the longest-joined remaining
	// member; an emptied room clears it. The handoff is observable on the
	// room's `:owner` sub-stream and via the onOwnerChange hook, which fires
	// exactly once cluster-wide (on the replica that performed the change).
	// Off by default - a room without it installs no owner bookkeeping.
	if (ownerFlag !== undefined && typeof ownerFlag !== 'boolean') {
		throw new Error('[svelte-realtime] live.room() owner must be true or false\n  See: https://svti.me/rooms');
	}
	const ownerEnabled = ownerFlag === true;
	if (onOwnerChange !== undefined && typeof onOwnerChange !== 'function') {
		throw new Error('[svelte-realtime] live.room() onOwnerChange must be a function (change) => void\n  See: https://svti.me/rooms');
	}
	if (onOwnerChange && !ownerEnabled) {
		throw new Error('[svelte-realtime] live.room() onOwnerChange requires owner: true - without owner tracking the hook would never fire.\n  See: https://svti.me/rooms');
	}
	/** @type {Set<string> | null} */
	let ownerGatedActions = null;
	if (ownerOnly !== undefined) {
		if (!ownerEnabled) {
			throw new Error('[svelte-realtime] live.room() ownerOnly requires owner: true\n  See: https://svti.me/rooms');
		}
		if (!Array.isArray(ownerOnly) || ownerOnly.some((n) => typeof n !== 'string')) {
			throw new Error('[svelte-realtime] live.room() ownerOnly must be an array of action names\n  See: https://svti.me/rooms');
		}
		if (!config.actions) {
			throw new Error('[svelte-realtime] live.room() ownerOnly requires actions\n  See: https://svti.me/rooms');
		}
		for (const n of ownerOnly) {
			if (typeof config.actions[n] !== 'function') {
				throw new Error(`[svelte-realtime] live.room() ownerOnly names unknown action '${n}' - a typo here would silently leave the action ungated.\n  See: https://svti.me/rooms`);
			}
		}
		ownerGatedActions = new Set(ownerOnly);
	}

	// Number of room-identifying args the topic function expects (excluding ctx).
	// Used by room actions to separate room args from action-specific payload.
	let _roomArgCount = Math.max(0, topicFn.length - 1);
	if (config.topicArgs !== undefined) {
		if (!Number.isInteger(config.topicArgs) || config.topicArgs < 0) {
			throw new Error(`[svelte-realtime] live.room() topicArgs must be a non-negative integer, got ${config.topicArgs}\n  See: https://svti.me/rooms`);
		}
		_roomArgCount = config.topicArgs;
	} else if (actions) {
		throw new Error(
			`[svelte-realtime] live.room() with actions requires 'topicArgs'. ` +
			`Set topicArgs to the number of room-identifying args (excluding ctx).\n  See: https://svti.me/rooms`
		);
	}

	// Action history for lag compensation. Opt-in: without a `history` config
	// the action wrapper below is unchanged and ctx.compensate stays the
	// loud-error default. Recording only ever happens on action execution, so
	// history on a room with no actions is dead config and rejected here.
	const historyCfg = config.history !== undefined ? _resolveHistoryConfig(config.history) : null;
	if (historyCfg && !actions) {
		throw new Error(
			`[svelte-realtime] live.room() history requires actions - snapshots are recorded after each action, so a room with no actions would never record.\n  See: https://svti.me/rooms`
		);
	}
	const historyStore = historyCfg ? _createHistoryStore(historyCfg) : null;
	let _captureWarned = false;

	/**
	 * The live ctx.compensate for this room's actions: clamp the
	 * client-stamped command time against the ring and hand the eval function
	 * the matching snapshot. Client-stamped time is trusted only inside the
	 * window the server itself recorded; everything else fails safe to
	 * current state. The eval function is ordinary action code - publishes
	 * inside it are immediate, exactly like publishes anywhere else in an
	 * action (interposing a queue on the shared ctx.publish slot would
	 * corrupt delivery under concurrent compensate calls on one ctx).
	 *
	 * @param {string} roomTopic
	 * @param {any} ctx
	 * @param {any[]} roomArgs
	 * @param {number | null | undefined} commandTime
	 * @param {(state: any, meta: { time: number, age: number, fallback: boolean }) => any} evalFn
	 * @param {{ tolerance?: number } | undefined} options
	 */
	async function _runCompensate(roomTopic, ctx, roomArgs, commandTime, evalFn, options) {
		if (typeof evalFn !== 'function') {
			throw new LiveError('VALIDATION', 'ctx.compensate requires an eval function: ctx.compensate(commandTime, (state, meta) => ...)');
		}
		const tolerance = options && typeof options.tolerance === 'number' && options.tolerance > 0 ? options.tolerance : 0;
		const t = wallEpoch();
		let entry = null;
		let fallback = false;
		if (ctx._compensateDepth > 0) {
			// A compensate already in flight on this ctx - nested inside an
			// eval function, or concurrent within one action: no nested
			// rewind, evaluate against current state.
			fallback = true;
		} else if (typeof commandTime === 'number' && Number.isFinite(commandTime) && t - commandTime > tolerance) {
			entry = /** @type {NonNullable<typeof historyStore>} */ (historyStore).lookup(roomTopic, commandTime, t);
			// A rewind the ring cannot serve (empty, or older than the age
			// window) evaluates against current state - never the oldest
			// marker, or stale commands would hit ancient positions.
			if (entry === null) fallback = true;
		}
		let state;
		let meta;
		if (entry !== null) {
			state = entry.state;
			meta = { time: entry.time, age: t - entry.time, fallback: false };
		} else {
			// Fresh capture: no/invalid command time, within tolerance, or a
			// rewind that fell back. A throw here propagates - the app's own
			// capture is the state source and must be loud when broken.
			state = _freezeSnapshot(/** @type {NonNullable<typeof historyCfg>} */ (historyCfg).capture(...roomArgs));
			meta = { time: t, age: 0, fallback };
		}
		// A depth counter, not a boolean: increment/decrement commutes, so
		// the guard survives any interleaving - sibling nested calls, and
		// concurrent compensates whose evals resolve out of order (a saved
		// boolean restored out of order would leak the in-flight flag).
		ctx._compensateDepth++;
		try {
			return await evalFn(state, meta);
		} finally {
			ctx._compensateDepth--;
		}
	}

	const roomExport = {};
	// Release only the ref this socket actually acquired. A refused join may
	// remain subscribed, and an erased identity may later have a different ref.
	const socketMembers = new WeakMap();
	const subscriptionMembers = new WeakMap();
	const beginMember = (ctx, topic) => {
		if (!ctx.ws) return;
		let members = socketMembers.get(ctx.ws);
		if (!members) { members = new Map(); socketMembers.set(ctx.ws, members); }
		// Nearly always one, and a Set for it would take 150 bytes.
		const slots = members.get(topic), slot = { ref: null };
		if (!slots) members.set(topic, slot);
		else if (slots instanceof Set) slots.add(slot);
		else members.set(topic, new Set([slots, slot]));
		subscriptionMembers.set(ctx, slot);
	};
	const rememberMember = (ctx, member) => {
		const slot = subscriptionMembers.get(ctx);
		if (slot) slot.ref = member;
	};

	// Enumeration registry: which of this room's topics currently have
	// subscribers, with a subscriber count and the `meta` captured at the moment
	// the topic gained its first subscriber. Keyed by the logical data topic and
	// PARTITIONED BY TENANT, so one tenant's lobby snapshot can never enumerate
	// another tenant's rooms (the in-memory mirror of the per-tenant Redis roster
	// key). The null-tenant partition is the original single Map - byte-identical
	// behavior with no tenant resolver configured. This is the single-replica path
	// (no `platform.redis`): the snapshot is `Array.from(<partition>.values())`.
	// When `platform.redis` is wired the hooks route through the shared Redis
	// roster instead (see rooms-cluster.js) so the count and snapshot span the
	// whole cluster; these Maps are then unused.
	const roomsIndexByTenant = new Map();
	/** Per-platform-root socket dedup for `rooms()` counts so stream reloads on an open socket never double-count. */
	/** @type {WeakMap<object, Map<string, { sockets: Map<any, number>, wsless: number, card?: string }>>} */
	const enumCountsByPlatform = new WeakMap();
	/** @type {Map<string, { sockets: Map<any, number>, wsless: number, card?: string }>} */
	const enumCountsDefault = new Map();
	const _enumCountsFor = (platform) => {
		const root = _platformRoot(platform);
		if (!root) return enumCountsDefault;
		let m = enumCountsByPlatform.get(root);
		if (!m) { m = new Map(); enumCountsByPlatform.set(root, m); }
		return m;
	};
	const _roomsIndexFor = (tenantId) => {
		const key = isShared ? _SHARED_TOPIC_NS : (tenantId || '');
		let idx = roomsIndexByTenant.get(key);
		if (!idx) { idx = new Map(); roomsIndexByTenant.set(key, idx); }
		return idx;
	};
	const _enumRosterId = (tenantId) => (isShared ? _SHARED_TOPIC_NS + enumId : _tenantKey(tenantId, enumId));
	const _enumChannel = (tenantId) => (isShared ? _sharedTopic(enumTopic) : _tenantTopic(tenantId, enumTopic));
	// `enumId` is the stable per-export identity (the Redis roster key); `enumTopic`
	// is the pub/sub channel the deltas ride and clients subscribe to. Both default
	// to a process-local id and are re-bound by `__setEnumId` at registration so
	// every replica of one export agrees. `let`, because the publish closures and
	// the stream's topic must both follow the re-bind.
	let enumId = 'rooms:' + ++_roomsEnumSeq;
	let enumTopic = _ENUM_TOPIC_PREFIX + enumId;

	// Resolve meta once, when a room opens. A throwing meta never blocks the room
	// (the entry still appears, with empty meta); a frozen copy keeps a later
	// reader from mutating the registry through the snapshot.
	const _roomMeta = (args) => {
		if (typeof metaFn !== 'function') return undefined;
		try {
			const m = _plainValue(metaFn(...args), 'live.room: meta');
			return m && typeof m === 'object' ? Object.freeze({ ...m }) : m;
		} catch {
			return {};
		}
	};
	// The number of sockets this server has in the room. Redis adds the numbers
	// of all servers up and tells whether the room has just opened or closed.
	const _writeDirectory = (ctx, rosterId, dataTopic, channel, tracker, args) => {
		// Every server sends the card of the room with its first socket. The one
		// that opened the room stands.
		tracker.card ??= args && _roomCard(args);
		return _setMembership(ctx.platform, 'rooms', rosterId, dataTopic, tracker.sockets.size + tracker.wsless, {
			data: tracker.card, channel, hasPredicate: Boolean(listPredicate),
			announce: ([count, status, raw, version]) => {
				if (!count) {
					ctx._publishWire(channel, 'deleted', _versioned(ctx.platform, { topic: dataTopic }, version), UNSEQUENCED);
					return;
				}
				let card = {};
				try { card = JSON.parse(raw); } catch { /* a damaged card leaves the count */ }
				ctx._publishWire(channel, status === 'first' ? 'created' : 'updated', _versioned(ctx.platform, {
					topic: dataTopic, args: Array.isArray(card.args) ? card.args : [], count, meta: card.meta
				}, version), UNSEQUENCED);
			}
		});
	};
	const _roomCard = (args) => {
		try { return JSON.stringify({ args, meta: _roomMeta(args) }); }
		catch { return '{"args":[]}'; }
	};
	// First subscriber opens the room (created); later subscribers bump the count
	// (updated). `args` is the room-identifying args of the topic, forwarded by
	// the stream subscribe path as the hook's 3rd argument. With `platform.redis`
	// the count and the open/close decision are cluster-wide (the shared roster);
	// without it the closure-local per-tenant registry keeps the original single-
	// replica behavior, byte-identical. `meta(args)` runs once per open there, and
	// once on every server that gets a first subscriber with the shared roster.
	const _enumOnSub = async (ctx, topic, args) => {
		const safeArgs = Array.isArray(args) ? args.slice() : [];
		// The hook receives the WIRE data topic (the dispatch chokepoint prefixed it
		// under a tenant). The roster field, the in-memory key, and the delta payload
		// all use the LOGICAL data topic so the snapshot the app sees matches the
		// single-tenant shape; isolation comes from a tenant-scoped roster identity
		// (the Redis hash key / the in-memory partition) and a tenant-scoped delta
		// channel, so two tenants on the same export can never share a count or see
		// each other's rooms. All three reduce to the originals when there is no
		// tenant. `_publishWire` is the raw, non-prefixing publish: the channel is
		// already the wire topic here, so it must not be prefixed a second time.
		const dataTopic = _stripSurfaceTopic(scope, ctx.tenantId, topic);
		const rosterId = _enumRosterId(ctx.tenantId);
		const channel = _enumChannel(ctx.tenantId);
		const countsMap = _enumCountsFor(ctx?.platform);
		const countKey = (isShared ? _SHARED_TOPIC_NS : (ctx.tenantId || '')) + '\0' + dataTopic;
		let tracker = countsMap.get(countKey);
		if (!tracker) { tracker = { sockets: new Map(), wsless: 0, card: undefined }; countsMap.set(countKey, tracker); }
		if (ctx.ws) {
			const prev = tracker.sockets.get(ctx.ws) || 0;
			tracker.sockets.set(ctx.ws, prev + 1);
			// Stream reloads on an already-subscribed socket re-run __onSubscribe
			// while holding the same connection; keep one room-count per socket.
			if (prev > 0) return;
		} else {
			tracker.wsless++;
		}
		// A per-caller predicate gates the channel BEFORE this delta is
		// published, so the origin instance can never broadcast it raw - even
		// when no local lobby viewer has registered the gate via subscribe.
		if (listPredicate) _registerEnumGate(channel, listPredicate);
		if (_roomStore(ctx.platform)) return _writeDirectory(ctx, rosterId, dataTopic, channel, tracker, safeArgs);
		_reportLocalLists();
		const idx = _roomsIndexFor(ctx.tenantId);
		let entry = idx.get(dataTopic);
		if (entry === undefined) {
			entry = { topic: dataTopic, args: safeArgs, count: 1, meta: _roomMeta(safeArgs) };
			idx.set(dataTopic, entry);
			// Publish a snapshot copy, not the live entry - the registry mutates
			// `count` in place, so a delta must capture its value at this moment.
			ctx._publishWire(channel, 'created', { ...entry }, UNSEQUENCED);
		} else {
			entry.count++;
			ctx._publishWire(channel, 'updated', { ...entry }, UNSEQUENCED);
		}
	};
	// The last subscriber to leave closes the room (deleted); otherwise the count
	// drops. On the cluster path the count is the shared running total and isLast
	// is the cluster-wide 1->0; on the single-replica path it drops to the
	// authoritative remaining count the unsubscribe hook supplies.
	const _enumOnUnsub = async (ctx, topic, remainingSubscribers) => {
		// Same tenant scoping as the subscribe path: the disconnect/unsubscribe ctx
		// carries the connection's tenant so the release decrements the SAME roster
		// the acquire bumped and the delta rides the SAME prefixed channel the
		// lobby subscribed to. (server.js builds the unsub/close ctx with tenantId
		// and _publishWire for exactly this.)
		const dataTopic = _stripSurfaceTopic(scope, ctx.tenantId, topic);
		const rosterId = _enumRosterId(ctx.tenantId);
		const channel = _enumChannel(ctx.tenantId);
		const countsMap = _enumCountsFor(ctx?.platform);
		const countKey = (isShared ? _SHARED_TOPIC_NS : (ctx.tenantId || '')) + '\0' + dataTopic;
		const tracker = countsMap.get(countKey);
		if (tracker) {
			if (ctx.ws) {
				const cur = tracker.sockets.get(ctx.ws) || 0;
				if (cur > 1) { tracker.sockets.set(ctx.ws, cur - 1); return; }
				if (cur === 1) tracker.sockets.delete(ctx.ws);
			} else if (tracker.wsless > 0) {
				tracker.wsless--;
			}
			if (tracker.sockets.size === 0 && tracker.wsless === 0) countsMap.delete(countKey);
		}
		if (_isRoomInstanceShuttingDown(ctx?.platform) && !(ctx.ws && _isRollingBack(ctx.ws, topic))) {
			return;
		}
		// Same pre-publish gating as the subscribe hook (see _enumOnSub).
		if (listPredicate) _registerEnumGate(channel, listPredicate);
		if (_roomStore(ctx.platform)) return tracker && _writeDirectory(ctx, rosterId, dataTopic, channel, tracker);
		const idx = _roomsIndexFor(ctx.tenantId);
		const entry = idx.get(dataTopic);
		if (entry === undefined) return;
		if (remainingSubscribers <= 0) {
			idx.delete(dataTopic);
			ctx._publishWire(channel, 'deleted', { topic: dataTopic }, UNSEQUENCED);
		} else {
			entry.count = remainingSubscribers;
			ctx._publishWire(channel, 'updated', { ...entry }, UNSEQUENCED);
		}
	};

	// Classified guard runner shared by every room surface. Routing through
	// _runGuard gives a bare-throwing room guard the same uniform 4xx pair as
	// module guards (cause kept server-side) instead of a distinguishable
	// INTERNAL_ERROR; an app-thrown LiveError keeps its own code and message.
	const runRoomGuard = guardFn
		? (ctx, args) => _runGuard(guardFn, ctx, args)
		: null;

	/** @type {string | null} */
	let roomPath = null;
	/** What the presence function returns for this connection, and its JSON. @param {any} ctx */
	const _memberData = (ctx) => {
		if (!presenceFn) return { data: null, row: 'null' };
		let data, error, row;
		try {
			data = _plainValue(presenceFn(ctx), 'live.room: presence');
			row = data === undefined ? 'null' : JSON.stringify(data);
		} catch (thrown) { error = thrown; }
		if (typeof row === 'string') return { data, row };
		// Every later visitor gets this data in one answer with all the others,
		// so a value that cannot be sent would leave them without the whole list.
		const location = data === undefined ? null : _findUnserializableLocation({ data });
		emitRuntimeFailure({
			component: 'server.room', event: 'room.presence.failed', severity: 'error',
			message: 'The presence function of a room failed or returned a value without a JSON form. The connection is not listed as a member.',
			attributes: { ...(roomPath !== null && { path: roomPath }), ...(location !== null && { location }) }
		}, error === undefined ? {} : { error });
		throw new LiveError('VALIDATION', 'The presence data of a room has no JSON form');
	};

	/**
	 * A member who opens the room once more shows the data of the newest
	 * connection. Selection, locks and typing stay as they are.
	 * @param {any} ctx @param {string} topic @param {string} userId @param {any} member @param {{ data: any, row: string }} next
	 */
	const _replaceMemberData = async (ctx, topic, userId, member, next) => {
		const current = () => !member.gone && !member.erasure && _presenceRef.get(topic + '\0' + userId) === member;
		member.newest = next;
		const change = await _clusterPresenceReplace(ctx.platform, topic, userId, next);
		if (change === undefined) {
			// Redis is away. Nobody waits for it: try again until it answers.
			setTimer(() => { if (member.newest === next && current()) _replaceMemberData(ctx, topic, userId, member, next); }, 5000)?.unref?.();
			return;
		}
		if (!change || !current()) return;
		member.sent = change.version;
		ctx._publishWire(topic + ':presence', 'update', _versioned(ctx.platform, { ..._presenceRosterEntry(userId, next.data, /** @type {any} */ (roomExport).__isStickyKey) }, change.version), UNSEQUENCED);
	};

	// Take the member into the room, or count one more connection of a member who
	// is already in it.
	const _joinMember = async (/** @type {any} */ ctx, /** @type {string} */ topic) => {
		const userId = _getSurfaceIdentityKey(ctx, isShared);
		const refKey = topic + '\0' + userId;

		// Recheck admission after every awaited departure: another subscribe
		// may have installed this identity while the old ref was retiring.
		for (;;) {
			const ref = _presenceRef.get(refKey);
			if (ref && ref.erasure) throw new LiveError('FORBIDDEN', 'Room membership is being erased');
			if (ref && ref.leaving) { await ref.leaving; continue; }
			if (ref) {
				if (ref.timer) { clearTimer(ref.timer); ref.timer = null; }
				ref.retire = null;
				ref.count++;
				rememberMember(ctx, ref);
				_releaseEnded(ref);
				_presenceRef.delete(refKey);
				_presenceRef.set(refKey, ref);
				if (!presenceFn) return;
				// A failure leaves the data of the other connections.
				const next = _memberData(ctx);
				const replaces = next.data && ref.data;
				_presenceClaimResolve(ctx.ws, topic, { key: userId, data: replaces ? next.data : ref.data });
				// The subscribe does not wait for the roster.
				if (replaces) Promise.resolve(ref.joining).then(() => _replaceMemberData(ctx, topic, userId, ref, next)).catch(() => {});
				return;
			}
			if (_presenceRef.size < state.maxPresenceRef) break;
			let retired = false;
			for (const [k, r] of _presenceRef) {
				if (r.erasure || (!r.timer && !r.leaving)) continue;
				if (r.cursorPublisher) {
					await _retireCursorPublisher(k, r, r.platform || ctx.platform).catch(() => {});
					retired = true;
					break;
				}
				if (typeof r.retire === 'function') {
					await r.retire().catch(() => {});
					retired = true;
					break;
				}
				if (r.leaving) {
					await r.leaving.catch(() => {});
					retired = true;
					break;
				}
				// Fallback only for synthetic test entries that never armed a
				// room-scoped retire closure: never invoke the evicting room's
				// onLeave or tenant-scoped owner hooks on another room's entry.
				const [t, u] = k.split('\0');
				const hadPresence = r.data != null;
				const plat = r.platform || ctx.platform;
				await _retirePresenceRef(k, r, () => {
					const pending = [];
					let clusterLast = true;
					if (hadPresence || r.cursors) pending.push(_clusterPresenceRelease(plat, t, u).then((res) => {
						clusterLast = res.isLast;
						if (res.isLast && hadPresence) _platformPublish(plat, t + ':presence', 'leave', { key: u }, UNSEQUENCED);
					}).catch(() => {}));
					return Promise.all(pending).then(() => clusterLast ? _removeCursorIfDeparted(plat, t, u) : undefined);
				});
				retired = true;
				break;
			}
			if (retired) continue;
			if (!state.presenceRefWarnFired) {
				state.presenceRefWarnFired = true;
				console.warn(
					"[svelte-realtime] presence-ref map reached MAX_PRESENCE_REF=" + state.maxPresenceRef +
					"; new joiners will not appear in any subscriber's roster, and their cursor samples, presence fields and reactions are not published, until existing entries clear.\n" +
					"  For multi-instance deploys, wire `platform.redis` with the extensions Redis client or a raw ioredis client for shared presence.\n" +
					"  See: https://svti.me/presence"
				);
			}
			return;
		}

		// Compute presence payload BEFORE storing the ref so the in-memory
		// fallback in the presence stream's init can reconstruct the roster
		// even when this user's join was published before they subscribed
		// to the :presence topic. An owner-only room stores a null payload:
		// the entry drives membership transitions but never appears in a
		// roster (the presence list skips null data).
		const { data: presenceData, row } = _memberData(ctx);
		// The member's sends wait on `joining` until the join below is
		// published (see __isMember): a field update published ahead of it
		// reaches every client before the entry it belongs to.
		let joined;
		const member = { count: 1, timer: null, data: presenceData, platform: ctx.platform, cursors: !!cursorConfig, joining: /** @type {Promise<void> | null} */ (new Promise((r) => { joined = r; })), gone: false, fields: null, typing: null };
		_presenceRef.set(refKey, member);
		rememberMember(ctx, member);
		try {
			const isSticky = /** @type {any} */ (roomExport).__isStickyKey;
			// Ownership join runs at the same identity 0->1 transition presence
			// acquires on, and is independently best-effort: an owner failure
			// must never suppress the presence join below (and vice versa).
			// Fan the change out to EXISTING subscribers (and across the cluster)
			// via the :owner topic. The FIRST-JOINER's own store, however, is
			// seeded by the claim barrier below - sequenced into that socket's
			// :owner subscribe RESPONSE - so it never depends on this emit winning
			// the race against its own subscribe-ack (an earlier deferred-unicast
			// attempt did, and lost). A redundant same-value 'set' reaching the
			// first joiner later is an idempotent merge:'set' no-op.
			const claimed = ownerEnabled ? _ownerOnJoin(ctx.platform, topic, userId, onOwnerChange, (change) => {
				if (!member.erasure) _publishOwnerChange(ctx, topic, change);
			}).catch(() => null) : null;
			// Cluster transition: only the first replica to hold the member
			// publishes 'join'. With no platform.redis this replica always is,
			// matching the in-memory path. Both writes leave together; the owner
			// change is announced first.
			if (presenceData && !_roomStore(ctx.platform)) _reportLocalLists();
			const present = presenceData || cursorConfig ? _clusterPresenceAcquire(ctx.platform, topic, userId, presenceData, {
				row, isSticky,
				announce: ({ version }) => {
					if (!presenceData || member.erasure) return;
					// `topic` is the wire data topic; publish raw (no second prefix).
					// Shaped like a snapshot entry, so a member reads a joiner's
					// fields in the same place whichever way the entry arrived.
					ctx._publishWire(topic + ':presence', 'join', _versioned(ctx.platform, _addHeld(_presenceRosterEntry(userId, member.data ?? presenceData, isSticky), member), version), UNSEQUENCED);
				},
				// Another server has the member already, perhaps with older data.
				differs: () => { if (presenceData) _replaceMemberData(ctx, topic, userId, member, member.newest ?? { data: presenceData, row }).catch(() => {}); }
			}) : null;
			// Sequence the joiner's OWN roster entry into the paired :presence
			// subscribe response. Its roster read can beat the cluster acquire,
			// and the live join can beat client registration of the store.
			if (presenceData) _presenceClaimResolve(ctx.ws, topic, { key: userId, data: presenceData });
			if (claimed) {
				const change = await claimed;
				// Sequence the claimed owner into the paired :owner subscribe response
				// (see room-owner.js): the loader awaits this. A null value (no claim on
				// this join, a reconnect, or a throw) makes the loader read the shared
				// store, so a non-first subscriber still sees the current owner.
				_ownerClaimResolve(ctx.ws, topic, change?.owner && !member.erasure ? { key: change.owner, reason: change.reason } : null);
			}
			await present;
		} finally {
			member.joining = null;
			joined();
		}
	};

	if (_hasNestedStream(initFn)) throw _nestedStreamError('live.room()');
	_assertStreamLoaderTransport('live.room() loader', initFn);
	const initScopedChecks = typeof initFn === 'function' ? _leadingScopedLoaderChecks(initFn, 'live.room()') : [];

	// Every way into a room: the guard, then the check that the topic is the
	// room's own. A topic the factory cannot build is left to the caller, whose
	// own resolution reports it.
	const admit = async (ctx, args) => {
		if (runRoomGuard) await runRoomGuard(ctx, args);
		let topic;
		try { topic = _callTopicFn(topicFn, ctx, args, false); } catch { return; }
		_assertRoomTopic(topic);
	};

	const roomInit = async function roomInit(ctx, ...args) {
		// The pre-subscribe filter below already admitted a wire subscribe
		// (and stamped the ctx); this loader-stage run covers the paths with
		// no filter - `.load()` and the stale-reload re-run.
		if (!(/** @type {any} */ (ctx))._roomGuardRan) await admit(ctx, args);
		const result = await initFn(ctx, ...args);
		// onJoin runs after successful init so a failed init doesn't leave orphaned side effects
		if (onJoin) {
			try { await onJoin(ctx, ...args); } catch {}
		}
		return result;
	};
	const dataStream = live.stream(topicFn, roomInit, {
		merge: mergeMode,
		key: keyField,
		alarm: alarmCfg,
		scope,
		onSubscribe: (presenceFn || isEnumerable || ownerEnabled) ? async (ctx, topic, args) => {
			if (presenceFn || ownerEnabled) beginMember(ctx, topic);
			// Enumeration is best-effort and must never suppress the presence join
			// below - the two are independent concerns sharing one hook. It starts
			// first and is awaited last, so all writes of a join share a round trip.
			const listing = isEnumerable ? _enumOnSub(ctx, topic, args).catch(() => { /* enum is best-effort */ }) : null;
			// Membership tracking (the ref map below) serves both presence and
			// ownership; a room with either keeps it, a room with neither skips it.
			try { if (presenceFn || ownerEnabled) await _joinMember(ctx, topic); }
			finally { await listing; }
		} : undefined,
		onUnsubscribe: (presenceFn || isEnumerable || ownerEnabled) ? async (ctx, topic, remainingSubscribers) => {
			if (isEnumerable) { try { await _enumOnUnsub(ctx, topic, remainingSubscribers); } catch { /* enum is best-effort */ } }
			if (!presenceFn && !ownerEnabled) return;
			// Drop this socket's claim barriers for the room the moment its
			// data-stream subscription drains: a slot from a join that never
			// paired with an :owner / :presence subscribe in its own batch must
			// not outlive the membership, or a later lone sub-stream subscribe
			// on this socket would consume the stale claim.
			_claimBarriersClear(ctx.ws, topic);
			const userId = _getSurfaceIdentityKey(ctx, isShared);
			const refKey = topic + '\0' + userId;

			const ref = _presenceRef.get(refKey);
			// A second stream of this tab failed, and the first one goes on.
			const stays = ctx.ws && _isRollingBack(ctx.ws, topic) && _topicWsCounts.get(topic)?.has(ctx.ws);
			if (!stays) _endStay(ctx.ws, refKey);
			if (ctx.ws) {
				const members = socketMembers.get(ctx.ws);
				const slots = members?.get(topic);
				// Rollback carries the subscribe ctx, so it must release that
				// attempt rather than an earlier successful sub on this socket.
				const several = slots instanceof Set;
				const slot = subscriptionMembers.get(ctx) || (several ? slots.values().next().value : slots);
				const held = several ? slots.delete(slot) : !!slots && slots === slot;
				const acquired = held ? slot.ref : null;
				if (held && (!several || slots.size === 0)) members.delete(topic);
				if (members?.size === 0) socketMembers.delete(ctx.ws);
				if (ref !== acquired) return;
			}
			if (!ref || ref.erasure || ref.leaving) return;

			ref.count--;
			if (ref.count > 0) return;

			// The final release for this identity: presence publishes 'leave'
			// when the cluster count hits 0, and ownership runs its succession
			// at the same transition. Both are independently best-effort, and
			// they run side by side, but the 'leave' goes out only after the
			// succession has published: a client reacting to the departure then
			// already reads the new owner, never the member who just left.
			let wasTyping = false;
			const releaseIdentity = () => {
				const succession = ownerEnabled
					? _ownerOnLeave(ctx.platform, topic, userId, onOwnerChange, (change) => _publishOwnerChange(ctx, topic, change)).catch(() => {})
					: null;
				/** @type {Promise<any> | undefined} */
				let left;
				const released = presenceFn || ref.cursors ? _clusterPresenceRelease(ctx.platform, topic, userId, {
					stays: (cleared, version) => {
						const fields = Object.fromEntries((wasTyping ? [...cleared, 'typing'] : cleared).map((name) => [name, null]));
						if (cleared.length || wasTyping) ctx._publishWire(topic + ':presence', 'update', cleared.length ? _versioned(ctx.platform, { ...fields, key: userId }, version) : { ...fields, key: userId }, UNSEQUENCED);
					},
					announce: ({ version }) => {
						left = Promise.resolve(succession).then(() => {
							if (presenceFn) ctx._publishWire(topic + ':presence', 'leave', _versioned(ctx.platform, { key: userId }, version), UNSEQUENCED);
							return _removeCursorIfDeparted(ctx.platform, topic, userId, ctx._publishWire);
						}).catch(() => {});
					}
				}).catch(() => {}) : null;
				if (onLeave) {
					Promise.resolve().then(() => onLeave(ctx, topic)).catch(() => {});
				}
				return Promise.all([succession, released]).then(() => released ? left : _removeCursorIfDeparted(ctx.platform, topic, userId, ctx._publishWire));
			};

			// Graceful shutdown lets the instance's 5-second Redis lease govern
			// expiry instead of releasing immediately (which would hand off host
			// role on every deploy) or leaking past process exit.
			if (_isRoomInstanceShuttingDown(ctx?.platform) && !(ctx.ws && _isRollingBack(ctx.ws, topic))) {
				if (ref.timer) { clearTimer(ref.timer); ref.timer = null; }
				if (_presenceRef.get(refKey) === ref) _presenceRef.delete(refKey);
				ref.gone = true;
				return;
			}

			// Rollback and terminal connections release the local reference at once.
			// Publish the roster leave only after the final cluster reference goes.
			if (ctx.ws && (_isImmediatePresenceClose(ctx.ws) || _isRollingBack(ctx.ws, topic))) {
				if (ref.timer) clearTimer(ref.timer);
				wasTyping = Boolean(ref.typing);
				_retirePresenceRef(refKey, ref, releaseIdentity).catch(() => {});
				return;
			}

			const retire = () => {
				wasTyping = Boolean(ref.typing);
				return _retirePresenceRef(refKey, ref, releaseIdentity);
			};
			ref.retire = retire;
			ref.timer = setTimer(() => {
				retire().catch(() => {});
			}, 5000);
		} : undefined
	});

	// Pre-subscribe guard: the loader-stage guard above runs AFTER
	// `platform.subscribe` and AFTER the `__onSubscribe` hook has published
	// the enumeration delta and the presence join, so a denied joiner would
	// momentarily perturb the public rooms list and roster before rollback.
	// Exposing the guard as the stream filter runs it before any of that; it
	// stamps the request ctx so the loader skips the duplicate run.
	const roomGuardFilter = async (ctx, ...args) => {
		await admit(ctx, args);
		/** @type {any} */ (ctx)._roomGuardRan = true;
		return true;
	};
	if (initScopedChecks.length > 0) {
		/** @type {any} */ (dataStream).__streamFilter = _scopedStreamFilter(roomGuardFilter, initScopedChecks);
	} else {
		/** @type {any} */ (dataStream).__streamFilter = roomGuardFilter;
	}
	_copyLoaderGate(dataStream, initFn, 'live.room()');
	// Expose initFn on roomInit after stream registration so wrapper path
	// propagation (__idempotencyPath, __rateLimitPath) and breaker checks see it.
	/** @type {any} */ (roomInit).__wrappedFn = initFn;

	// Whether the identity `key` is a member of the room at `topic` (logical,
	// in `tenantId`'s scope) on this instance: it holds the membership a
	// data-stream subscribe acquired, or is still inside the presence grace
	// window after the last one let go. A member whose join is still being
	// published gets the answer once the join is out, asked again then, since
	// the entry may have been replaced by a newer one whose own join is
	// pending. Returns a plain boolean whenever it can, so a send path that
	// runs per cursor sample pays no await, and remembers a connection's last
	// yes until its entry leaves the map, so a stream of samples from one
	// member pays the roster lookup (and the wire key it needs) once. Only a
	// room that tracks membership has it.
	if (presenceFn || ownerEnabled) {
		/** @type {WeakMap<object, { tenantId: string | null, topic: string, key: string, ref: any }>} */
		const lastYes = new WeakMap();
		/** @returns {boolean | Promise<boolean>} */
		const isMember = (/** @type {string | null} */ tenantId, /** @type {string} */ topic, /** @type {string} */ key, /** @type {any} */ ws) => {
			const hit = ws ? lastYes.get(ws) : undefined;
			if (hit !== undefined && !hit.ref.gone && hit.topic === topic && hit.tenantId === tenantId && hit.key === key) return true;
			if (typeof topic !== 'string' || topic.length === 0) return false;
			if (isShared) {
				if (topic.startsWith('__') || topic.startsWith(_TENANT_TOPIC_NS) || topic.startsWith(_SHARED_TOPIC_NS)) return false;
			} else if (topic.startsWith(_SHARED_TOPIC_NS) || (!tenantId && topic.startsWith(_TENANT_TOPIC_NS))) {
				return false;
			}
			const wireTopic = isShared ? _sharedTopic(topic) : _tenantTopic(tenantId, topic);
			const ref = _presenceRef.get(wireTopic + '\0' + key);
			if (ref === undefined) return false;
			if (!ref.joining) {
				if (ws) lastYes.set(ws, { tenantId, topic, key, ref });
				return !ref.gone;
			}
			return ref.joining.then(() => isMember(tenantId, topic, key, ws));
		};
		/** @type {any} */ (roomExport).__isMember = isMember;
	}

	/** @type {any} */ (roomExport).__isRoom = true;
	/** @type {any} */ (roomExport).__roomScope = scope;
	/** @type {any} */ (roomExport).__dataStream = dataStream;
	/** @type {any} */ (roomExport).__topicFn = topicFn;
	/** @type {any} */ (roomExport).__hasPresence = !!presenceFn;
	/** @type {any} */ (roomExport).__hasCursors = !!cursorConfig;
	/** @type {any} */ (roomExport).__cursorThrottle = typeof cursorConfig === 'object' ? cursorConfig.throttle || 50 : 50;
	/** @type {any} */ (roomExport).__hasRooms = isEnumerable;
	/** @type {any} */ (roomExport).__hasOwner = ownerEnabled;
	// The public export carries __hasOwner for codegen, but dispatch resolves a
	// room subscribe to the DATA-stream handler (registered at <room>/__data) and
	// reads __hasOwner off THAT fn to open the first-joiner owner-claim barrier.
	// It is a different object than roomExport, so the flag must live on it too or
	// the barrier never opens (and the sequenced owner snapshot silently no-ops).
	/** @type {any} */ (dataStream).__hasOwner = ownerEnabled;
	// Same object-identity lesson for the presence self-delivery barrier:
	// dispatch opens it off the DATA-stream handler's flag, not the export's.
	/** @type {any} */ (dataStream).__hasPresence = !!presenceFn;
	/** @type {any} */ (dataStream).__roomSelf = true;

	// Enumeration stream (opt-in): one per-export stream whose snapshot is the
	// active-rooms registry and whose live deltas (created/updated/deleted, fed by
	// the data-stream subscribe hooks above) merge into the client's lobby view,
	// keyed by topic. `__roomsSync` backs the one-shot `.list()` (snapshot, no
	// subscription). The snapshot is cluster-wide when `platform.redis` is wired
	// (the shared roster), else the local registry - the live deltas, which ride
	// the publish bus cluster-wide for free, take over from there.
	if (isEnumerable) {
		const _roomsSnapshot = async (ctx, seed) => {
			const rosterId = _enumRosterId(ctx.tenantId);
			const channel = _enumChannel(ctx.tenantId);
			const view = { channel, hasPredicate: Boolean(listPredicate) };
			if (seed) _watchRoom(ctx?.platform, 'rooms', rosterId, view);
			// Read only the requesting connection's tenant partition / roster key
			// (or the shared partition when `scope: 'shared'`).
			const readRooms = async () => {
				if (_roomStore(ctx?.platform)) {
					const { list, failed } = await _clusterRoomsRead(ctx.platform, rosterId, view);
					if (failed) {
						_reloadLater(ctx.platform, 'rooms', rosterId, view);
						if (seed && ctx?.ws) _markDegradedSnapshot(ctx);
						return [];
					}
					if (list) return list;
				}
				const local = _roomsIndexFor(ctx.tenantId);
				return listPredicate ? local : Array.from(local.values(), (e) => ({ ...e }));
			};
			if (!listPredicate) return readRooms();
			// The same bounded authorization pool serves live deltas and both
			// snapshot paths. An incomplete snapshot fails instead of replacing
			// the caller's lobby with a partially authorized list.
			return _filterEnumSnapshot(ctx, readRooms, listPredicate, channel, seed);
		};
		const roomsStream = live.stream(
			enumTopic,
			(ctx) => _roomsSnapshot(ctx, true),
			{ merge: 'crud', key: 'topic', scope, [ORDERED]: true }
		);
		if (listPredicate) {
			// Gate the subscriber's enum channel BEFORE the wire subscribe
			// happens (the stream filter runs ahead of platform.subscribe in the
			// dispatch path), so a delta can never race a brand-new subscriber
			// onto a not-yet-gated channel. Always allows; it exists for the
			// registration side effect.
			/** @type {any} */ (roomsStream).__streamFilter = (ctx) => {
				_registerEnumGate(_enumChannel(ctx.tenantId), listPredicate);
				return true;
			};
		}
		/** @type {any} */ (roomExport).__roomsStream = roomsStream;
		/** @type {any} */ (roomExport).__roomsSync = live((ctx) => _roomsSnapshot(ctx, false));
		// Re-bind the enumeration identity to the export's stable module path so
		// every replica agrees on the pub/sub topic and the Redis roster key.
		// Called from the registration path (production codegen, the test harness,
		// and HMR) after this stream exists; it must follow BOTH the stream's
		// subscribe topic and the publish closures' `enumTopic`, or deltas and
		// subscribers would diverge. The registration always runs before the first
		// subscribe (dispatch resolves the lazy registry before reading the
		// stream's topic), so a subscriber never attaches to the default id.
		/** @type {any} */ (roomExport).__setEnumId = (id) => {
			if (typeof id !== 'string' || id.length === 0) return;
			// Bound the id so `enumTopic` stays under the wire/bus 256-char cap - an
			// over-long module path would otherwise make the cluster bus silently
			// drop this export's deltas. Verbatim for every realistic path.
			enumId = _stableEnumId(id);
			enumTopic = _ENUM_TOPIC_PREFIX + enumId;
			/** @type {any} */ (roomExport).__roomsStream.__streamTopic = enumTopic;
		};
	}

	// Registration-path base-module-path capture. Reports name the room by it, and
	// an action-armed alarm binds to the data stream's registry key (<base>/__data)
	// so a cross-restart poll re-resolves onAlarm. Chains an enumerable room's
	// __setEnumId so both the enum re-bind and the capture run. Registration
	// (codegen / test harness / HMR) calls it once before the first subscribe.
	if (alarmCfg || presenceFn) {
		const _prevSetEnumId = /** @type {any} */ (roomExport).__setEnumId;
		/** @type {any} */ (roomExport).__setEnumId = (id) => {
			if (typeof id === 'string' && id.length > 0) roomPath = id;
			if (_prevSetEnumId) _prevSetEnumId(id);
		};
	}

	// Presence stream (if enabled)
	if (presenceFn) {
		/** @type {any} */ (roomExport).__presenceStream = live.stream(
			topicSuffix(_callTopicFn, topicFn, ':presence'),
			async (ctx, ...args) => {
				if (!(/** @type {any} */ (ctx))._roomGuardRan) await admit(ctx, args);
				// The roster is keyed by the WIRE data topic (the data-stream's
				// onSubscribe acquired it with the resolved wire topic), so the
				// loader must resolve the same way.
				const dataTopic = _resolveSurfaceTopic(scope, ctx.tenantId, _callTopicFn(topicFn, ctx, args, !!ctx.ws));
				// Cluster-shared roster when `platform.redis` is wired; falls
				// back to the local _presenceRef iteration otherwise. The
				// loader reconstructs the roster even when this user's join
				// was published before they subscribed to :presence (the live
				// merge takes over from here).
				// A multiplayer room's sticky fields are stored inside each payload;
				// serve them beside it, where a live field update puts them.
				const isSticky = /** @type {any} */ (roomExport).__isStickyKey;
				_watchRoom(ctx.platform, 'presence', dataTopic, { isSticky });
				const { list: stored, failed } = await _clusterPresenceRead(ctx.platform, dataTopic);
				if (failed) {
					_reloadLater(ctx.platform, 'presence', dataTopic, { isSticky });
					if (ctx.ws) _markDegradedSnapshot(ctx);
				}
				const roster = isSticky ? stored.map((e) => _rosterRow(e, isSticky)) : stored;
				// First-joiner self delivery: if this socket's paired data-join is
				// acquiring presence in this same batch, sequence its own entry into
				// this snapshot - the shared-roster read above can run before that
				// acquire lands, and the acquire's live 'join' can reach the socket
				// before the client registers this store. A lone presence viewer
				// (no paired data-join) resolves undefined and is never injected.
				const self = await _presenceClaimAwait(ctx.ws, dataTopic);
				if (!failed && self && self.data != null) {
					// Shaped like every other entry (a reconnect's payload can carry
					// sticky fields). One that is there already can hold the data of
					// an older connection.
					const own = _presenceRosterEntry(self.key, self.data, isSticky);
					const at = roster.findIndex((e) => e.key === self.key);
					if (at < 0) roster.push(own);
					else roster[at] = { ...roster[at], data: own.data };
				}
				return roster;
			},
			{ merge: 'presence', scope }
		);
		/** @type {any} */ (roomExport).__presenceStream.__roomSelf = true;
	}

	// Owner stream (if enabled): the room's current owner as a small live
	// value on the `:owner` sub-topic. The snapshot loader reads the shared
	// store (Redis when wired, the local map otherwise) so a late joiner sees
	// the current owner immediately; handoff events replace the value in
	// place (merge 'set'). `reason` describes the transition that produced
	// the value ('claimed' | 'succeeded' | 'transferred' | 'vacated'); a
	// snapshot is not a transition, so it carries null.
	if (ownerEnabled) {
		/** @type {any} */ (roomExport).__ownerStream = live.stream(
			topicSuffix(_callTopicFn, topicFn, ':owner'),
			async (ctx, ...args) => {
				if (!(/** @type {any} */ (ctx))._roomGuardRan) await admit(ctx, args);
				// The owner store is keyed by the WIRE data topic (the data
				// stream's onSubscribe joined with the resolved wire topic).
				const dataTopic = _resolveSurfaceTopic(scope, ctx.tenantId, _callTopicFn(topicFn, ctx, args, !!ctx.ws));
				_watchRoom(ctx.platform, 'owner', dataTopic, { hook: onOwnerChange });
				// Wait for a paired data join. Replay can seed the first response
				// without running this loader, so a later reload can still find the
				// original claim after ownership has passed to another member.
				const claimed = await _ownerClaimAwait(ctx.ws, dataTopic);
				if (claimed && !ctx.platform?.replay) return { key: claimed.key, reason: claimed.reason };
				const { owner, failed } = await _ownerRead(ctx.platform, dataTopic, onOwnerChange);
				if (failed) {
					_reloadLater(ctx.platform, 'owner', dataTopic, { hook: onOwnerChange });
					if (ctx.ws) _markDegradedSnapshot(ctx);
				}
				return { key: owner, reason: claimed && claimed.key === owner ? claimed.reason : null };
			},
			// Flag-shaped delivery: one latest value, seeded to any fresh or racing
			// subscriber from the shared replay buffer, so the first joiner of an owner
			// room observes the ownership its own join just claimed even when that claim
			// (performed on the data stream) races this owner-stream subscribe. The
			// buffer engages only when the replay extension is wired; the __implicitReplay
			// gate in dispatch keeps single-process apps from registering the topic or
			// warning about a replay extension they never opted into.
			{ merge: 'set', replay: { size: 1 }, scope, [ORDERED]: true }
		);
		/** @type {any} */ (roomExport).__ownerStream.__isFlag = true;
		// The buffer misses a change of owner that it refused, and holds the one before.
		/** @type {any} */ (roomExport).__ownerStream.__seedCurrent = async (/** @type {any} */ platform, /** @type {string} */ topic, /** @type {any} */ value) => {
			const { owner, failed } = await _ownerRead(platform, topic.slice(0, -':owner'.length), onOwnerChange);
			// A failed read must reach the loader's degraded snapshot and retry.
			return !failed && owner === (value?.key ?? null);
		};
		/** @type {any} */ (roomExport).__ownerStream.__implicitReplay = true;
		/** @type {any} */ (roomExport).__ownerStream.__roomSelf = true;
	}

	// Cursor stream (if enabled)
	if (cursorConfig) {
		/** @type {any} */ (roomExport).__cursorStream = live.stream(
			topicSuffix(_callTopicFn, topicFn, ':cursors'),
			async (ctx, ...args) => {
				if (!(/** @type {any} */ (ctx))._roomGuardRan) await admit(ctx, args);
				return [];
			},
			{ merge: 'cursor', scope }
		);
		/** @type {any} */ (roomExport).__cursorStream.__roomSelf = true;
	}

	// The same pre-subscribe guard on every sub-stream: a denied joiner must
	// not be subscribed at the wire (nor told the wire topic) and rolled back
	// afterwards; the loaders keep their own run for the paths with no filter.
	for (const sub of ['__presenceStream', '__ownerStream', '__cursorStream']) {
		const stream = /** @type {any} */ (roomExport)[sub];
		if (stream) stream.__streamFilter = roomGuardFilter;
	}
	// Sub-streams built on top of this export after it returns (the
	// multiplayer reactions ring) need the same filter, and cannot be
	// reached from here.
	/** @type {any} */ (roomExport).__subStreamFilter = roomGuardFilter;

	// Room-scoped actions
	if (actions) {
		/** @type {any} */ (roomExport).__actions = {};
		for (const [name, fn] of actionEntries) {
			if (!_validSegmentRe.test(name)) {
				if (_IS_DEV) {
					console.warn(`[svelte-realtime] Room action '${name}' contains invalid characters (only a-z, A-Z, 0-9, _ allowed) - skipped\n  See: https://svti.me/rooms`);
				}
				continue;
			}
			const wrappedAction = live(async function roomAction(ctx, ...args) {
				if (runRoomGuard) await runRoomGuard(ctx, args);
				const roomArgs = args.slice(0, _roomArgCount);
				const roomTopic = _callTopicFn(topicFn, ctx, roomArgs);
				_assertRoomTopic(roomTopic);
				// Resolve the room's wire topic according to `scope` (`@s/<logical>`
				// for shared rooms, `@t/<tenantId>/<logical>` or bare for tenant rooms).
				// The lag-compensation history ring and alarm are keyed by this wire topic.
				const wireRoomTopic = _resolveSurfaceTopic(scope, ctx.tenantId, roomTopic);
				if (alarmCfg) {
					// ctx.setAlarm/getAlarm/deleteAlarm inside a room action arm the room's
					// single pending alarm, keyed by the wire room topic. Durable recovery
					// re-resolves onAlarm from the data stream's registry entry (<base>/__data);
					// an unregistered room stays in-memory only. Bound per call, so no restore
					// is needed (the ctx is discarded after the handler returns).
					_bindAlarmCtx(ctx, {
						wireTopic: wireRoomTopic,
						onAlarm: alarmCfg.onAlarm,
						alarmId: alarmCfg.id,
						path: roomPath ? roomPath + '/__data' : undefined,
						tenantId: isShared ? null : ctx.tenantId,
						misfireMs: alarmCfg.misfireMs
					});
				}
				// Owner-gated actions check the CURRENT owner right before the
				// handler runs; no owner (unclaimed / vacated / store blip) denies
				// - fail closed, an owner-only action never runs ownerless.
				if (ownerGatedActions && ownerGatedActions.has(name)) {
					const currentOwner = await _ownerGet(ctx.platform, wireRoomTopic, onOwnerChange);
					if (currentOwner === null || currentOwner !== _getSurfaceIdentityKey(ctx, isShared)) {
						throw new LiveError('FORBIDDEN', `Room action '${name}' is owner-only`);
					}
				}
				// Capture both before installing the action's (event, data) publisher.
				// A test context can expose its wire publisher through a getter.
				const originalPublish = ctx.publish;
				const publishWire = /** @type {any} */ (ctx)._publishWire;
				// The helpers of an action are set in two steps, as in bindSender().
				/** @type {(event: any, data: any) => any} */
				let publish;
				if (!isShared) {
					publish = (event, data) => originalPublish(roomTopic, event, data, UNSEQUENCED);
				} else if (publishWire) {
					publish = (event, data) => publishWire.call(ctx, wireRoomTopic, event, data, UNSEQUENCED);
				} else if (typeof ctx.shared?.publish === 'function') {
					const publishShared = ctx.shared.publish.bind(ctx.shared, roomTopic);
					publish = (event, data) => publishShared(event, data, UNSEQUENCED);
				} else if (typeof ctx.platform?.publish === 'function') {
					publish = (event, data) => _platformPublish(ctx.platform, wireRoomTopic, event, data, UNSEQUENCED);
				} else {
					publish = (event, data) => originalPublish(wireRoomTopic, event, data, UNSEQUENCED);
				}
				ctx.publish = publish;
				const originalOwner = ctx.owner;
				const originalIsOwner = ctx.isOwner;
				const originalTransferOwner = ctx.transferOwner;
				if (ownerEnabled) {
					// Room-scoped ownership helpers, shadowed like ctx.publish so an
					// action reads and hands off ownership without knowing the topic.
					const owner = () => _ownerGet(ctx.platform, wireRoomTopic, onOwnerChange);
					const isOwner = async () => {
						const o = await _ownerGet(ctx.platform, wireRoomTopic, onOwnerChange);
						return o !== null && o === _getSurfaceIdentityKey(ctx, isShared);
					};
					const transferOwner = async (to) => {
						if (typeof to !== 'string' || to.length === 0) return false;
						const change = await _ownerTransfer(ctx.platform, wireRoomTopic, _getSurfaceIdentityKey(ctx, isShared), to, onOwnerChange);
						if (change) _publishOwnerChange(ctx, wireRoomTopic, change, publishWire);
						return change !== null;
					};
					ctx.owner = owner;
					ctx.isOwner = isOwner;
					ctx.transferOwner = transferOwner;
				}
				const restoreOwnerHelpers = () => {
					if (ownerEnabled) {
						ctx.owner = originalOwner;
						ctx.isOwner = originalIsOwner;
						ctx.transferOwner = originalTransferOwner;
					}
				};
				if (historyStore === null) {
					try {
						return await fn(ctx, ...args);
					} finally {
						ctx.publish = originalPublish;
						restoreOwnerHelpers();
					}
				}
				const originalCompensate = ctx.compensate;
				const compensate = (commandTime, evalFn, options) =>
					_runCompensate(wireRoomTopic, ctx, roomArgs, commandTime, evalFn, options);
				ctx.compensate = compensate;
				try {
					const result = await fn(ctx, ...args);
					// Record AFTER the action succeeds: the post-action state is
					// what subscribers are about to see, and a failed action
					// must leave no marker. Capture failures are contained (the
					// action's own result already exists) and warn once.
					try {
						historyStore.record(
							wireRoomTopic,
							_freezeSnapshot(/** @type {NonNullable<typeof historyCfg>} */ (historyCfg).capture(...roomArgs)),
							wallEpoch()
						);
					} catch (err) {
						if (!_captureWarned) {
							_captureWarned = true;
							emitRuntimeFailure({
								component: 'server.room', event: 'room.history.capture-failed', severity: 'error',
								message: realtimeErrorMessage(REALTIME_ERROR_IDS.ROOM_HISTORY_CAPTURE)
							}, { topic: wireRoomTopic, error: err });
						}
					}
					return result;
				} finally {
					ctx.publish = originalPublish;
					ctx.compensate = originalCompensate;
					restoreOwnerHelpers();
				}
			});
			/** @type {any} */ (wrappedAction).__wrappedFn = fn;
			/** @type {any} */ (roomExport).__actions[name] = wrappedAction;
		}
	}

	// One-liner wiring for hooks.ws.js:
	// export const { open, close, message, unsubscribe, init, shutdown } = myRoom.hooks;
	// It is the hook set realtime() returns with no options, so a room module
	// wires the same guarantees: init arms strict wire-subscribe authorization
	// and fails closed without it, and message arms it on the first frame.
	Object.defineProperty(roomExport, 'hooks', { enumerable: true, configurable: true, get: _roomHooks });

	return roomExport;
};

/** @type {any} */
let _defaultHooks = null;

/** The shared default hook set behind every room's `.hooks`: one frozen object. */
function _roomHooks() {
	if (_defaultHooks === null) _defaultHooks = Object.freeze(realtime());
	return _defaultHooks;
}
