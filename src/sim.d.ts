// Type declarations for the realtime deterministic simulation
// (svelte-realtime/sim).

export type CrdtConvergenceFault = 'ordered' | 'reorder-duplicate' | 'drop-update' | 'corrupt-update';

export interface CrdtConvergenceOptions {
	/** Reproduces transactions and delivery order. Default realtime-crdt-0. */
	seed?: string | number;
	/** Native peers, from 2 to 8. Default 3. */
	replicas?: number;
	/** Actual transactions, from replicas to 512. Default 48. */
	operations?: number;
	/** The final two modes deliberately break convergence and must return ok:false. */
	fault?: CrdtConvergenceFault;
	/** Optional test-server factory override (defaults to the active adapter's `/testing` export). */
	createTestServer?: (options: any) => Promise<any>;
}

export interface CrdtConvergenceState {
	map: Record<string, number>;
	array: string[];
	text: string;
}

export interface CrdtConvergenceResult {
	ok: boolean;
	seed: string;
	fault: CrdtConvergenceFault;
	executed: number;
	replicas: number;
	generatedUpdates: number;
	updateRequests: number;
	faulted: number;
	/** Received server update frames before local duplicate/reorder injection. */
	deliveries: number;
	failures: Array<{ replica: number; invariant: 'map-state' | 'array-state' | 'text-state' | 'replica-equality' }>;
	expected: CrdtConvergenceState;
	/** The authoritative server first, then each client replica. */
	actual: CrdtConvergenceState[];
	trace: Array<{ index: number; outcome: 'sent' | 'dropped' | 'corrupted' }>;
	digest: string;
	provenance: {
		node: string;
		realtime: { name: string; version: string };
		adapter: { name: string; version: string; entrySha256: string };
		yjs: { name: string; version: string; entrySha256: string };
		sources: Record<string, string>;
	};
}

/**
 * Run in an isolated Node >=22 process with the installed native adapter.
 * Accepts only loopback WebSocket peers at a random per-run path; needs no external service.
 * Executes genuine Yjs map, array and text edits through live.doc handlers.
 * Checks each state against an independent operation ledger as well as peers.
 * Await runs sequentially. Infrastructure failures reject, never count as a pass.
 */
export function runCrdtConvergence(config?: CrdtConvergenceOptions): Promise<CrdtConvergenceResult>;

/** A connected sim client (a thin wrapper over the testing harness client). */
export interface LiveSimClient {
	call(path: string, ...args: any[]): Promise<any>;
	subscribe(path: string, ...args: any[]): any;
	disconnect(): void;
}

/** The api passed to a scenario. */
export interface LiveSimApi {
	now(): number;
	rng(): number;
	connect(userData?: any): LiveSimClient;
	publish(topic: string, event: string, data?: any): boolean;
	/**
	 * Register the authoritative state that every subscriber must expose at the
	 * end, with the fields of a row in any order. It is compared with what the
	 * subscriber shows: what its loader returned with every event since merged in,
	 * by the key, `rowVersion` and merge kind of the stream. A topic without a
	 * subscriber is a `live.stream-unobserved` violation.
	 *
	 * `options` is no longer needed and is ignored.
	 */
	authoritative(topic: string, state: any, options?: { key?: string; rowVersion?: string }): void;
	/** Disable deterministic publish loss before exercising recovery. */
	clearFaults(): void;
	/** Publish a full-state `refreshed` recovery boundary. */
	recover(topic: string, state: any): boolean;
	/** Drain the microtask queue so async stream-init replies + publishes settle. */
	flush(): Promise<void>;
	/** Assert an RPC result; a mismatch is recorded as a `live.rpc-mismatch` violation. */
	expect(actual: any, expected: any, label: string): void;
}

export interface LiveSimConfig {
	/** Seed string; the same seed reproduces the run bit-for-bit. */
	seed?: string;
	clients?: number;
	events?: number;
	/** Simulated network loss on the publish path (all-or-nothing per publish). */
	chaos?: { dropRate: number } | null;
	/** Clear publish loss and send an authoritative snapshot in the default scenario. @default true */
	recoverAfterFault?: boolean;
	/** Override the default live module (echo RPC + `feed` stream). */
	module?: () => Record<string, any>;
	/** Override the default connect/echo/subscribe/publish scenario. */
	scenario?: (api: LiveSimApi, opts: {
		clients: number;
		events: number;
		chaos: { dropRate: number } | null;
		recoverAfterFault: boolean;
	}) => void | Promise<void>;
	gitCommit?: string;
}

export interface LiveSimResult {
	seed: string;
	gitCommit: string | null;
	config: {
		clients: number;
		events: number;
		chaos: { dropRate: number } | null;
		recoverAfterFault: boolean;
	};
	invariantViolations: Array<{ category: string; context: any }>;
	metrics: {
		clients: number;
		events: number;
		rpcChecks: number;
		chaosDropped: number;
		recoveryPublishes: number;
		authoritativeChecks: number;
		completeSubscribers: number;
	};
	/**
	 * How many comparisons the run made: RPC results, subscribers of one topic with
	 * each other, and subscribers with an authoritative state. 0 means that the
	 * scenario checked nothing, so a run without violations proves nothing.
	 */
	checks: number;
	/**
	 * Subscriptions that the server refused or had not answered when the run ended.
	 * They are not compared with anything.
	 */
	unansweredStreams: number;
	/** Per-subscriber received event sequences (for inspection + the replay gate). */
	clientFrames: any[][];
	finalState: {
		topics: string[];
		perTopic: Array<{
			topic: string;
			subscribers: number;
			events: number;
			authoritativeItems: number | null;
			completeSubscribers: number | null;
		}>;
		rpcChecks: number;
	};
	/** True only on a replayLiveSim result whose violations + state + frames + metrics matched. */
	reproduced?: boolean;
}

export function runLiveSim(config?: LiveSimConfig): Promise<LiveSimResult>;
export function replayLiveSim(reproducer: LiveSimResult): Promise<LiveSimResult>;

/** One run's compact outcome within a swarm (fatals/uncaught are always 0 for
 *  the realtime tier; kept for cross-tier shape parity). */
export interface LiveSimSwarmRun {
	seed: string;
	ok: boolean;
	faulted: boolean;
	fingerprint: string;
	violations: number;
	fatals: number;
	uncaught: number;
	violationCategories: string[];
	reproduced: boolean | null;
	/** See `LiveSimResult.checks`. */
	checks: number;
}

export interface LiveSimSwarmSummary {
	total: number;
	passed: number;
	failed: number;
	firstFailingSeed: string | null;
	failingSeeds: string[];
	faultMode: 'off' | 'on' | 'random';
	faulted: number;
	determinismChecks: number;
	determinismFailures: number;
	determinismFailingSeeds: string[];
	/** Seeds whose run compared nothing. They count as passed. */
	uncheckedSeeds: string[];
	gitCommit: string | null;
	/** False if a seed failed or did not reproduce, or if no seed ran at all. */
	ok: boolean;
}

export interface LiveSimSwarmConfig {
	seeds?: Array<string | number>;
	count?: number;
	startSeed?: number;
	base?: LiveSimConfig;
	faultMode?: 'off' | 'on' | 'random';
	/** Chaos profile applied when a run is faulted (default { dropRate: 0.2 }). */
	faultProfile?: { dropRate?: number };
	faultProbability?: number;
	checkRatio?: number;
	gitCommit?: string;
	onResult?: (run: LiveSimSwarmRun, index: number) => void;
}

export interface LiveSimSwarmResult {
	summary: LiveSimSwarmSummary;
	runs: LiveSimSwarmRun[];
}

export function runLiveSimSwarm(config?: LiveSimSwarmConfig): Promise<LiveSimSwarmResult>;

export const DEFAULT_LIVE_SEED: string;
export const FIXED_EPOCH: number;

// --- Lag-compensation ("deterministic netcode") sim --------------------------
// Drives the server-rewind shot-resolution path: a seeded latency-varying shot
// stream over a moving board must reproduce every hit bit-for-bit under one seed.

export interface SmoothSimConfig {
	/** Seed string; the same seed reproduces the run bit-for-bit. */
	seed?: string;
	/** Entity count (1 shooter + the rest targets); minimum 2. */
	entities?: number;
	/** Ticks of board motion recorded into the lag-comp ring. */
	ticks?: number;
	/** Shots fired in the seeded stream. */
	shots?: number;
	/** Tick interval (ms); sizes the ring and the cadence estimate. */
	tickMs?: number;
	/** The favor-shooter rewind cap (ms). */
	maxRewindMs?: number;
	/** Area-of-interest cull radius (position units). */
	radius?: number;
	/** Widen the shot lag past the reach and teleport a target mid-run, exercising
	 *  the reach clamp / window fallback / discontinuity guard. */
	faultMode?: boolean;
	/** Fold an extra value into each hit record (a hook to plant a non-determinism). */
	onHitTap?: (target: any, info: any) => any;
	gitCommit?: string;
}

export interface SmoothSimResult {
	seed: string;
	gitCommit: string | null;
	config: {
		entities: number;
		ticks: number;
		shots: number;
		tickMs: number;
		maxRewindMs: number;
		radius: number;
		faultMode: boolean;
	};
	invariantViolations: Array<{ category: string; context: any }>;
	metrics: {
		entities: number;
		ticks: number;
		shots: number;
		hits: number;
		dropped: number;
		injected: number;
		events: number;
	};
	/** Every resolved hit, nearest-first per shot (the determinism signal). */
	hitLog: Array<{
		key: string;
		dist: number;
		fraction: number;
		rewindAt: number;
		fallback: boolean;
		px: number;
		py: number;
		tap?: any;
	}>;
	/** Per-shot reach / rewind measurements (or `{ dropped: true }` for a replay-dropped shot). */
	shotResults: any[];
	finalState: {
		entities: number;
		ticks: number;
		shots: number;
		injected: number;
		events: number;
		hitCount: number;
	};
	/** True only on a replaySmoothSim result whose violations + state + hits + shots + metrics matched. */
	reproduced?: boolean;
}

export function runSmoothSim(config?: SmoothSimConfig): Promise<SmoothSimResult>;
export function replaySmoothSim(reproducer: SmoothSimResult): Promise<SmoothSimResult>;

export interface SmoothSimSwarmRun {
	seed: string;
	ok: boolean;
	faulted: boolean;
	fingerprint: string;
	violations: number;
	fatals: number;
	uncaught: number;
	violationCategories: string[];
	reproduced: boolean | null;
	hits: number;
}

export interface SmoothSimSwarmSummary {
	total: number;
	passed: number;
	failed: number;
	firstFailingSeed: string | null;
	failingSeeds: string[];
	faultMode: 'off' | 'on' | 'random';
	faulted: number;
	determinismChecks: number;
	determinismFailures: number;
	determinismFailingSeeds: string[];
	gitCommit: string | null;
	ok: boolean;
}

export interface SmoothSimSwarmConfig {
	seeds?: Array<string | number>;
	count?: number;
	startSeed?: number;
	base?: SmoothSimConfig;
	faultMode?: 'off' | 'on' | 'random';
	faultProbability?: number;
	checkRatio?: number;
	gitCommit?: string;
	onResult?: (run: SmoothSimSwarmRun, index: number) => void;
}

export interface SmoothSimSwarmResult {
	summary: SmoothSimSwarmSummary;
	runs: SmoothSimSwarmRun[];
}

export function runSmoothSimSwarm(config?: SmoothSimSwarmConfig): Promise<SmoothSimSwarmResult>;

export const DEFAULT_SMOOTH_SEED: string;

// - Golden-set regression gate ------------------------------------------------

/** One committed golden: a seed's structural fingerprint + a triage digest. */
export interface SimGoldenEntry {
	seed: string;
	/** Drift budget weight; 0 = watch-list (reported, never gates). @default 1 */
	weight: number;
	fingerprint: string;
	digest: {
		violations: number;
		fatals: number;
		uncaught: number;
		violationCategories: string[];
		faulted: boolean;
	};
}

/** A committed golden corpus: entries plus the swarm config they are only comparable under. */
export interface SimGoldenCorpus {
	schemaVersion: 1;
	gitCommit: string | null;
	recordedAt: string | null;
	swarm: object | null;
	entries: SimGoldenEntry[];
}

/** One drifted seed in a golden check: the recorded vs the freshly-observed
 *  fingerprint + digest, for triage. */
export interface SimGoldenDrift {
	seed: string;
	weight: number;
	/** `unreproduced`: the recorded fingerprint, but a replay of the seed gave another outcome. */
	kind: 'changed' | 'missing' | 'unreproduced';
	golden: { fingerprint: string; digest: SimGoldenEntry['digest'] };
	/** null when the seed was missing from the run. */
	actual: { fingerprint: string; digest: SimGoldenEntry['digest'] } | null;
}

/** The result of checking a corpus against a fresh swarm. */
export interface SimGoldenReport {
	/** True iff something was compared under the same config, driftWeight <= maxDriftWeight and no new seed failed. */
	ok: boolean;
	totalWeight: number;
	driftWeight: number;
	maxDriftWeight: number;
	/** Drifted seeds, sorted weight-desc then seed. */
	drifts: SimGoldenDrift[];
	/** Seeds that failed or did not reproduce in the run and are not in the corpus. */
	newFailures: Array<{ seed: string; violations: number; fatals: number; uncaught: number; violationCategories: string[]; reproduced: boolean | null }>;
	/** Non-null when the run's swarm config is incomparable to the corpus, or the corpus is empty. */
	configMismatch: string | null;
	counts: { changed: number; missing: number; added: number; matched: number };
}

/**
 * Project a swarm result (live or smooth) into a committable golden corpus. Pure.
 */
export function buildSimGoldens(
	swarmResult: LiveSimSwarmResult | SmoothSimSwarmResult,
	opts?: { weights?: Record<string, number>; gitCommit?: string | null; recordedAt?: string | null; swarm?: object | null }
): SimGoldenCorpus;

/** Compare a golden corpus against a fresh swarm result (weighted drift gate). Pure. */
export function checkSimGoldens(
	golden: SimGoldenCorpus,
	swarmResult: LiveSimSwarmResult | SmoothSimSwarmResult,
	opts?: { maxDriftWeight?: number }
): SimGoldenReport;
