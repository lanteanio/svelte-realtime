import type { Readable } from 'svelte/store';

export interface SmoothCenterOptions {
	/** Minimum Euclidean distance from the last transmitted center, in world units. Defaults to zero. */
	minDelta?: number;
	/** Minimum interval between sends. The latest eligible center is delivered at the trailing edge. Defaults to zero. */
	minIntervalMs?: number;
}

/** One discrete event delivered to a {@link SmoothEntity.onEvent} handler. */
export interface SmoothEvent<Data = any> {
	/** The event type passed to `ctx.emitEvent(type, ...)`. */
	type: string;
	/** The correlation key: `<commandId>:<ordinal>` by default, or an explicit
	 * `opts.key`. The optimistic and authoritative copies of one event share it,
	 * so a handler that receives both can match them. */
	key: string;
	/** The payload passed to `ctx.emitEvent(type, data)`. */
	data: Data;
	/** The id of the command whose `apply` emitted the event. */
	id: number;
	/** `'local'` for the optimistic copy delivered when the command was issued;
	 * `'server'` for the authoritative broadcast. */
	origin: 'local' | 'server';
}

/**
 * The render freshness of a remote entity: `'live'` (position covered by real
 * samples), `'coasting'` (dead-reckoned past the newest sample, within the
 * extrapolation cap), or `'stale'` (extrapolation exhausted - frozen on stale
 * data). Read via {@link SmoothEntity.freshness} or off a `remote` state under
 * {@link SMOOTH_FRESHNESS}.
 */
export type SmoothFreshness = 'live' | 'coasting' | 'stale';

/**
 * Coordinates are interpolated separately from the uncloned authoritative state.
 * Before samples exist for a positional key, x and y are raw (NaN for a missing
 * numeric y) and freshness is undefined. Non-positional states have two NaNs.
 * Treat state as read-only.
 */
export type SmoothRemoteVisitor<State = any> = (
	key: string, x: number, y: number, state: State, freshness: SmoothFreshness | undefined
) => void;

/** The channel reuses this view and its local record. Read them before the
 * next sample or destroy. The predicted state is borrowed, never cloned. */
export interface SmoothSample<State = any> {
	readonly local: {
		readonly state: State | null;
		readonly x: number;
		readonly y: number;
		readonly positional: boolean;
	};
	readonly changed: boolean;
	readonly remoteCount: number;
	readonly renderTime: number;
}

/** The application owns the render loop and must sample to flush commands. */
export interface SmoothPullView<State = any, Command = any>
	extends Omit<SmoothEntity<State, Command>, 'local' | 'remote' | 'freshness'> {
	/** Advance one frame using the channel clock. Reuse the optional visitor. */
	sample(visitor?: SmoothRemoteVisitor<State>): SmoothSample<State>;
	/** Visit remotes at the last sample time without advancing another frame. */
	forEachRemote(visitor: SmoothRemoteVisitor<State>): void;
}

/** Opt in to acknowledged batches and application actions on a shared binding. */
export interface SmoothBinaryCommands {
	version: 2;
	/** Include up to 16 previously sent commands. Positive values force absolute ids. */
	redundantCommands?: number;
	/** Always transmit the first command id in full. */
	absolute?: boolean;
}

interface SmoothBaseOptions<State, Command = any> {
	/** Shared simulation step (the same module the server applies). */
	apply?: (state: State, cmd: Command, ctx?: any) => State;
	initial?: State;
	/** Divergence measure for reconciliation corrections; defaults to Euclidean distance on x/y. */
	computeError?: (before: State, after: State) => number;
	/** Divergence at or below this snaps silently; above it eases over `smoothTimeMs`. */
	errorThreshold?: number;
	/** Correction easing window in ms; 0 always snaps. */
	smoothTimeMs?: number;
	/** Maximum unacknowledged command window size. */
	windowCap?: number;
	/** Maximum unacknowledged command age in ms. */
	windowMaxAgeMs?: number;
	/** Remote interpolation delay in ms, or `'auto'`. */
	interpolationMs?: 'auto' | number;
	/** Hard cap on dead-reckoning extrapolation in ms. */
	extrapolateMs?: number;
	/** Remote sample gap treated as a discontinuity and snapped, in ms. */
	snapGapMs?: number;
	/** Teleport detection speed threshold in world units/sec, `'auto'`, or `0`. */
	snapSpeedPerSec?: 'auto' | number;
	/** Authority frame silence threshold before reporting `stalled`, in ms. */
	stallMs?: number;
	/** Remote reconnect/resync easing duration in ms; 0 snaps. */
	resumeEaseMs?: number;
	/** Decode application bytes before optional wire.state.unpack. Copy bytes to retain them. */
	decodeBinary?: (bytes: Uint8Array) => any;
	/** Maximum command flushes per second. Prediction still runs for every input. */
	cmdRate?: number;
	/** Wire boundary codecs shared with the server smooth topic. */
	wire?: {
		state?: { pack: (state: State) => any; unpack: (packed: any) => State };
		command?: { pack: (cmd: Command) => any; unpack: (packed: any) => Command };
	};
	/** True retains v1. A v2 request uses JSON until a compatible binding is live. */
	binaryCommands?: boolean | SmoothBinaryCommands;
	center?: SmoothCenterOptions;
}

export interface SmoothOptions<State = any, Command = any> extends SmoothBaseOptions<State, Command> {
	mode?: 'push' | 'pull';
}

/** A generated view can also send an application-defined, unpredicted action. */
export type SmoothGeneratedView<T> = T & { sendAction(data: unknown): void };

/** The generated smooth factory defaults to reactive push snapshots. */
export interface SmoothFactory {
	<State = any, Command = any>(...args: [...any[], options: SmoothOptions<State, Command> & { mode: 'pull' }]): SmoothGeneratedView<SmoothPullView<State, Command>>;
	<State = any, Command = any>(...args: [...any[], options: SmoothOptions<State, Command> & { mode?: 'push' }]): SmoothGeneratedView<SmoothEntity<State, Command>>;
	<State = any, Command = any>(...args: [...any[], options: SmoothOptions<State, Command>]): SmoothGeneratedView<SmoothEntity<State, Command> | SmoothPullView<State, Command>>;
	/** A separately declared options object's mode may widen to string. */
	<Mode extends string, State = any, Command = any>(...args: [...any[], options: SmoothBaseOptions<State, Command> & { mode: Mode } & (string extends Mode ? unknown : never)]): SmoothGeneratedView<SmoothEntity<State, Command> | SmoothPullView<State, Command>>;
}

/**
 * Symbol key under which each remote frame state carries its {@link SmoothFreshness}.
 * A Symbol, so it never collides with an app field and stays invisible to JSON;
 * read `state[SMOOTH_FRESHNESS]` on a `remote` entry to dim or flag a coasted or
 * stalled entity. Absent on non-positional states.
 */
export const SMOOTH_FRESHNESS: unique symbol;

/**
 * Reactive view over one smoothed entity channel: instant local input
 * (predicted, server-reconciled) plus interpolated remote entities, read
 * through runes at display rate. Constructed by the generated `smooth(...)`
 * factory on a `live.smooth()` export; the app passes its shared `apply`
 * and starting state at the call site:
 *
 * ```svelte
 * <script>
 *   import { shape } from '$live/board';
 *   import { apply } from '$live/board.shared.js';
 *
 *   const view = shape.smooth(boardId, { apply, initial: { x: 0, y: 0 } });
 *   $effect(() => () => view.destroy());
 * </script>
 *
 * <Box x={view.local.x} y={view.local.y} />
 * {#each [...view.remote] as [key, s] (key)}
 *   <Box x={s.x} y={s.y} ghost />
 * {/each}
 * ```
 *
 * Requires Svelte 5 (the view is a rune class).
 */
export class SmoothEntity<State = any, Command = any> {
	/** Bind a channel created with mode 'pull' without registering onFrame. */
	static pull<State = any, Command = any>(channel: any, status?: Readable<string>, reportCenter?: (center: { x: number; y: number } | null) => void, center?: SmoothCenterOptions, events?: Readable<{ topic: string; event: string; data: any } | null>): SmoothPullView<State, Command>;
	constructor(channel: any, status?: Readable<string>, reportCenter?: (center: { x: number; y: number } | null) => void, center?: SmoothCenterOptions, events?: Readable<{ topic: string; event: string; data: any } | null>);
	/** The rendered local state: predicted, with corrections eased in. */
	readonly local: State;
	/** Remote entities, keyed by entity key, positions interpolated. Each
	 * positional state also carries its {@link SmoothFreshness} under the
	 * {@link SMOOTH_FRESHNESS} Symbol key. */
	readonly remote: Map<string, State>;
	/** The connection status passthrough: 'connecting' | 'open' | 'suspended' |
	 * 'disconnected' | 'failed' (idle before the first value). */
	readonly status: string;
	/** True while prediction is killed pending recovery (also folds into
	 * the shared `health` store as 'degraded'). */
	readonly overflowed: boolean;
	/** True while the remote world is stalled: no inbound authority frame past the
	 * channel's stall window while entities are tracked (a blackout on a still-open
	 * socket). Also folds into the shared `health` store as 'degraded'. */
	readonly stalled: boolean;
	/** The render freshness of remote entity `key` this frame, or `undefined` for
	 * an absent or non-positional entity. */
	freshness(key: string): SmoothFreshness | undefined;
	/** The caller's own entity key, once the server announced it. */
	readonly self: string | null;
	/** Submit one command: instant locally, authoritative on the server.
	 * Returns the command id. */
	command(cmd: Command): number;
	/** Fire a shot: a fire-and-forget, non-predicted command the server resolves
	 * against the rewound world (lag compensation on a `hitTest` topic). Unlike
	 * `command` it never enters the prediction ring - a shot owns no entity state -
	 * and its outcome arrives as a discrete `onEvent` (a hit), not a reconciliation.
	 * Inert on a topic declared without `hitTest`.
	 *
	 * `options.rt` supplies the render instant the app actually drew the world
	 * at, on the synced server axis (`view.now() - heldMs` for a deliberately
	 * delayed send), replacing the stamp computed at call time. It is how an app
	 * widens the rewind it asks for and exercises the server's `maxRewindMs`
	 * ceiling; an older instant only asks for more rewind, so a shooter still
	 * cannot fake a lower latency. Ignored without lag compensation and during
	 * cold start; a non-finite value falls back to the computed stamp. */
	shoot(cmd: Command, options?: { rt?: number }): void;
	/** The estimated server wall-clock time - the stamp for compensated
	 * action arguments. */
	now(): number;
	/** Re-request the authoritative catalog. */
	resync(): void;
	/** Report this view's area-of-interest center to the server (a spectator /
	 * free-cam whose view is not its own entity). Overrides the own-entity default
	 * until `clearCenter()`; an unchanged center is dropped. Inert on a topic
	 * declared without `interest`. */
	reportCenter(x: number, y: number): void;
	/** Drop a reported center, reverting culling to the own-entity default. */
	clearCenter(): void;
	/** Subscribe to the entity's discrete one-shot events (`ctx.emitEvent`):
	 * `origin:'local'` the frame the owner's command was issued, `origin:'server'`
	 * for the authoritative broadcast. Returns an unsubscribe. Events are not
	 * buffered - subscribe before the first command to catch its fires. */
	onEvent(handler: (event: SmoothEvent) => void): () => void;
	/** Stop the frame loop and release the channel. */
	destroy(): void;
}
