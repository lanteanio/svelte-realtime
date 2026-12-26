/**
 * Rune-backed views over a CRDT document channel: the reactive layer between
 * the adapter's replica channel (svelte-adapter-uws/plugins/crdt/channel) and
 * Svelte 5 templates.
 *
 * Reads are reactive and granular: each container keeps a rune-backed mirror
 * (a SvelteMap for keyed containers, a $state array for ordered ones, a
 * $state string for text) updated from the channel's change notifications,
 * so a write to one map key invalidates only readers of that key. Writes are
 * imperative and synchronous - the channel applies them to the local replica
 * and the change notification updates the mirror in the same tick, so the
 * template re-renders against the just-written value with no round trip.
 *
 * Mounts of the same document share ONE channel through a reference-counted
 * cache: the second component mounting `board.map(id)` attaches to the live
 * replica instead of constructing a second one, and the last `destroy()`
 * tears the channel down (releasing the server-side reference). This is what
 * makes `destroy()` safe to call per-component.
 *
 * Sync failures fold into `realtime.health` as the document input: a replica
 * whose sync exchange is failing marks health degraded until one succeeds.
 *
 * @module svelte-realtime/doc
 */

import { decodeUpdate, equalDeleteSets } from 'yjs';
import { SvelteMap } from 'svelte/reactivity';
import { on } from 'svelte-adapter-uws/client';
import { _setCrdtDegraded } from './client/health.js';
import { microtask, setTimer, clearTimer, randomFloat } from './client-runtime.js';
import { DEFAULT_DOC_FRAME_BYTES, DEFAULT_DOC_UPDATE_BYTES, DOC_REFUSAL_EVENT, DOC_REFUSAL_TOPIC, DOC_RESYNC_EVENT, isDocRefusal } from './shared/doc-refusal.js';

/** @typedef {{ maxUpdateBytes?: number, maxFrameBytes?: number, diff?: Uint8Array | number[] }} DocSendLimits */
/** @typedef {{ code: string, message: string, params?: { limit?: number, actual?: number } }} DocRefusal */
/** @typedef {(topic: string, mountId: number, limits?: DocSendLimits) => void} BindDocMount */
/** @typedef {(path: string, roomArgs: any[], bytes: number[], mountId: number, send: (...args: any[]) => void) => void} SendDocUpdate */
/** @typedef {(length: number) => boolean} CanSendBinaryUpdate */
/** @typedef {(sv: number[], id: number, callSync: (sv: number[] | null, id: number, part?: { token: string, part: number } | null, syncedAt?: number | null) => Promise<any>) => Promise<any>} SyncDoc */
const frameEncoder = new TextEncoder();

/** @param {unknown} value @returns {Uint8Array} */
function _decodeDocBytes(value) {
	if (value instanceof Uint8Array) return value;
	if (typeof value === 'string') {
		if (value.length === 0) return new Uint8Array(0);
		if (typeof /** @type {any} */ (Uint8Array).fromBase64 === 'function') {
			return /** @type {any} */ (Uint8Array).fromBase64(value);
		}
		const binary = atob(value);
		const out = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
		return out;
	}
	if (Array.isArray(value)) return Uint8Array.from(value);
	return new Uint8Array(0);
}
/** Wait before syncing again for an edit the server asked for, doubled up to the maximum while it keeps asking. */
const RESYNC_MIN_MS = 50;
const RESYNC_MAX_MS = 2000;

/**
 * Check the same JSON envelope that the adapter sends. The header includes
 * UTF-8 room arguments and the empty byte array's brackets. Only inspect the
 * individual decimal widths when a worst-case byte count can exceed the cap.
 * @param {string} path
 * @param {any[]} roomArgs
 * @param {number[]} bytes
 * @param {number} mountId
 * @param {DocSendLimits | undefined} limits
 * @returns {DocRefusal | null}
 */
function _docUpdateRefusal(path, roomArgs, bytes, mountId, limits) {
	const updateBudget = limits?.maxUpdateBytes;
	const maxUpdateBytes = typeof updateBudget === 'number' && Number.isSafeInteger(updateBudget) && updateBudget > 0 ? updateBudget : DEFAULT_DOC_UPDATE_BYTES;
	if (bytes.length > maxUpdateBytes) {
		return {
			code: 'UPDATE_TOO_LARGE', message: 'Document update exceeds its byte limit',
			params: { limit: maxUpdateBytes, actual: bytes.length }
		};
	}
	const frameBudget = limits?.maxFrameBytes;
	const maxFrameBytes = typeof frameBudget === 'number' && Number.isSafeInteger(frameBudget) && frameBudget > 0 ? frameBudget : DEFAULT_DOC_FRAME_BYTES;
	const header = frameEncoder.encode(JSON.stringify({ rpc: path, args: [...roomArgs, [], mountId] })).byteLength;
	const separators = Math.max(0, bytes.length - 1);
	if (header + separators + bytes.length * 3 <= maxFrameBytes) return null;
	let actual = header + separators;
	for (const byte of bytes) actual += byte < 10 ? 1 : byte < 100 ? 2 : 3;
	if (actual <= maxFrameBytes) return null;
	return {
		code: 'UPDATE_TOO_LARGE', message: 'Document update exceeds the WebSocket frame byte limit',
		params: { limit: maxFrameBytes, actual }
	};
}

/**
 * Build a rune holder outside the reaction that asked for it. A `$state`
 * created while an effect runs belongs to that effect: reads of it in the
 * same run are deliberately not tracked (Svelte's rule for state created
 * inside a reaction), so an effect that first touches a lazily created
 * mirror during component init reads the seed value and never re-runs. A
 * short-lived effect root gives the holder its own owner; the root is torn
 * down at once (sources outlive it), and the caller's reaction then tracks
 * the holder like any other state. Fill the holder with its initial content
 * inside `create` as well: once the source is tracked, seeding it afterwards
 * writes to it from the caller's own run, which costs an effect a redundant
 * second run and throws outright when the caller is a `$derived`.
 *
 * The server target compiles `$effect.root` down to a no-op whose callback is
 * dropped, so `create` runs directly there. Nothing tracks under that build -
 * runes are plain values - and the generated SSR namespace is inert and never
 * loads this module; what must not happen is handing back an undefined holder
 * to anything that does load it there.
 * @template T
 * @param {() => T} create
 * @returns {T}
 */
function _createOutsideReaction(create) {
	/** @type {T} */
	let created;
	let ran = false;
	const teardown = $effect.root(() => {
		ran = true;
		created = create();
	});
	teardown();
	if (!ran) created = create();
	return /** @type {T} */ (created);
}

/**
 * The shared per-document state one or more mounted views attach to: the
 * channel, the rune-backed lifecycle fields, and the per-container mirrors.
 */
class SharedDoc {
	/** @type {any} */
	channel;
	synced = $state(false);
	degraded = $state(false);
	/** @type {{ read: boolean, write: boolean, comment: boolean } | null} */
	access = $state(null);
	status = $state('idle');
	/** @type {DocRefusal | null} */
	lastRefusal = $state(null);
	/** @type {Map<string, { kind: 'map' | 'array' | 'text', name: string, facet: any, holder: any, off: () => void }>} */
	#containers = new Map();
	/** @type {Array<() => void>} */
	#unsubs = [];
	#healthFlagged = false;
	#syncFailing = false;
	#syncBlocked = false;
	/** The server lacks an edit it would accept, so this view is ahead of it. */
	#ahead = false;
	/** @type {any} */
	#resyncTimer = null;
	#resyncWaiting = false;
	/** What the server lacked went up, and the next answer comes after it is decided. */
	#confirming = false;
	#resyncDelay = RESYNC_MIN_MS;
	/** @type {((value: any) => void) | null} */
	#unparkSync = null;
	/** @type {any} */
	#unparkTimer = null;
	#destroyed = false;
	/** @type {(bindMount: BindDocMount, sendUpdate: SendDocUpdate, canSendBinaryUpdate: CanSendBinaryUpdate, syncDoc: SyncDoc) => any} */
	#makeChannel;
	/** @type {{ topic: string, id: number, limits?: DocSendLimits } | null} */
	#mount = null;
	/** @type {(() => void) | null} */
	#offRefusal = null;
	#generation = 0;
	#syncAttempt = 0;
	#resetQueued = false;
	/** @type {any} */
	#retiring = null;

	/**
	 * @param {(bindMount: BindDocMount, sendUpdate: SendDocUpdate, canSendBinaryUpdate: CanSendBinaryUpdate, syncDoc: SyncDoc) => any} makeChannel
	 * @param {import('svelte/store').Readable<string> | undefined} status
	 */
	constructor(makeChannel, status) {
		this.#makeChannel = makeChannel;
		this.#startChannel();
		if (status && typeof status.subscribe === 'function') {
			this.#unsubs.push(status.subscribe((s) => { this.status = s; }));
		}
	}

	#startChannel() {
		const generation = ++this.#generation;
		// The adapter can echo a delete set during sync even when both
		// replicas agree. Compare only a refused delete-only upload with the
		// current reply, without pinning a full snapshot between exchanges.
		/** @type {WeakRef<Uint8Array | number[]> | undefined} */
		let serverDiff;
		/** Time of the last complete answer, null before the first. Tells the server whether an erasure came later. @type {number | null} */
		let syncedAt = null;
		this.channel = this.#makeChannel((topic, id, limits) => {
			if (this.#destroyed || generation !== this.#generation || typeof topic !== 'string') return;
			serverDiff = limits?.diff instanceof Uint8Array || Array.isArray(limits?.diff) ? new WeakRef(limits.diff) : undefined;
			this.#releaseRetiring();
			this.#mount = { topic, id, limits: { maxUpdateBytes: limits?.maxUpdateBytes, maxFrameBytes: limits?.maxFrameBytes } };
			this.#listenForRefusal();
		}, (path, roomArgs, bytes, id, send) => {
			if (this.#destroyed || this.#resetQueued || generation !== this.#generation) return;
			const refusal = _docUpdateRefusal(path, roomArgs, bytes, id, this.#mount?.limits);
			if (refusal !== null) {
				const diff = bytes[0] === 0 && serverDiff?.deref();
				if (diff) {
					try {
						const serverBytes = diff instanceof Uint8Array ? diff : Uint8Array.from(diff);
						if (equalDeleteSets(decodeUpdate(Uint8Array.from(bytes)).ds, decodeUpdate(serverBytes).ds)) return;
					} catch { /* an unconfirmed match must still reset */ }
				}
				this.#queueRefusal(refusal, generation);
				return;
			}
			send(...roomArgs, bytes, id);
		}, (length) => {
			if (this.#destroyed || this.#resetQueued || generation !== this.#generation || !this.#mount) return false;
			const { maxUpdateBytes = DEFAULT_DOC_UPDATE_BYTES, maxFrameBytes = DEFAULT_DOC_FRAME_BYTES } = this.#mount.limits ?? {};
			// Two tag bytes, an optional zero seq, up to eight bytes for the binding ID
			// and five for its uint32 mount ID. Fallback retains the JSON refusal path.
			return length <= maxUpdateBytes && length + 16 <= maxFrameBytes;
		}, async (sv, id, callSync) => {
			if (this.#destroyed || generation !== this.#generation) return null;
			const attempt = ++this.#syncAttempt;
			const stale = () => this.#destroyed || generation !== this.#generation || attempt !== this.#syncAttempt;
			let claimed = false;
			this.#releaseParkedSync();
			try {
				const first = await callSync(sv, id, null, syncedAt);
				if (first && typeof first === 'object') claimed = true;
				if (stale()) return claimed ? {} : null;
				if (!claimed) return first;
				const firstDiff = first.diff === undefined ? undefined : _decodeDocBytes(first.diff);
				/** @type {{ sv?: Uint8Array, pieces?: Uint8Array }} */
				const vectors = {};
				if (first.sv !== undefined) vectors.sv = _decodeDocBytes(first.sv);
				if (first.pieces !== undefined) vectors.pieces = _decodeDocBytes(first.pieces);
				let reply;
				if (first.sync && typeof first.sync === 'object') {
					const { token, parts, bytes } = first.sync;
					if (
						typeof token !== 'string' || !token ||
						!Number.isSafeInteger(parts) || parts < 2 || parts > 64 ||
						!Number.isSafeInteger(bytes) || !(firstDiff instanceof Uint8Array) ||
						bytes < firstDiff.length || bytes > parts * DEFAULT_DOC_FRAME_BYTES
					) {
						throw new Error('Invalid chunked document sync reply');
					}
					const full = new Uint8Array(bytes);
					full.set(firstDiff, 0);
					let offset = firstDiff.length;
					let access = first.access;
					for (let part = 1; part < parts; part++) {
						if (stale()) return {};
						const chunk = await callSync(null, id, { token, part });
						if (stale()) return {};
						if (!chunk || typeof chunk !== 'object' || chunk.part !== part || chunk.parts !== parts || typeof chunk.diff !== 'string') {
							throw new Error('Invalid document sync part reply');
						}
						const piece = _decodeDocBytes(chunk.diff);
						if (offset + piece.length > bytes) {
							throw new Error('Document sync part exceeded declared size');
						}
						full.set(piece, offset);
						offset += piece.length;
						if (chunk.access !== undefined) access = chunk.access;
					}
					if (offset !== bytes) throw new Error('Incomplete document sync snapshot');
					const { sync: _meta, ...rest } = first;
					reply = { ...rest, access, diff: full, ...vectors };
					// A new channel listens for JSON envelopes only from this reply on, and
					// keeps a limited number of binary frames until then. Sync once more
					// for what others changed while the parts were fetched.
					if (this.#mount === null) setTimer(() => { if (!stale()) this.channel.resync(); }, 0);
				} else {
					reply = {
						...first,
						...(firstDiff !== undefined ? { diff: firstDiff } : {}),
						...vectors
					};
				}
				if (typeof first.syncedAt === 'number') syncedAt = first.syncedAt;
				if (this.#syncBlocked) {
					this.#syncBlocked = false;
					this.#showDegraded();
				}
				if (this.#ahead && !this.#resyncWaiting) {
					if (this.#confirming) this.#stopResync();
					else {
						this.#confirming = true;
						this.#resyncTimer = setTimer(() => this.channel.resync(), 0);
					}
				}
				return reply;
			} catch (error) {
				if (stale()) return claimed ? {} : null;
				const code = /** @type {any} */ (error)?.code;
				// The stored document is refused, and the next question would get the same answer.
				if (code === 'VALIDATION' || isDocRefusal(code)) {
					this.#releaseRetiring();
					this.lastRefusal = {
						code,
						message: typeof /** @type {any} */ (error).message === 'string' ? /** @type {any} */ (error).message : 'Document exceeds its limit',
						params: /** @type {any} */ (error).params
					};
					this.#syncBlocked = true;
					this.#showDegraded();
					return new Promise((resolve) => {
						this.#unparkSync = resolve;
					});
				}
				if (this.#syncBlocked) {
					this.#syncBlocked = false;
					this.#showDegraded();
				}
				throw error;
			}
		});
		this.channel.onState(({ synced, degraded, access }) => {
			if (this.#destroyed || generation !== this.#generation) return;
			this.synced = synced;
			this.access = access;
			this.#syncFailing = degraded;
			this.#showDegraded();
		});
	}

	#showDegraded() {
		const degraded = this.#syncFailing || this.#ahead || this.#syncBlocked;
		this.degraded = degraded;
		if (degraded === this.#healthFlagged) return;
		this.#healthFlagged = degraded;
		_setCrdtDegraded(degraded);
	}

	#releaseParkedSync() {
		if (this.#unparkTimer !== null) {
			clearTimer(this.#unparkTimer);
			this.#unparkTimer = null;
		}
		const unpark = this.#unparkSync;
		this.#unparkSync = null;
		if (unpark) unpark(null);
	}

	resync() {
		if (this.#destroyed) return;
		if (this.#unparkSync) {
			this.#releaseParkedSync();
			this.#unparkTimer = setTimer(() => {
				this.#unparkTimer = null;
				if (!this.#destroyed) this.channel.resync();
			}, 0);
			return;
		}
		this.channel.resync();
	}

	/**
	 * The server could not decide an edit, or missed one before it. Nothing was
	 * refused: sync, which uploads exactly what the server lacks. The replica
	 * and its edits stay as they are.
	 */
	#resyncSoon() {
		this.#ahead = true;
		this.#confirming = false;
		this.#showDegraded();
		if (this.#resyncWaiting) return;
		if (this.#resyncTimer !== null) clearTimer(this.#resyncTimer);
		this.#resyncWaiting = true;
		const delay = this.#resyncDelay;
		this.#resyncDelay = Math.min(RESYNC_MAX_MS, delay * 2);
		// Spread out, because one busy moment asks every editor at once.
		this.#resyncTimer = setTimer(() => {
			this.#resyncWaiting = false;
			this.channel.resync();
		}, delay * (0.5 + randomFloat()));
	}

	#stopResync() {
		if (this.#resyncTimer !== null) clearTimer(this.#resyncTimer);
		this.#resyncTimer = null;
		this.#resyncWaiting = false;
		this.#resyncDelay = RESYNC_MIN_MS;
		this.#ahead = false;
		this.#showDegraded();
	}

	#listenForRefusal() {
		if (this.#offRefusal) return;
		let initial = true;
		this.#offRefusal = on(DOC_REFUSAL_TOPIC).subscribe(event => {
			const refusal = event?.data;
			if (initial || this.#destroyed || this.#resetQueued || (event?.event !== DOC_REFUSAL_EVENT && event?.event !== DOC_RESYNC_EVENT) ||
				!this.#mount || refusal?.topic !== this.#mount.topic || refusal.mountId !== this.#mount.id ||
				typeof refusal.code !== 'string' || !refusal.code || typeof refusal.message !== 'string') return;
			if (event.event === DOC_RESYNC_EVENT) return this.#resyncSoon();
			this.#queueRefusal(refusal, this.#generation);
		});
		initial = false;
	}

	/** @param {DocRefusal} refusal @param {number} generation */
	#queueRefusal(refusal, generation) {
		this.#resetQueued = true;
		const mount = this.#mount;
		microtask(() => {
			this.#resetQueued = false;
			if (this.#destroyed || this.#generation !== generation || (mount !== null &&
				(this.#mount?.topic !== mount.topic || this.#mount?.id !== mount.id))) return;
			this.lastRefusal = { code: refusal.code, message: refusal.message, params: refusal.params };
			this.#resetReplica();
		});
	}

	#releaseRetiring() {
		const previous = this.#retiring;
		this.#retiring = null;
		try { previous?.destroy(); } catch { /* a closing transport may already be gone */ }
	}

	#resetReplica() {
		this.#stopResync();
		this.#releaseParkedSync();
		this.#syncBlocked = false;
		this.#syncAttempt++;
		this.#generation++;
		this.#mount = null;
		for (const entry of this.#containers.values()) entry.off();
		// A non-persistent server drops the document on the last close. Keep
		// that mount until its replacement has acquired the accepted state.
		// The retired generation can no longer send edits or change the view.
		if (this.#retiring) this.channel.destroy();
		else this.#retiring = this.channel;
		this.synced = false;
		this.#startChannel();
		for (const [key, entry] of this.#containers) {
			this.#containers.set(key, this.#mirror(entry.kind, entry.name, entry.holder));
		}
	}

	/**
	 * Resolve (lazily wiring) one container's facet + reactive mirror. The
	 * mirror seeds synchronously from the replica and stays in lock-step via
	 * the facet's change notifications - both local writes and remote merges
	 * land in the same code path.
	 * @param {'map' | 'array' | 'text'} kind
	 * @param {string} name
	 */
	container(kind, name) {
		const key = kind + '\u0000' + name;
		let entry = this.#containers.get(key);
		if (entry) return entry;
		entry = this.#mirror(kind, name);
		this.#containers.set(key, entry);
		return entry;
	}

	/** @param {'map' | 'array' | 'text'} kind @param {string} name @param {any} [mirror] */
	#mirror(kind, name, mirror) {
		const facet = this.channel[kind](name);
		if (kind === 'map') {
			const holder = mirror ?? _createOutsideReaction(() => {
				const h = new MapMirror();
				for (const [k, v] of Object.entries(facet.toJSON())) h.value.set(k, v);
				return h;
			});
			if (mirror) {
				holder.value.clear();
				for (const [k, v] of Object.entries(facet.toJSON())) holder.value.set(k, v);
			}
			const off = facet.onChange((changedKeys) => {
				for (const k of changedKeys) {
					if (facet.has(k)) holder.value.set(k, facet.get(k));
					else holder.value.delete(k);
				}
			});
			return { kind, name, facet, holder, off };
		} else if (kind === 'array') {
			const holder = mirror ?? _createOutsideReaction(() => {
				const h = new ListMirror();
				h.value = facet.toArray();
				return h;
			});
			if (mirror) {
				holder.value.length = 0;
				for (const item of facet.toArray()) holder.value.push(item);
			}
			const off = facet.onChange((delta) => {
				const arr = holder.value;
				let i = 0;
				for (const step of delta) {
					if (step.retain) i += step.retain;
					else if (step.insert) {
						const items = step.insert;
						if (!items.length) continue;
						// Shift the suffix once, then fill the gap without a variadic call.
						for (let j = arr.length - 1; j >= i; j--) arr[j + items.length] = arr[j];
						for (const item of items) arr[i++] = item;
					} else if (step.delete) {
						arr.splice(i, step.delete);
					}
				}
			});
			return { kind, name, facet, holder, off };
		} else {
			const holder = mirror ?? _createOutsideReaction(() => {
				const h = new TextMirror();
				h.value = facet.toString();
				return h;
			});
			if (mirror) holder.value = facet.toString();
			const off = facet.onChange(() => {
				holder.value = facet.toString();
			});
			return { kind, name, facet, holder, off };
		}
	}

	destroy() {
		if (this.#destroyed) return;
		this.#destroyed = true;
		this.#syncAttempt++;
		if (this.#resyncTimer !== null) clearTimer(this.#resyncTimer);
		this.#releaseParkedSync();
		this.#releaseRetiring();
		this.#offRefusal?.();
		this.#offRefusal = null;
		for (const off of this.#unsubs) off();
		this.#unsubs = [];
		for (const entry of this.#containers.values()) {
			try { entry.off(); } catch { /* the channel may already be down */ }
		}
		this.#containers.clear();
		if (this.#healthFlagged) {
			this.#healthFlagged = false;
			_setCrdtDegraded(false);
		}
	}
}

/** Rune holder for a keyed container (per-key reactive). */
class MapMirror {
	value = new SvelteMap();
}

/** Rune holder for an ordered container (per-index reactive via the proxy). */
class ListMirror {
	value = $state([]);
}

/** Rune holder for a text container (strings are atomic values). */
class TextMirror {
	value = $state('');
}

/** Lifecycle surface every view forwards to its shared document. */
export class DocView {
	/** @type {SharedDoc} */
	_shared;
	/** @type {() => void} */
	#release;
	#released = false;

	/**
	 * @param {SharedDoc} shared
	 * @param {() => void} release
	 */
	constructor(shared, release) {
		if (new.target === DocView) throw new TypeError('DocView is an abstract base class. Use a mounted document or container.');
		this._shared = shared;
		this.#release = release;
	}

	/** Connection status of the underlying realtime connection. */
	get status() {
		return this._shared.status;
	}

	/** True after a successful sync on the current connection. */
	get synced() {
		return this._shared.synced;
	}

	/** True while the sync exchange is failing or the server still lacks an edit, and recovery is pending. */
	get degraded() {
		return this._shared.degraded;
	}

	/** The `{read, write, comment}` access record, or null before the first sync. */
	get access() {
		return this._shared.access;
	}

	/** True when the guard granted read but not write (disable inputs up front). */
	get readOnly() {
		return this._shared.access !== null && !this._shared.access.write;
	}

	/** Why the server refused the most recent edit, or the stored document. */
	get lastRefusal() {
		return this._shared.lastRefusal;
	}

	/** Re-run the sync exchange now (also runs on every reconnect). */
	resync() {
		this._shared.resync();
	}

	/**
	 * Release this mount. The underlying replica is shared and reference
	 * counted: the document tears down (and releases its server reference)
	 * when the LAST mounted view destroys.
	 */
	destroy() {
		if (this.#released) return;
		this.#released = true;
		this.#release();
	}
}

/**
 * A reactive keyed container over the document. Reads track the rune mirror;
 * writes apply to the local replica synchronously and merge everywhere.
 */
export class DocMap extends DocView {
	#name;

	/**
	 * @param {SharedDoc} shared
	 * @param {string} name
	 * @param {() => void} release
	 */
	constructor(shared, name, release) {
		super(shared, release);
		this.#name = name;
	}

	#entry() {
		return this._shared.container('map', this.#name);
	}

	/** @param {string} key */
	get(key) {
		return this.#entry().holder.value.get(key);
	}

	/** @param {string} key */
	has(key) {
		return this.#entry().holder.value.has(key);
	}

	get size() {
		return this.#entry().holder.value.size;
	}

	keys() {
		return this.#entry().holder.value.keys();
	}

	values() {
		return this.#entry().holder.value.values();
	}

	entries() {
		return this.#entry().holder.value.entries();
	}

	toJSON() {
		return Object.fromEntries(this.#entry().holder.value);
	}

	/** Applies locally now, merges everywhere. Throws on a read-only mount. */
	set(key, value) {
		this.#entry().facet.set(key, value);
	}

	/** @param {string} key */
	delete(key) {
		this.#entry().facet.delete(key);
	}

	clear() {
		this.#entry().facet.clear();
	}
}

/**
 * A reactive ordered container over the document. Positions are stable under
 * concurrent insert/delete (each element carries a CRDT identity).
 */
export class DocList extends DocView {
	#name;

	/**
	 * @param {SharedDoc} shared
	 * @param {string} name
	 * @param {() => void} release
	 */
	constructor(shared, name, release) {
		super(shared, release);
		this.#name = name;
	}

	#entry() {
		return this._shared.container('array', this.#name);
	}

	/** @param {number} index */
	at(index) {
		return this.#entry().holder.value[index];
	}

	get length() {
		return this.#entry().holder.value.length;
	}

	/** The reactive backing array - read-only by contract (iterate with {#each}). */
	toArray() {
		return this.#entry().holder.value;
	}

	toJSON() {
		return [...this.#entry().holder.value];
	}

	/** Applies locally now, merges everywhere. Throws on a read-only mount. */
	push(...items) {
		this.#entry().facet.push(...items);
	}

	insert(index, ...items) {
		this.#entry().facet.insert(index, ...items);
	}

	delete(index, length = 1) {
		this.#entry().facet.delete(index, length);
	}
}

/** A reactive collaborative text container (character-level concurrent insert). */
export class DocText extends DocView {
	#name;

	/**
	 * @param {SharedDoc} shared
	 * @param {string} name
	 * @param {() => void} release
	 */
	constructor(shared, name, release) {
		super(shared, release);
		this.#name = name;
	}

	#entry() {
		return this._shared.container('text', this.#name);
	}

	toString() {
		return this.#entry().holder.value;
	}

	/** The reactive text value (`text.value` in templates). */
	get value() {
		return this.#entry().holder.value;
	}

	get length() {
		return this.#entry().holder.value.length;
	}

	/** Applies locally now, merges everywhere. Throws on a read-only mount. */
	insert(index, content) {
		this.#entry().facet.insert(index, content);
	}

	delete(index, length = 1) {
		this.#entry().facet.delete(index, length);
	}

	/**
	 * Encode a `[start, end)` range as a position anchor that survives concurrent
	 * edits (the primitive a multiplayer selection binds to). Returns opaque bytes;
	 * resolve them with `resolveRange`.
	 * @param {number} start @param {number} end @returns {Uint8Array}
	 */
	anchorRange(start, end) {
		return this.#entry().facet.anchorRange(start, end);
	}

	/**
	 * Resolve anchor bytes from `anchorRange` to current `{ start, end }` offsets
	 * (or `null`). Reads the reactive value, so a call inside a `$derived` re-resolves
	 * on every edit - which is what keeps a rendered remote selection on the right text.
	 * @param {Uint8Array} bytes @returns {{ start: number, end: number } | null}
	 */
	resolveRange(bytes) {
		const entry = this.#entry();
		void entry.holder.value; // reactive dependency: re-resolve on each edit
		return entry.facet.resolveRange(bytes);
	}
}

/**
 * The root view of a `live.doc` export: named containers over one document,
 * all sharing the topic's single update stream.
 */
export class DocHandle extends DocView {
	/** A keyed container by name. @param {string} [name] */
	map(name = 'root') {
		return new DocMap(this._shared, name, () => {});
	}

	/** An ordered container by name. @param {string} [name] */
	array(name = 'root') {
		return new DocList(this._shared, name, () => {});
	}

	/** A collaborative text container by name. @param {string} [name] */
	text(name = 'root') {
		return new DocText(this._shared, name, () => {});
	}

	/**
	 * Batch several mutations into ONE transaction = one wire update (the
	 * multi-field atomic edit).
	 * @param {() => void} fn
	 */
	transact(fn) {
		this._shared.channel.transact(fn);
	}
}

/**
 * The reference-counted channel cache: one live replica per document per
 * page, however many components mount it.
 * @type {Map<string, { shared: SharedDoc, refs: number }>}
 */
const _docCache = new Map();

/** Test seam: drop every cached document (destroying their channels). */
export function _resetDocCache() {
	for (const entry of _docCache.values()) {
		try { entry.shared.channel.destroy(); } catch { /* test teardown */ }
		entry.shared.destroy();
	}
	_docCache.clear();
}

/**
 * Acquire (constructing on first use) the shared document for a cache key and
 * return the view the export kind names. Generated client stubs call this;
 * it is not a public API.
 *
 * @param {string} cacheKey - export path + serialized room args
 * @param {'doc' | 'map' | 'array'} kind
 * @param {(bindMount: BindDocMount, sendUpdate: SendDocUpdate, canSendBinaryUpdate: CanSendBinaryUpdate, syncDoc: SyncDoc) => any} makeChannel
 * @param {import('svelte/store').Readable<string>} [status]
 * @internal
 */
export function _acquireDoc(cacheKey, kind, makeChannel, status) {
	let entry = _docCache.get(cacheKey);
	if (!entry) {
		// The shared document's own rune fields (synced, degraded, access,
		// status) get the same treatment: the first mount may well happen
		// inside an effect.
		const shared = _createOutsideReaction(() => new SharedDoc(makeChannel, status));
		entry = { shared, refs: 0 };
		_docCache.set(cacheKey, entry);
	}
	entry.refs++;
	const release = () => {
		entry.refs--;
		if (entry.refs > 0) return;
		if (_docCache.get(cacheKey) === entry) _docCache.delete(cacheKey);
		// The channel sends what is left of an upload in parts. The shared
		// document lets nothing through any more once it is destroyed.
		try { entry.shared.channel.destroy(); } catch { /* never throw out of a component teardown */ }
		entry.shared.destroy();
	};
	if (kind === 'map') return new DocMap(entry.shared, 'root', release);
	if (kind === 'array') return new DocList(entry.shared, 'root', release);
	return new DocHandle(entry.shared, release);
}
