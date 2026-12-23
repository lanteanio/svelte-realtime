// @ts-check
import { UNSEQUENCED, _platformPublish } from './publish-helpers.js';
import { live } from '../server.js';
import { _runGuard } from './dispatch.js';
import { _assertMergeStrategy } from './stream-declaration.js';
import { _getSurfaceIdentityKey } from './identity.js';
import { _releaseMemberFields, _setMemberFields, _trackCursorPublisher } from './presence.js';
import { _NO_TAB, _beginStay, _hasLeft, _isCurrent, _setTyping, _stayOf } from './member-fields.js';
import { _versioned } from './room-instances.js';
import { _presenceRef } from './state.js';
import { _validateScope, _resolveSurfaceTopic } from './tenant.js';
import { _IS_DEV } from './env.js';
import { randomU32 } from '../shared/runtime.js';
import { safeAssign } from '../shared/safe-assign.js';
import {
	CURSOR_WARNING,
	sanitizeCursor,
	REACTION_TOKEN_MAX_BYTES,
	REACTION_MAX_BYTES,
	REACTION_MAX_NODES,
	REACTION_MAX_DEPTH,
	sanitizeReaction
} from '../shared/reaction.js';
import { _MULTIPLAYER_NAMESPACE_MEMBERS as _NAMESPACE_MEMBERS } from '../shared/multiplayer-members.js';

import { topicSuffix } from './topic-input.js';
import { _checkOptionNames } from './option-names.js';

// Seam: the shared topic-fn resolver (_callTopicFn) stays in server.js (used by
// several live.* families); multiplayer registration reaches it through this,
// set at init (mirrors installSmooth).
let _callTopicFn;
export function installMultiplayer(seams) {
	_callTopicFn = seams.callTopicFn;
}

// Sticky presence-field bounds: a roster entry is rewritten in full
// per merge and served verbatim to every late joiner, so a client must not
// grow it without limit. A sticky value is a boolean lock flag or a small
// selection range, so anything larger than this is dropped, and a single
// delta stamps at most this many sticky fields. The roster merge
// (_setMemberFields) additionally caps the accumulated entry size.
const _STICKY_MAX_KEYS = 64;
const _STICKY_VALUE_MAX_BYTES = 1024;
const _LOCK_KEY_MAX_BYTES = 128;
const _STICKY_MAX_RELEASES = 2048;
const _EPHEMERAL_MAX_KEYS = 16;
const _EPHEMERAL_MAX_BYTES = 2048;

/**
 * Lock suffixes that would collide with Object.prototype keys or mutate
 * prototypes when projected into client lock maps. Half a surrogate pair has no
 * UTF-8 form, so Redis could not store the name.
 * @param {string} suffix
 */
function _isForbiddenLockSuffix(suffix) {
	return !suffix || suffix === '__proto__' || suffix === 'constructor' || suffix === 'prototype' || suffix in Object.prototype || !suffix.isWellFormed();
}

/**
 * A sticky value persists only when its serialized form fits the bound; null
 * (the release path) always fits. Unserializable values are dropped.
 * @param {any} v
 */
function _stickyValueFits(v) {
	if (v == null) return true;
	// Bytes, not UTF-16 code units - same unit the roster entry cap uses.
	try { return Buffer.byteLength(JSON.stringify(v), 'utf8') <= _STICKY_VALUE_MAX_BYTES; } catch { return false; }
}

/**
 * One-time dev warning per reason. Sticky drops are individually silent by
 * design (a hostile client must not get a per-frame error channel), but an app
 * that misconfigures `locks` or overshoots the value bound would otherwise see
 * its locks simply never persist, with nothing to point at.
 * @type {Set<string>}
 */
const _stickyDropWarned = new Set();

/**
 * `detail` carries a client-supplied key, so it is stripped of control bytes and
 * truncated before it reaches the log. A raw key could otherwise inject newlines
 * to forge log lines, or emit a megabyte per warning.
 * @param {string} s
 */
function _logSafe(s) {
	let out = '';
	for (let i = 0; i < s.length && out.length < 64; i++) {
		const c = s.charCodeAt(i);
		out += c < 0x20 || c === 0x7f ? '.' : s[i];
	}
	return out.length < s.length ? out + '...' : out;
}

function _warnStickyDrop(reason, detail) {
	// Dedup is keyed on `reason`, which is always a program constant, so the set
	// stays bounded no matter what a client sends.
	if (!_IS_DEV || _stickyDropWarned.has(reason)) return;
	_stickyDropWarned.add(reason);
	console.warn(
		'[svelte-realtime] live.multiplayer(): dropping a sticky presence field - ' + reason + ' (' + _logSafe(String(detail)) + ').\n' +
		'  The field is neither persisted on the roster entry nor broadcast. This warning fires once per reason per process.\n' +
		'  See: https://svti.me/multiplayer'
	);
}

/** @param {string} reason */
function _warnReactionDrop(reason) {
	const key = 'reaction:' + reason;
	if (!_IS_DEV || _stickyDropWarned.has(key)) return;
	_stickyDropWarned.add(key);
	console.warn(
		'[svelte-realtime] live.multiplayer(): dropping a reaction - ' + reason + '.\n' +
		'  Use a non-empty token up to ' + REACTION_TOKEN_MAX_BYTES + ' UTF-8 bytes and plain JSON metadata (max ' + REACTION_MAX_NODES + ' entries/elements, depth ' + REACTION_MAX_DEPTH + '). The serialized { token, ...metadata } must fit in ' + REACTION_MAX_BYTES + ' UTF-8 bytes before the server adds the sender key. This warning fires once per reason per process.\n' +
		'  See: https://svti.me/multiplayer'
	);
}

/** Test seam: forget which sticky-drop and non-member warnings have fired. */
export function _resetStickyDropWarnings() {
	_stickyDropWarned.clear();
	_notMemberWarned = false;
}

let _notMemberWarned = false;

function _warnNotMember() {
	if (!_IS_DEV || _notMemberWarned) return;
	_notMemberWarned = true;
	console.warn(
		'[svelte-realtime] live.multiplayer(): dropping a cursor sample, presence field or reaction from a connection that is not a member of the room.\n' +
		'  A connection joins by holding the room data stream: board.room(...) does, board.watch(...) does not, and a member is gone once the presence grace window after its last view has passed. This warning fires once per process.\n' +
		'  See: https://svti.me/multiplayer'
	);
}

// Cursor samples and presence-field deltas cross a relay with no ordering
// promise of their own (a pipelined bus, a multi-worker fan-out, a cluster of
// Redis nodes), and both merges are last-write-wins, so each frame carries an
// ordering token: `_p` names the publishing connection and `_n` counts that
// connection's publishes. A receiver orders two frames only when they share a
// publisher. Not a clock on purpose: replicas' wall clocks disagree, and a peer
// that reconnects to a replica running behind would have every new frame read
// as older than the ones it sent before, so a lock it releases would stay held
// on every other client.
/** @type {WeakMap<object, { p: string, n: number }>} */
const _publishers = new WeakMap();
let _publisherCounter = 0;
/** @type {string | null} Per-process salt for publisher ids, drawn on first use */
let _publisherSalt = null;

/**
 * Stamp the calling connection's ordering token onto an outgoing frame. The
 * sequence is taken here, at publish, after every await in the send path, so
 * it is the order this process publishes in - and the order a presence delta's
 * sticky fields reach the roster right after it. A live client and a late
 * joiner loading the roster therefore settle on the same value however the
 * guards of two concurrent calls happened to settle. The names are reserved: a
 * payload field called `_p` or `_n` is overwritten, or removed when the call
 * has no connection to order by, so a client can never supply its own.
 * @param {Record<string, any>} frame
 * @param {any} ctx
 */
function _stampOrder(frame, ctx) {
	const ws = ctx.ws;
	if (!ws) {
		delete frame._p;
		delete frame._n;
		return;
	}
	let pub = _publishers.get(ws);
	if (!pub) {
		// Salted per process: the counter alone restarts on every replica, and
		// a peer that moved from one replica to another could land on the same
		// id there and have its new frames ordered against its old ones.
		// Drawn from the runtime seam like the guest-id salt; 32 bits are
		// enough here, since a collision also needs the same counter value and
		// the same identity to matter, and every frame carries the id.
		if (_publisherSalt === null) _publisherSalt = randomU32().toString(36);
		pub = { p: _publisherSalt + '.' + (++_publisherCounter).toString(36), n: 0 };
		_publishers.set(ws, pub);
	}
	frame._p = pub.p;
	frame._n = ++pub.n;
}

export const _multiplayerRegister = function multiplayer(config) {
	_checkOptionNames('live.multiplayer', config);
	const topicFn = config && config.topic;
	if (typeof topicFn !== 'function') {
		throw new Error(
			`[svelte-realtime] live.multiplayer() requires a topic function (ctx, ...args) => string\n  See: https://svti.me/multiplayer`
		);
	}
	const scope = _validateScope(config.scope);
	const isShared = scope === 'shared';

	// A presence field (typing / locks / selections) is stamped on a roster
	// entry, and a roster entry only exists once presence has been set. Without
	// a presence function there is no entry to carry the field, so the field
	// would publish but never persist for a late joiner. Reactions are exempt:
	// they ride their own ephemeral sub-topic and never touch the roster.
	if ((config.typing || config.locks || config.selections) && typeof config.presence !== 'function') {
		const declared = config.typing ? 'typing' : (config.locks ? 'locks' : 'selections');
		throw new Error(
			`[svelte-realtime] live.multiplayer() declares the '${declared}' presence field but has no presence function. Presence fields are stamped on a roster entry that only exists when presence is set, so add a presence function. Reactions do not require presence.\n  See: https://svti.me/multiplayer`
		);
	}

	// The generated client namespace puts the actions beside its own members,
	// so an action named like one of them shadows it or is shadowed by it -
	// silently, and only on the client (an action called `data` would even
	// replace the stream room() joins through). Refuse it where it is written.
	if (config.actions && typeof config.actions === 'object') {
		for (const action of Object.keys(config.actions)) {
			if (_NAMESPACE_MEMBERS.has(action)) {
				throw new Error(
					`[svelte-realtime] live.multiplayer() action '${action}' has the name of a member the generated client namespace already provides. Rename the action.\n  See: https://svti.me/multiplayer`
				);
			}
		}
	}

	// A multiplayer export is a room export with a marker stamped on top. It
	// reuses live.room's sub-stream construction verbatim so the data /
	// presence / cursor streams, the presence-ref auto-join, and the scoped
	// actions are byte-identical to a room. The codegen and the dev-direct
	// loader dispatch on __isRoom for the sub-streams; the __isMultiplayer
	// marker only adds the collaborative client surface.
	const { merge = 'crud' } = config;
	_assertMergeStrategy(merge, 'live.multiplayer');
	const roomExport = live.room({
		topic: topicFn,
		init: config.init ? config.init : async () => [],
		presence: config.presence,
		cursors: config.cursors,
		guard: config.guard,
		onJoin: config.onJoin,
		onLeave: config.onLeave,
		merge,
		key: config.key,
		actions: config.actions,
		topicArgs: config.topicArgs,
		history: config.history,
		owner: config.owner,
		ownerOnly: config.ownerOnly,
		onOwnerChange: config.onOwnerChange,
		alarm: config.alarm,
		scope
	});

	/** @type {any} */ (roomExport).__isMultiplayer = true;

	// The fields a presence delta persists on the roster: `selection` when
	// selections are enabled, a `lock:<k>` key when locks are enabled (an array
	// declaration is the allowlist of lockable keys, so undeclared keys can never
	// accumulate on the roster entry). They are stored inside the member's
	// payload, and the room's presence snapshot lifts exactly these back out
	// beside it, so what persists and what is served cannot disagree. A room
	// with neither keeps its payloads untouched.
	/** @param {string} k */
	const _isStickyKey = (k) => {
		if (k === 'selection') return !!config.selections;
		if (k.slice(0, 5) !== 'lock:' || !config.locks) return false;
		const suffix = k.slice(5);
		if (_isForbiddenLockSuffix(suffix)) return false;
		return !Array.isArray(config.locks) || config.locks.includes(suffix);
	};
	if (config.selections || config.locks) /** @type {any} */ (roomExport).__isStickyKey = _isStickyKey;

	// Cursor send path. The client `move` / `reportViewport` methods are
	// volatile RPCs (fire-and-forget, lossy under disconnect is the contract)
	// that publish an `update` frame keyed by the caller's identity onto the
	// room's `:cursors` sub-topic - the same topic the cursor stream loads and
	// merges with `merge: 'cursor'`. The leading args identify the room (the
	// same count the topic function and room actions use); the trailing args
	// are the cursor payload, normalized to a flat object the cursor merge can
	// key by `.key`.
	const _cursorArgCount = config.topicArgs !== undefined
		? config.topicArgs
		: Math.max(0, topicFn.length - 1);

	const _emitSubtopic = (ctx, topic, wireTopic, suffix, event, frame) => {
		if (!isShared) return ctx.publish(topic + suffix, event, frame, UNSEQUENCED);
		const wireSubtopic = wireTopic + suffix;
		if (ctx._publishWire) return ctx._publishWire(wireSubtopic, event, frame, UNSEQUENCED);
		const sharedPub = ctx.shared && typeof ctx.shared.publish === 'function' ? ctx.shared.publish : null;
		if (sharedPub) return sharedPub.call(ctx.shared, topic + suffix, event, frame, UNSEQUENCED);
		if (ctx.platform && typeof ctx.platform.publish === 'function') return _platformPublish(ctx.platform, wireSubtopic, event, frame, UNSEQUENCED);
		return ctx.publish(wireSubtopic, event, frame, UNSEQUENCED);
	};

	// A cursor sample, a field update or a reaction is published under the
	// caller's roster key, so in a room that tracks membership (a presence
	// function or an owner) only a member may send one. Anyone else's frame -
	// from a connection that never joined, a watch() view, a view sending
	// after its user left - would put a key on every client that no leave ever
	// removes. Dropped silently, like a refused sticky field. Sync unless the
	// caller's own join is still being published.
	const _isMember = /** @type {any} */ (roomExport).__isMember || null;
	/**
	 * @param {any} ctx
	 * @param {string} topic the room's topic
	 * @param {string} key the caller's identity key
	 * @returns {boolean | Promise<boolean>}
	 */
	const _mayPublish = (ctx, topic, key) => {
		if (_isMember === null) return true;
		const member = _isMember(ctx.tenantId ?? null, topic, key, ctx.ws);
		if (member === true) return true;
		if (member === false) { _warnNotMember(); return false; }
		return member.then((ok) => { if (!ok) _warnNotMember(); return ok; });
	};

	const _cursorGuard = config.guard;
	if (config.cursors) {
		/** @param {boolean} viewport */
		const cursorHandler = viewport => live.volatile(async (ctx, ...args) => {
			if (_cursorGuard) await _runGuard(_cursorGuard, ctx, args.slice(0, _cursorArgCount));
			const topic = _callTopicFn(topicFn, ctx, args.slice(0, _cursorArgCount));
			const tenantId = ctx.tenantId ?? null;
			const wireTopic = _resolveSurfaceTopic(scope, tenantId, topic);
			const key = _getSurfaceIdentityKey(ctx, isShared);
			const ok = _mayPublish(ctx, topic, key);
			if (ok !== true && !(await ok)) return;
			const frame = sanitizeCursor(args, _cursorArgCount, viewport);
			if (!frame) {
				if (_IS_DEV && !_stickyDropWarned.has('cursor')) {
					_stickyDropWarned.add('cursor');
					console.warn('[svelte-realtime] ' + CURSOR_WARNING);
				}
				return;
			}
			if (_isMember === null) {
				const tracked = _trackCursorPublisher(ctx, wireTopic, key);
				if (tracked !== true && !(await tracked)) return;
			}
			frame.key = key;
			if (viewport) frame.viewport = true;
			_stampOrder(frame, ctx);
			_emitSubtopic(ctx, topic, wireTopic, ':cursors', 'update', frame);
		});
		/** @type {any} */ (roomExport).__cursorMove = cursorHandler(false);
		/** @type {any} */ (roomExport).__cursorReportViewport = cursorHandler(true);
	}

	// Presence-field send path. The typing / selection / lock surfaces are
	// presence fields: a caller publishes a delta keyed by its own identity onto
	// the room's `:presence` sub-topic, the same topic the presence stream loads
	// and merges with `merge: 'presence'`. The `update` event shallow-merges the
	// changed fields into the caller's roster entry, so every subscriber's roster
	// gains the new field value. The leading args identify the room (the same
	// count the topic function and cursor send path use); the trailing arg is a
	// flat `{ field: value }` delta object.
	//
	// Locks here are advisory presence locks: each caller stamps `lock:<key>` on
	// its own entry (the server keys the entry by the caller's identity, so the
	// holder is the entry owner), so a plain keyed publish is correct with no
	// arbitration - releasing clears the field, and a leave drops the entry so
	// derived holders recompute. This is awareness, not mutual exclusion.
	/**
	 * @param {any} ctx
	 * @param {string} topic the room's topic
	 * @param {string} wireTopic the room's wire topic
	 * @param {string} key the caller's identity key
	 * @param {Record<string, any>} allowed sanitized presence fields to broadcast
	 * @param {Set<string> | null} withheld selection / lock fields the roster
	 *   refused; they are not sent either (see `__presenceUpdate`)
	 * @param {number} [version] of the write to Redis
	 */
	const _publishPresenceField = (ctx, topic, wireTopic, key, allowed, withheld, version) => {
		const frame = { key };
		safeAssign(frame, allowed);
		frame.key = key;
		delete frame.data;
		if (withheld !== null) {
			for (const k of withheld) delete frame[k];
		}
		let fields = 0;
		for (const k in frame) if (k !== 'key' && k !== '_p' && k !== '_n') fields++;
		if (fields === 0) return;
		// Ordered per field on the receiving side: the same reorder hazard as
		// cursor frames, with a stale flag (typing, a lock) as the visible
		// damage.
		_stampOrder(frame, ctx);
		_emitSubtopic(ctx, topic, wireTopic, ':presence', 'update', version ? _versioned(ctx.platform, frame, version, '__fieldVersion') : frame);
	};

	if (config.typing || config.locks || config.selections) {
		/** @type {any} */ (roomExport).__presenceUpdate = live.volatile(async (ctx, ...args) => {
			if (_cursorGuard) await _runGuard(_cursorGuard, ctx, args.slice(0, _cursorArgCount));
			const topic = _callTopicFn(topicFn, ctx, args.slice(0, _cursorArgCount));
			const tenantId = ctx.tenantId;
			const wireTopic = _resolveSurfaceTopic(scope, tenantId, topic);
			const key = _getSurfaceIdentityKey(ctx, isShared);
			const ok = _mayPublish(ctx, topic, key);
			if (ok !== true && !(await ok)) return;
			// Then only releases count, for the other tabs of the user.
			const left = _hasLeft(ctx.ws, wireTopic, key);
			// Allowlist fields per enabled room feature. selection (when selections
			// are enabled) and declared lock:<k> keys (when locks are enabled) are
			// sticky; typing (when typing is enabled) is ephemeral. Undeclared or
			// oversized keys are dropped before persisting or broadcasting so a
			// hostile client cannot amplify arbitrary payloads onto peer tabs.
			const delta = args[_cursorArgCount];
			/** @type {Record<string, any>} */
			const sticky = {};
			/** @type {Record<string, any>} */
			const outgoing = {};
			let persist = false;
			let stickyCount = 0;
			let releaseCount = 0;
			let ephemeralCount = 0;
			let ephemeralBytes = 0;
			/** @type {Set<string> | null} */
			let withheld = null;
			/** @type {number | undefined} */
			let version;
			// Beside `outgoing`, where reading one field is slow after many others.
			/** @type {boolean | null | undefined} */
			let typing;
			if (delta && typeof delta === 'object' && !Array.isArray(delta)) {
				for (const k of Object.keys(delta)) {
					if (k === 'key' || k === 'data' || k === '_p' || k === '_n' || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
					const val = delta[k];
					if (k === 'selection' || k.slice(0, 5) === 'lock:') {
						const isLock = k.slice(0, 5) === 'lock:';
						const featureEnabled = isLock ? Boolean(config.locks) : Boolean(config.selections);
						if (!featureEnabled) continue;
						const release = val === null;
						if (left && !release) continue;
						if (isLock) {
							const suffix = k.slice(5);
							// A UTF-16 code unit needs at most three UTF-8 bytes. Ordinary
							// short names need no encoding scan; huge names fail immediately.
							if (k.length > 5 + _LOCK_KEY_MAX_BYTES ||
								(k.length > 5 + Math.floor(_LOCK_KEY_MAX_BYTES / 3) && Buffer.byteLength(suffix, 'utf8') > _LOCK_KEY_MAX_BYTES)) {
								_warnStickyDrop('lock key exceeds ' + _LOCK_KEY_MAX_BYTES + ' bytes', k);
								continue;
							}
							if (_isForbiddenLockSuffix(suffix)) {
								_warnStickyDrop('forbidden lock key name', k);
								continue;
							}
						}
						if (release && releaseCount++ >= _STICKY_MAX_RELEASES) {
							_warnStickyDrop('more than ' + _STICKY_MAX_RELEASES + ' releases in one delta', k);
							continue;
						}
						if (!_isStickyKey(k)) {
							if (release) {
								// Bound undeclared (non-persisted) releases so a redeploy
								// cleanup can clear a few old keys without permitting
								// wire fan-out amplification or client order-map eviction.
								if (ephemeralCount >= _EPHEMERAL_MAX_KEYS) continue;
								const fieldBytes = Buffer.byteLength(k, 'utf8') + 8;
								if (ephemeralBytes + fieldBytes > _EPHEMERAL_MAX_BYTES) continue;
								outgoing[k] = null;
								ephemeralCount++;
								ephemeralBytes += fieldBytes;
								continue;
							}
							// `locks: ['title']` allows `lock:title` and nothing else.
							if (Array.isArray(config.locks) && isLock) {
								_warnStickyDrop('lock key is not in the declared locks allowlist', k);
							}
							continue;
						}
						// Releases do not consume the allowance for new sticky values.
						if (release) {
							sticky[k] = null;
							outgoing[k] = null;
							persist = true;
							continue;
						}
						if (stickyCount >= _STICKY_MAX_KEYS) {
							_warnStickyDrop('more than ' + _STICKY_MAX_KEYS + ' sticky keys in one delta', 'key ' + k);
							continue;
						}
						if (!_stickyValueFits(val)) {
							_warnStickyDrop('value exceeds ' + _STICKY_VALUE_MAX_BYTES + ' bytes serialized', k);
							continue;
						}
						sticky[k] = val;
						outgoing[k] = val;
						stickyCount++;
						persist = true;
						continue;
					}
					if (k === 'typing' && config.typing) {
						if ((typeof val !== 'boolean' && val !== null) || (left && val)) continue;
						if (ephemeralCount >= _EPHEMERAL_MAX_KEYS) continue;
						const fieldBytes = Buffer.byteLength(k, 'utf8') + (val === null ? 4 : val ? 4 : 5) + 4;
						if (ephemeralBytes + fieldBytes > _EPHEMERAL_MAX_BYTES) continue;
						outgoing[k] = typing = val;
						ephemeralCount++;
						ephemeralBytes += fieldBytes;
					}
				}
			}
			// The roster never stores it, but it has to go with the tab too.
			if (typing !== undefined) {
				const tab = _tabOf(ctx, wireTopic, key);
				if (tab !== null) _setTyping(tab.member, tab.holder, Boolean(typing));
			}
			// Persist before the forward publish: the roster entry cap is only known
			// at the merge, and new values it refuses must stay off the live frame
			// too. The ordering token is taken at publish, after the merge, so the
			// frames of one connection still go out in the order their merges landed.
			if (persist) {
				// The roster uses the data stream's wire topic. Ephemeral fields
				// never need that key.
				const dataTopic = wireTopic;
				const tab = _tabOf(ctx, wireTopic, key);
				if (tab === null) return;
				const { member } = tab;
				const write = _setMemberFields(ctx.platform, dataTopic, key, sticky, tab.holder);
				const done = write instanceof Promise ? await write : write;
				const { refused } = done;
				version = done.version;
				// Storage can outlive the membership. An old update must not follow
				// its leave or attach to a new membership with the same identity.
				if (member.gone) return;
				if (refused !== null) {
					_warnStickyDrop(refused, 'roster entry');
					for (const k of Object.keys(sticky)) {
						if (sticky[k] !== null) (withheld ??= new Set()).add(k);
					}
				}
			}
			_publishPresenceField(ctx, topic, wireTopic, key, outgoing, withheld, version);
		});
	}

	/** @typedef {{ wireTopic: string, key: string, member: any, holder: import('./member-fields.js').Holder }} Tab */
	/** What a connection sent to last, so a stream of updates looks it up once. @type {WeakMap<object, Tab>} */
	const _lastTab = new WeakMap();
	/**
	 * The member of a connection, and its stay in the room. When that has ended for
	 * good, the fields that only it held are cleared for everybody.
	 * @param {any} ctx @param {string} wireTopic @param {string} key @returns {Tab | null}
	 */
	const _tabOf = (ctx, wireTopic, key) => {
		const ws = _hasLeft(ctx.ws, wireTopic, key) ? null : ctx.ws;
		const last = ws ? _lastTab.get(ws) : undefined;
		if (last !== undefined && last.wireTopic === wireTopic && last.key === key && !last.member.gone && last.holder.open) return last;
		const refKey = wireTopic + '\0' + key, member = _presenceRef.get(refKey);
		if (!member || member.gone) return null;
		const tab = { wireTopic, key, member, holder: ws ? _stayOf(ws, refKey) ?? _newTab(ctx, refKey, wireTopic, key) : _NO_TAB };
		if (ws) _lastTab.set(ws, tab);
		return tab;
	};
	/** @param {any} ctx @param {string} refKey @param {string} wireTopic @param {string} key */
	const _newTab = ({ ws, platform }, refKey, wireTopic, key) => {
		return _beginStay(ws, refKey, (holder) => {
			const member = _presenceRef.get(refKey);
			// While no tab is left, the member itself is about to leave.
			if (!member || !_isCurrent(refKey, member) || member.count <= 0) return;
			_releaseMemberFields(platform, wireTopic, key, member, holder).then((change) => {
				if (!change) return;
				const frame = { ...change.fields, key };
				_stampOrder(frame, { ws });
				_platformPublish(platform, wireTopic + ':presence', 'update', _versioned(platform, frame, change.version), UNSEQUENCED);
			}).catch(() => {});
		});
	};

	// Reactions are ephemeral events, not roster fields: a reaction is a one-off
	// emote (an emoji at a point), never a sticky value on a presence entry. It
	// rides a dedicated `:reactions` sub-topic as a bare `reaction` event so it
	// is consumed as a bounded, GC-after-render list rather than merged into the
	// roster. ctx.publish never coalesces, so a burst of taps all arrive.
	/**
	 * @param {any} ctx
	 * @param {string} topic the room's topic
	 * @param {string} wireTopic the room's wire topic
	 * @param {string} key the caller's identity key
	 * @param {any[]} args
	 */
	const _publishReaction = (ctx, topic, wireTopic, key, args) => {
		const payload = args.slice(_cursorArgCount);
		const checked = sanitizeReaction(payload[0], payload[1], key);
		if (!checked.ok) {
			_warnReactionDrop(checked.reason);
			return;
		}
		_emitSubtopic(ctx, topic, wireTopic, ':reactions', 'reaction', checked.frame);
	};

	if (config.reactions) {
		/** @type {any} */ (roomExport).__reactionEmit = live.volatile(async (ctx, ...args) => {
			if (_cursorGuard) await _runGuard(_cursorGuard, ctx, args.slice(0, _cursorArgCount));
			const topic = _callTopicFn(topicFn, ctx, args.slice(0, _cursorArgCount));
			const wireTopic = _resolveSurfaceTopic(scope, ctx.tenantId, topic);
			const key = _getSurfaceIdentityKey(ctx, isShared);
			const ok = _mayPublish(ctx, topic, key);
			if (ok !== true && !(await ok)) return;
			_publishReaction(ctx, topic, wireTopic, key, args);
		});
	}

	// Reactions sub-stream: a bounded append-only ring (merge 'latest') on the
	// `:reactions` sub-topic. New subscribers start empty (a reaction is a live
	// event, never replayed from a roster), and the client GCs rendered taps so
	// a burst never grows unbounded.
	if (config.reactions) {
		const reactionStream = live.stream(
			topicSuffix(_callTopicFn, topicFn, ':reactions'),
			async (ctx, ...args) => {
				if (/** @type {any} */ (ctx)._roomGuardRan !== true && _cursorGuard) await _runGuard(_cursorGuard, ctx, args);
				return [];
			},
			{ merge: 'latest', scope }
		);
		/** @type {any} */ (reactionStream).__roomSelf = true;
		// The guard has to run before the wire subscribe, like every other
		// sub-stream: a loader-only guard leaves a denied joiner subscribed to
		// the reactions topic (and told its resolved name) for as long as the
		// guard awaits, and every reaction published in that window reaches it.
		const subFilter = /** @type {any} */ (roomExport).__subStreamFilter;
		if (subFilter) /** @type {any} */ (reactionStream).__streamFilter = subFilter;
		/** @type {any} */ (roomExport).__reactionStream = reactionStream;
	}

	// Record the declared field surfaces so the generated namespace knows which
	// methods and reactive views to wire. typing / selections / locks publish
	// onto the room's `:presence` topic; reactions ride the `:reactions` topic.
	/** @type {any} */ (roomExport).__fields = {
		typing: !!config.typing,
		locks: Array.isArray(config.locks) ? config.locks.slice() : (config.locks ? [] : null),
		reactions: !!config.reactions,
		selections: config.selections === 'crdt' ? 'crdt' : (config.selections ? 'offset' : null)
	};

	return roomExport;
};
