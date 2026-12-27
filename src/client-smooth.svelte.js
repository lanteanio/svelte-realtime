// @ts-check
import { clearTimer, microtask, randomUuid, setTimer } from './client-runtime.js';
import { _setSmoothDegraded } from './client/health.js';
import { _devtoolsSmoothRegister } from './client/devtools-instrument.js';
import { cellKeys } from './client/smooth-cell-keys.js';

/**
 * The adapter tags each remote frame state with its render freshness under this
 * Symbol key - `'live'` (position covered by real samples), `'coasting'`
 * (dead-reckoned within the extrapolation cap), or `'stale'` (frozen past it).
 * `Symbol.for` so a duplicated adapter module instance still resolves the one
 * key; reconstructed here rather than imported to keep this rune free of an
 * adapter import. Re-exported so a renderer can read `state[SMOOTH_FRESHNESS]`
 * off a `remote` entry directly (or use {@link SmoothEntity#freshness}).
 */
export const SMOOTH_FRESHNESS = Symbol.for('svelte-adapter-uws.smooth.freshness');

/**
 * Shared events, health and command handling for a single smooth channel.
 *
 * The channel (constructed by the generated `smooth(...)` factory with the
 * app's shared `apply` and the generated send paths) runs prediction for the
 * local entity and render-in-the-past interpolation for remote entities on
 * a single frame loop. In reactive mode a component reads `local` for the
 * predicted entity and `remote` for interpolated peers. In pull mode the
 * application's own loop calls `sample()` and visits each remote directly.
 *
 * `command(cmd)` submits one input sample: applied locally on the same
 * frame, transmitted on the next flush, corrected by the server's
 * acknowledgement when they disagree - the server is always the authority.
 * `now()` is the estimated server clock, the right stamp for compensated
 * action arguments so the whole view runs on one time axis.
 *
 * Two failure surfaces feed the shared `health` store (both read 'degraded'
 * until recovery): `overflowed` (the un-acked command window overflowed - the
 * server stopped acknowledging the local entity) and `stalled` (no inbound
 * authority frame past the channel's stall window - the remote world went quiet
 * on a still-open socket). The reactive view's `freshness(key)` and the pull
 * visitor report whether a remote position is live, coasting, or stale.
 *
 * Stop any application-driven loop and call `destroy()` from the component's
 * cleanup to release the channel and its subscriptions.
 */
class SmoothView {
	#channel;
	#status = $state('idle');
	#overflowed = $state(false);
	#stalled = $state(false);
	#unsubs = [];
	#healthFlagged = false;
	#eventHandlers = [];
	#reportCenter;
	#lastCenterX;
	#lastCenterY;
	#sentCenterX;
	#sentCenterY;
	#minDelta;
	#minIntervalMs;
	#centerTimer = null;
	#pendingCenterResend = false;
	#waitForTopic;

	/**
	 * @param {any} channel - a smooth channel (the adapter's
	 *   `createSmoothChannel` result); the generated factory constructs it.
	 * @param {{ subscribe: (fn: (v: string) => void) => () => void }} [status]
	 *   the connection-status store the view mirrors.
	 * @param {(center: { x: number, y: number } | null) => void} [reportCenter]
	 *   sends an area-of-interest center to the server (the generated factory
	 *   wires it to the topic's `smooth-center` RPC); absent on a topic without
	 *   `interest`, where `reportCenter`/`clearCenter` are inert.
	 * @param {{ minDelta?: number, minIntervalMs?: number }} [center]
	 * @param {{ subscribe: (fn: (ev: any) => void) => () => void }} [events]
	 *   the connection's raw event stream, used to receive cell-scoped discrete
	 *   events (`__smoothcell:<name>#<cellKey>`) when `interest.cells` is on.
	 * @param {boolean} [waitForTopic] Hold a pull camera until the initial sync names its topic.
	 */
	constructor(channel, status, reportCenter, center, events, waitForTopic = false) {
		this.#waitForTopic = waitForTopic;
		this.#minDelta = center?.minDelta ?? 0;
		this.#minIntervalMs = center?.minIntervalMs ?? 0;
		if (!Number.isFinite(this.#minDelta) || this.#minDelta < 0) throw new RangeError('center.minDelta must be finite and non-negative');
		if (!Number.isInteger(this.#minIntervalMs) || this.#minIntervalMs < 0 || this.#minIntervalMs > 2147483647) {
			throw new RangeError('center.minIntervalMs must be an integer between 0 and 2147483647');
		}
		this.#channel = channel;
		this.#reportCenter = typeof reportCenter === 'function' ? reportCenter : null;
		channel.onOverflow((overflowed) => {
			this.#overflowed = overflowed;
			this.#updateHealth();
		});
		// Frame-arrival stall (adapter next.59+): the remote world went quiet on a
		// still-open socket, which overflow never sees (that watches the local
		// command window).
		channel.onStall((stalled) => {
			this.#stalled = stalled;
			this.#updateHealth();
		});
		// The channel delivers events to a single consumer; this view owns that
		// consumer and fans out to its subscribers. Registration replaces the list so a
		// handler that (un)subscribes mid-dispatch does not perturb it.
		channel.onEvent((e) => {
			const handlers = this.#eventHandlers;
			for (const handler of handlers) handler(e);
		});
		if (events && typeof events.subscribe === 'function' && channel.cellEvents !== true) {
			// Cell-scoped discrete events arrive on `__smoothcell:<name>#<cellKey>`
			// as JSON envelopes. Route matching frames into `onEvent` while skipping
			// the synchronous initial replay (stale pre-attach event).
			let eventsLive = false;
			this.#unsubs.push(events.subscribe((ev) => {
				if (!eventsLive || ev === null || typeof ev !== 'object') return;
				if (ev.event !== 'event' || typeof ev.topic !== 'string' || !ev.topic.startsWith('__smoothcell:')) return;
				const chTopic = this.#channel.topic;
				if (typeof chTopic !== 'string' || !chTopic.startsWith('__smooth:')) return;
				const hash = ev.topic.lastIndexOf('#');
				if (hash <= 13 || hash + 1 >= ev.topic.length || ev.topic.slice(13, hash) !== chTopic.slice(9)) return;
				const d = ev.data;
				if (d === null || typeof d !== 'object' || typeof d.key !== 'string' || typeof d.type !== 'string' || typeof d.id !== 'number') return;
				const mapped = { type: d.type, key: d.key, data: d.data, id: d.id, origin: 'server' };
				const handlers = [...this.#eventHandlers];
				for (let i = 0; i < handlers.length; i++) handlers[i](mapped);
			}));
			eventsLive = true;
		}
		if (status) {
			this.#unsubs.push(status.subscribe((s) => {
				// A transition INTO 'open' from a fresh (re)connect means the server
				// dropped the prior connection's per-topic interest state, so a center
				// set once must be re-sent (flagged here, consumed on the next frame).
				// The adapter status store emits 'open', never 'connected' (the earlier
				// vocabulary was a dead branch that never fired). A 'suspended' -> 'open'
				// refocus is excluded: the socket survived, so the server never reset
				// interest (mirrors the adapter's soft resume) - re-sending would be a
				// redundant RPC on every tab switch.
				const refocused = s === 'open' && this.#status === 'suspended';
				if ((s !== 'open' && s !== 'suspended') ||
					(s === 'open' && this.#status !== 'open' && this.#status !== 'suspended')) {
					this.#cancelCenterTimer();
					this.#pendingCenterResend = this.#lastCenterX !== undefined;
				}
				this.#status = s;
				if (refocused) {
					if (this.#pendingCenterResend) this._resendCenterAfterFrame();
					else if (this.#centerTimer === null) this.#flushCenter(false);
				}
			}));
		}
		// Expose this channel's telemetry to the devtools "smooth" tab (dev only -
		// the register is a no-op in production). The unregister rides #unsubs, so destroy() drops it before
		// tearing the channel down.
		this.#unsubs.push(_devtoolsSmoothRegister(() => this.#channel.stats()));
	}

	/** Fold overflow OR stall into the shared degraded-health flag, transitioning
	 * `_setSmoothDegraded` only on a change (both are health inputs). */
	#updateHealth() {
		const degraded = this.#overflowed || this.#stalled;
		if (degraded !== this.#healthFlagged) {
			this.#healthFlagged = degraded;
			_setSmoothDegraded(degraded);
		}
	}

	// A fresh connection lost the previous center. Resend once on the first
	// delivered frame. A successful resync marks even an unchanged room dirty.
	/** @protected */
	_resendCenterAfterFrame() {
		if (this.#pendingCenterResend && (this.#status === 'open' || this.#status === 'idle')) {
			this.#pendingCenterResend = false;
			this.#flushCenter(true);
		}
	}

	/** The connection status passthrough. */
	get status() {
		return this.#status;
	}

	/** True while prediction is killed pending recovery. */
	get overflowed() {
		return this.#overflowed;
	}

	/** True while the remote world is stalled: no inbound authority frame past the
	 * channel's stall window while remote entities are tracked (a blackout on a
	 * still-open socket). Also folds into the shared `health` store as 'degraded',
	 * alongside `overflowed`. */
	get stalled() {
		return this.#stalled;
	}

	/** The caller's own entity key, once the server announced it. */
	get self() {
		return this.#channel.self;
	}

	/**
	 * Submit one command: instant locally, authoritative on the server.
	 * @param {any} cmd
	 * @returns {number} the command id
	 */
	command(cmd) {
		return this.#channel.command(cmd);
	}

	/** The estimated server wall-clock time - the stamp for compensated
	 * action arguments. */
	now() {
		return this.#channel.now();
	}

	/** Re-request the authoritative catalog. */
	resync() {
		this.#channel.resync();
	}

	/**
	 * Fire a shot: a fire-and-forget, non-predicted command the server resolves
	 * against the rewound world (lag compensation). Unlike `command`, it does not
	 * enter the prediction ring - a shot owns no entity state to predict - and its
	 * outcome arrives as a discrete `onEvent` (a hit), not a reconciliation. Inert
	 * on a topic declared without `hitTest`.
	 *
	 * `options.rt` supplies the render instant the app actually drew the world
	 * at, on the synced server axis (`view.now() - heldMs` for a deliberately
	 * delayed send), replacing the stamp the channel computes at call time. That
	 * is the only way an app can widen the rewind it asks for and so exercise
	 * the server's `maxRewindMs` ceiling; without it a held shot ages the aim
	 * instead. Forwarded verbatim; the channel owns validation and fallback.
	 * @param {any} cmd
	 * @param {{ rt?: number }} [options]
	 */
	shoot(cmd, options) {
		this.#channel.shoot(cmd, options);
	}

	/**
	 * Report this view's area-of-interest center to the server - the point its
	 * culling should be measured from when the camera is not the player's own
	 * entity (a spectator, a free-cam, a zoomed-out overview). Overrides the
	 * server's own-entity default until `clearCenter()`. Call it when the camera
	 * moves, not every frame; an unchanged center is dropped. Inert on a topic
	 * declared without `interest`.
	 * @param {number} x @param {number} y
	 */
	reportCenter(x, y) {
		if (this.#reportCenter === null) return;
		if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return;
		this.#lastCenterX = x;
		this.#lastCenterY = y;
		if (this.#centerTimer === null && (!this.#minIntervalMs || !this.#pendingCenterResend)) this.#flushCenter(false);
	}

	#cancelCenterTimer() {
		if (this.#centerTimer !== null) clearTimer(this.#centerTimer);
		this.#centerTimer = null;
	}

	#flushCenter(force) {
		const x = this.#lastCenterX;
		const y = this.#lastCenterY;
		if (this.#reportCenter === null || x === undefined) return;
		// During a remount the socket can already be open, but the server
		// drops centers before its first catalog sync creates a topic record.
		if (this.#waitForTopic) {
			if (this.#channel.topic === null) {
				this.#pendingCenterResend = true;
				return;
			}
			this.#waitForTopic = false;
		}
		if (this.#minIntervalMs && this.#status !== 'open' && this.#status !== 'idle') return;
		if (!force && this.#sentCenterX !== undefined) {
			if (x === this.#sentCenterX && y === this.#sentCenterY) return;
			if (this.#minDelta && Math.hypot(x - this.#sentCenterX, y - this.#sentCenterY) < this.#minDelta) return;
		}
		this.#sentCenterX = x;
		this.#sentCenterY = y;
		if (this.#minIntervalMs) {
			this.#cancelCenterTimer();
			this.#centerTimer = setTimer(() => {
				this.#centerTimer = null;
				this.#flushCenter(false);
			}, this.#minIntervalMs);
		}
		this.#reportCenter({ x, y });
	}

	/** Drop a reported center, reverting culling to the server's own-entity default. */
	clearCenter() {
		if (this.#reportCenter === null) return;
		if (this.#lastCenterX === undefined && this.#lastCenterY === undefined) return; // already cleared
		this.#cancelCenterTimer();
		this.#pendingCenterResend = false;
		this.#sentCenterX = undefined;
		this.#sentCenterY = undefined;
		this.#lastCenterX = undefined;
		this.#lastCenterY = undefined;
		this.#reportCenter(null);
	}

	/**
	 * Subscribe to the entity's discrete one-shot events (`ctx.emitEvent` in the
	 * shared `apply`). A handler fires with `origin:'local'` the frame the
	 * owner's command was issued (the optimistic copy) and `origin:'server'` for
	 * the authoritative broadcast - other authors' events, and this owner's own
	 * `toAuthor`/`global` confirmations, which share the correlation key with the
	 * local copy. Returns an unsubscribe. Events are not buffered: subscribe
	 * before the first command to catch its fires.
	 * @param {(event: { type: string, key: string, data: any, id: number, origin: 'local' | 'server' }) => void} handler
	 * @returns {() => void}
	 */
	onEvent(handler) {
		if (!this.#eventHandlers.includes(handler)) this.#eventHandlers = [...this.#eventHandlers, handler];
		return () => { this.#eventHandlers = this.#eventHandlers.filter(current => current !== handler); };
	}

	/** @internal Re-send any reported center on the next delivered frame. */
	_markCenterResend() {
		if (this.#lastCenterX !== undefined) this.#pendingCenterResend = true;
	}

	/** @internal @param {() => void} release */
	_ownTransport(release) {
		// Generated reports carry a view id registered by the first sync.
		this.#waitForTopic = true;
		this.#unsubs.push(release);
	}

	destroy() {
		for (const off of this.#unsubs) off();
		this.#unsubs = [];
		if (this.#healthFlagged) {
			this.#healthFlagged = false;
			_setSmoothDegraded(false);
		}
		this.#eventHandlers = [];
		this.#cancelCenterTimer();
		this.#pendingCenterResend = false;
		this.#reportCenter = null;
		this.#channel.destroy();
	}
}

/** Reactive positions for DOM rendering. */
export class SmoothEntity extends SmoothView {
	// local and remote hold RAW state: the channel replaces both wholesale on
	// every frame (it never mutates them in place), so reassignment is the
	// only signal a consumer needs - and a deep $state proxy here would be
	// actively harmful. Reading a nested object through the proxy returns a
	// fresh proxy wrapper, which breaks any app that compares state internals
	// by reference (a frozen record looked up in an identity-keyed Map stops
	// matching), and lazily proxying a large entity state on the render path
	// costs allocations every frame for reactivity nothing consumes.
	#local = $state.raw();
	#remote = $state.raw(new Map());

	/**
	 * Bind a channel created with mode 'pull' to an application-driven render loop.
	 * @param {any} channel
	 * @param {any} [status]
	 * @param {any} [reportCenter]
	 * @param {any} [center]
	 * @param {any} [events]
	 */
	static pull(channel, status, reportCenter, center, events) {
		if (typeof channel.sample !== 'function' || typeof channel.forEachRemote !== 'function') {
			throw new Error("smooth: mode 'pull' requires an adapter with sample() and forEachRemote()");
		}
		return new SmoothPullView(channel, status, reportCenter, center, events);
	}

	/** @param {any} channel @param {any} [status] @param {any} [reportCenter] @param {any} [center] @param {any} [events] */
	constructor(channel, status, reportCenter, center, events) {
		super(channel, status, reportCenter, center, events);
		try {
			this.#local = channel.predicted;
			channel.onFrame((local, remote) => {
				this.#local = local;
				this.#remote = remote;
				this._resendCenterAfterFrame();
			});
		} catch (error) {
			// A mismatched pull channel rejects onFrame after the shared
			// subscriptions have been acquired.
			this.destroy();
			throw error;
		}
	}

	/** The rendered local state: predicted, with corrections eased in. */
	get local() {
		return this.#local;
	}

	/** Remote entities, keyed by entity key, positions interpolated. */
	get remote() {
		return this.#remote;
	}

	/**
	 * The render freshness of remote entity `key` this frame: `'live'`,
	 * `'coasting'` (dead-reckoned within the extrapolation cap), or `'stale'`
	 * (frozen on stale data). `undefined` for an absent or non-positional entity.
	 * The same tag rides each `remote` state under {@link SMOOTH_FRESHNESS}.
	 * @param {string} key
	 * @returns {'live' | 'coasting' | 'stale' | undefined}
	 */
	freshness(key) {
		const s = this.#remote.get(key);
		return s == null ? undefined : s[SMOOTH_FRESHNESS];
	}
}

/** The application owns the render loop. No reactive position snapshots. */
class SmoothPullView extends SmoothView {
	#channel;

	/** @param {any} channel @param {any} [status] @param {any} [reportCenter] @param {any} [center] @param {any} [events] */
	constructor(channel, status, reportCenter, center, events) {
		super(channel, status, reportCenter, center, events, true);
		this.#channel = channel;
	}

	/** Advance prediction and flushing from the caller's frame loop. The adapter
	 * owns the returned frame and reuses it on the next sample.
	 * @param {import('./client-smooth.js').SmoothRemoteVisitor} [visitor]
	 */
	sample(visitor) {
		const frame = this.#channel.sample(visitor);
		if (frame.changed) this._resendCenterAfterFrame();
		return frame;
	}

	/** Visit the most recent sample without advancing a second frame.
	 * @param {import('./client-smooth.js').SmoothRemoteVisitor} visitor
	 */
	forEachRemote(visitor) {
		this.#channel.forEachRemote(visitor);
	}
}

// Each transport owns the encoder and the receipt for ONE live binding.
// The predictor's reconciliation acknowledgement can cover other bindings,
// so it cannot establish a relative encoding baseline.
function bindCommands(adapter, network, target, status, events, options) {
	const create = Reflect.get(adapter, 'createCommandBundler');
	const kind = Reflect.get(adapter, 'SMOOTH_COMMAND_V2_CAP');
	if (typeof create !== 'function' || typeof kind !== 'string' || typeof network.bindIngress !== 'function') return null;
	let binding, nonce, awaiting, enabled = false, epoch = 0;
	const encoder = create({
		maxBatch: 4096, redundantCommands: options.redundantCommands, absolute: options.absolute,
		send(bytes, version) {
			// A volatile send can report success when the adapter drops the
			// payload under pressure. Never commit such a send as a baseline.
			if (!enabled || !binding?.live() || network.connect().bufferedAmount > 4 * 1024 * 1024) return false;
			return binding.send(version, bytes, { volatile: false });
		}
	});
	// Older implementations advertised the same kind without a binding-scoped
	// confirmation method. Stay on JSON until both ends support this contract.
	if (typeof encoder.acknowledge !== 'function' || typeof encoder.sendAction !== 'function') {
		encoder.destroy();
		return null;
	}
	function release() {
		epoch++;
		enabled = false;
		nonce = undefined;
		awaiting = undefined;
		binding?.dispose();
		binding = undefined;
		encoder.reset();
	}
	const stop = status.subscribe(phase => {
		if (phase !== 'open' && phase !== 'suspended') release();
	});
	const unlisten = events.subscribe(event => {
		if (enabled && awaiting !== undefined && event?.topic === '__smoothIngress' && event.event === 'ack' &&
			event.data?.binding === nonce && event.data.id === awaiting && binding.live()) {
			encoder.acknowledge(awaiting);
			awaiting = undefined;
		}
	});
	return {
		beforeSync() {
			enabled = false;
			awaiting = undefined;
			encoder.reset();
			return ++epoch;
		},
		afterSync(ticket, basis) {
			if (ticket !== epoch || basis?.commandIngress !== 2) return;
			if (!binding) {
				nonce = randomUuid();
				binding = network.bindIngress(kind, { ...target, binding: nonce });
			} else if (!binding.live()) binding.reannounce();
			enabled = true;
		},
		batch(entries) {
			awaiting = undefined;
			// cmdRate on the channel owns cadence. Keep the explicit flush below
			// the bundler's auto-flush limit so its return value covers all ids.
			if (enabled && binding.live() && entries.length < 4096) {
				try {
					for (const entry of entries) encoder.push(entry.id, entry.cmd);
					if (encoder.flush()) {
						awaiting = entries[entries.length - 1].id;
						return true;
					}
				} catch { /* A compact command may exceed the codec limits. */ }
			}
			encoder.reset();
			return false;
		},
		center(point) {
			if (!enabled || !binding.live()) return false;
			try { return point === null ? encoder.sendCenterClear() : encoder.sendCenter(point.x, point.y); }
			catch { return false; }
		},
		action(data) {
			if (!enabled || !binding.live()) return false;
			try { return encoder.sendAction({ data }); }
			catch { return false; }
		},
		destroy() {
			stop();
			unlisten();
			release();
			encoder.destroy();
		}
	};
}

/** How long a destroyed smooth view waits before telling the server it left. */
const SMOOTH_LEAVE_DELAY_MS = 5000;

/** @internal Construct the view used by a generated smooth factory. */
export function createSmoothView(adapter, network, rpc, target, status, events, options) {
	const { binaryCommands, center, ...opts } = options;
	const { room } = target;
	// A new predictor starts at one, even when the previous view used this
	// same socket. Keep this identity across resyncs of the same view.
	const view = randomUuid();
	let disposed = false, channel, viewRef;
	const commands = binaryCommands?.version === 2
		? bindCommands(adapter, network, { ...target, view }, status, events, binaryCommands)
		: null;
	const identity = { __smoothView: view };
	const keys = typeof Reflect.get(adapter, 'unwrapT16') === 'function'
		? cellKeys(events, () => channel?.resync())
		: null;
	let syncGeneration = 0;
	let everSynced = false;
	let inFlightSync = null;
	let frames;
	let wireTopic = null;
	let phase = 'idle';
	let wasUp = false;
	let pendingCenterAfterSync = false;
	let leaveTimer = null;
	let leaveCancelled = false;
	const syncArgs = commands ? { ...identity, commandIngress: 2 } : identity;
	const transport = {
		async sync() {
			if (disposed) return null;
			everSynced = true;
			const generation = ++syncGeneration;
			const ticket = commands?.beforeSync();
			const run = rpc._sync(...room, syncArgs);
			inFlightSync = run;
			try {
				let basis = await run;
				if (!disposed && generation === syncGeneration) {
					if (typeof basis?.topic === 'string' && basis.topic) {
						wireTopic = '__smooth:' + basis.topic;
						if (frames?.length > 1 && Array.isArray(basis.states)) {
							// A full read can hold multiple syncs. Wait for this exact
							// roster before decoding its room's peer changes.
							let arrived;
							const states = [...basis.states];
							const removed = new Map();
							function apply(key, state, remove) {
								if (typeof key !== 'string' || key === basis.you) return;
								if (remove) removed.set(key, states.length);
								else try {
									states.push({
										key,
										state: state?.bytes instanceof Uint8Array && state.constructor !== Object
											? opts.decodeBinary(state.bytes)
											: state
									});
								} catch { /* Drop a bad binary state just as the channel does. */ }
							}
							for (const { topic, event, data } of frames) {
								if (data?.data === basis) arrived = true;
								if (!arrived || topic !== wireTopic) continue;
								if (event === 'update' || event === 'remove') apply(data?.key, data?.data, event === 'remove');
								if (event === 'update-batch' && Array.isArray(data?.updates)) {
									for (const item of data.updates) apply(item?.key, item?.data, item?.remove === true);
								}
							}
							// The channel unpacks each row once and skips bad states.
							// A removal discards only rows before it, including any
							// earlier changes for a peer that just joined again.
							basis = { ...basis, states: states.filter((row, i) => i >= (removed.get(row?.key) ?? 0)) };
						}
					}
					keys?.sync(basis);
					commands?.afterSync(ticket, basis);
					if (pendingCenterAfterSync && basis != null) {
						pendingCenterAfterSync = false;
						viewRef?._markCenterResend();
					}
				}
				return basis;
			} finally {
				if (inFlightSync === run) inFlightSync = null;
			}
		},
		sendCommand(batch) {
			if (!disposed && !commands?.batch(batch)) rpc._command.fireAndForget(...room, batch, identity);
		},
		sendShoot(payload) {
			if (!disposed) rpc._shoot.fireAndForget(...room, payload);
		},
		...(binaryCommands === true && { ingress: { ...target, view } })
	};
	function triggerResync() {
		if (disposed || inFlightSync) return;
		if (phase !== 'open' && phase !== 'suspended' && phase !== 'idle') return;
		pendingCenterAfterSync = true;
		const before = syncGeneration;
		channel?.resync();
		// A hidden tab has status 'suspended', where older adapters ignore
		// channel.resync(). Send the sync directly so the server keeps the
		// entity alive until the tab comes to the front.
		if (phase === 'suspended') {
			microtask(() => {
				if (!disposed && !inFlightSync && syncGeneration === before && phase === 'suspended') {
					transport.sync().catch(() => {});
				}
			});
		}
	}
	const stopStatus = status && typeof status.subscribe === 'function'
		? status.subscribe((s) => {
			if (s === 'disconnected' || s === 'failed' || (wasUp && s === 'connecting')) {
				everSynced = false;
				wasUp = false;
				// A view can be waiting to leave while its last sync completes.
				if (disposed) cancelLeave();
			} else if (s === 'open' || s === 'suspended') {
				wasUp = true;
			}
			phase = s;
		})
		: null;
	let resyncEventsLive = false;
	const stopResyncEvents = events && typeof events.subscribe === 'function'
		? events.subscribe((ev) => {
			if (!resyncEventsLive || disposed || !ev) return;
			if (!frames && inFlightSync && !channel?.topic && ev.topic === '__rpc') {
				// The RPC can resolve just before or just after this listener
				// returns. Discard the read after its promise callbacks run.
				frames = [];
				microtask(() => microtask(() => { frames = null; }));
			}
			frames?.push(ev);
			if (ev.event !== 'resync' || !ev.topic || ev.topic !== (channel?.topic || wireTopic)) return;
			// An older server passes the event for one user on to the whole room.
			if (ev.data?.key !== undefined && ev.data.key !== channel?.self) return;
			triggerResync();
		})
		: null;
	resyncEventsLive = true;
	function report(point) {
		if (!disposed && !commands?.center(point)) rpc._center.fireAndForget(...room, point, identity);
	}
	function cancelLeave() {
		leaveCancelled = true;
		if (leaveTimer !== null) { clearTimer(leaveTimer); leaveTimer = null; }
		stopStatus?.();
	}
	function dispose() {
		if (disposed) return;
		disposed = true;
		stopResyncEvents?.();
		keys?.destroy();
		commands?.destroy();
		if (!everSynced || typeof rpc._leave?.send !== 'function' || phase === 'disconnected' || phase === 'failed') {
			stopStatus?.();
			return;
		}
		const sendLeave = () => {
			leaveTimer = null;
			stopStatus?.();
			if (leaveCancelled) return;
			rpc._leave.send(...room, identity);
		};
		const scheduleLeave = () => {
			if (leaveCancelled) return;
			leaveTimer = setTimer(sendLeave, SMOOTH_LEAVE_DELAY_MS);
		};
		if (inFlightSync !== null) {
			inFlightSync.then(scheduleLeave, scheduleLeave);
		} else {
			scheduleLeave();
		}
	}
	try {
		channel = adapter.createSmoothChannel({ ...opts, transport, ...(keys && { resolveEntityKey: keys.resolveEntityKey }) });
		const result = opts.mode === 'pull'
			? SmoothEntity.pull(channel, status, report, center, events)
			: new SmoothEntity(channel, status, report, center, events);
		viewRef = result;
		result._ownTransport(dispose);
		return Object.assign(result, {
			sendAction(data) {
				if (!disposed && !commands?.action(data)) rpc._action.fireAndForget(...room, data, identity);
			}
		});
	} catch (error) {
		dispose();
		channel?.destroy();
		throw error;
	}
}
