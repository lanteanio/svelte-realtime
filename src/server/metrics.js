// @ts-check
import { monotonicNow, setIntervalTimer, clearIntervalTimer } from '../shared/runtime.js';
import { wireAssertionMetrics } from '../shared/assert.js';
import { state, registry } from './state.js';
import { _validPathRe } from './validate.js';
import { _IS_DEV } from './env.js';
import { _publishBackgroundGauges, _registerBackgroundMetrics, _bgClock, _bgDone, _bgInflight } from './background-metrics.js';
import { _publishRpcGauges } from './rpc-admission.js';
import { _assertPlainOption, _plainValue } from './plain-value.js';
import { diagnosticErrorMessage, emitOperationalEvent } from '../shared/diagnostic.js';

/**
 * Per-connection cohort cache: classify each socket ONCE (device/network/geo
 * class is a property of the client, not of any single call) and reuse the
 * label on every metric it produces. WeakMap so a closed socket drops its
 * entry with the socket.
 * @type {WeakMap<object, string>}
 */
const _cohortByWs = new WeakMap();

/** Closed connections can still have asynchronous RPC replies in flight. */
export const _rpcClosedSockets = new WeakSet();

/**
 * Delivery is a transport outcome, independent of handler success. Only
 * registered paths become labels; arbitrary caller paths share sentinels.
 * @param {unknown} path
 * @param {'delivered' | 'backpressure' | 'closed' | 'exception'} outcome
 */
export function _recordRpcDelivery(path, outcome) {
	const mi = state.metricsInstruments;
	if (!mi) return;
	mi.rpcDelivery.inc({ path: _registeredPathLabel(path), outcome });
}

/** @param {unknown} path @returns {string} */
export function _registeredPathLabel(path) {
	return path === '__batch__' ? path
		: typeof path !== 'string' || !_validPathRe.test(path) ? '__invalid__'
		: registry.has(path) ? _metricPath(path) : '__unknown__';
}

/**
 * Record a call answered before its path was resolved: a drain-window
 * `UNAVAILABLE`, a protocol rejection, an upload refused at admission. These
 * callers saw an error, so the RED series must count it like any other failure.
 * Each such exit returns right after this call, so the call is recorded once.
 * The client-supplied path labels the series only when it names a registered
 * function.
 * @param {unknown} path
 * @param {string} code
 * @param {any} [ws]
 */
export function _recordRejectedRpc(path, code, ws) {
	if (!state.metricsInstruments) return;
	_recordRpcMetrics(_registeredPathLabel(path), code, monotonicNow(), ws);
}

/**
 * Count a call RPC admission refused, by registered path, reason and scope.
 * The same call also counts as an `OVERLOADED` error through
 * `_recordRpcMetrics`.
 * @param {string} path - a registered path
 * @param {'concurrency_limit' | 'queue_full'} reason
 * @param {'connection' | 'route' | 'global'} scope
 */
export function _recordRpcOverload(path, reason, scope) {
	const mi = state.metricsInstruments;
	if (!mi || !mi.rpcOverloaded) return;
	mi.rpcOverloaded.inc({ path: _metricPath(path), reason, scope });
}

/** Distinct cohort labels seen, bounded so a buggy classifier cannot explode series cardinality. */
const _cohortSeen = new Set();
const _MAX_COHORTS = 16;

// Label-LENGTH bounds - a backstop, NOT the cardinality fix. The cardinality
// fold (collapsing an unregistered, client-controlled path to `__unknown__` and
// a malformed request to `__invalid__`) MUST happen at each emit site where
// registration is known - the RPC dispatch and the upload handler - because only
// there can a registered path be told from an attacker's arbitrary one. A short
// unregistered path folded here would still be one series per value, so a new
// emit site that forwards a raw client path must fold it before calling this.
// What this choke point guarantees is label SIZE: a non-string or over-length
// path/code can never bloat a label or slip through as a distinct long series.
// A registered rpc path is well under 96 chars and a framework/app error code
// well under 64; anything longer folds to a sentinel.
const _MAX_METRIC_PATH_LEN = 96;
const _MAX_METRIC_CODE_LEN = 64;

/** @param {any} p @returns {string} the path label, folded to a bounded sentinel when non-string or over-length */
function _metricPath(p) {
	if (typeof p !== 'string') return '__unknown__';
	return p.length <= _MAX_METRIC_PATH_LEN ? p : '__toolong__';
}

/** @param {string} c @returns {string} the code label, folded to a bounded sentinel when over-length */
function _metricCode(c) {
	return c.length <= _MAX_METRIC_CODE_LEN ? c : '__toolong__';
}

/**
 * Resolve the cohort label for a socket through the configured classifier.
 * `'unknown'` when no socket is in scope (guard paths that reject before a
 * connection is identified) or the classifier misbehaves; `'other'` once the
 * distinct-label bound is hit.
 * @param {any} ws
 * @returns {string}
 */
function _cohortOf(ws) {
	const mi = state.metricsInstruments;
	if (!ws || !mi || !mi.cohortFn) return 'unknown';
	let cohort = _cohortByWs.get(ws);
	if (cohort !== undefined) return cohort;
	try {
		const raw = _plainValue(mi.cohortFn(typeof ws.getUserData === 'function' ? ws.getUserData() : undefined), 'live.metrics: cohort');
		cohort = typeof raw === 'string' && raw.length > 0 && raw.length <= 32 ? raw : 'unknown';
	} catch {
		cohort = 'unknown';
	}
	if (!_cohortSeen.has(cohort)) {
		if (_cohortSeen.size >= _MAX_COHORTS) cohort = 'other';
		else _cohortSeen.add(cohort);
	}
	_cohortByWs.set(ws, cohort);
	return cohort;
}

/**
 * Record RPC metrics for any exit path. Call exactly once per RPC. When the
 * app configured a cohort classifier, every series carries the caller's
 * cohort label - never trust the aggregate: a p99 that looks healthy can hide
 * a cohort (old devices, cellular links, a far region) that is entirely
 * broken, because the fast majority drowns it. The unlabeled aggregate
 * remains derivable by summing.
 * @param {string} path
 * @param {string} code - error code, or empty string for success
 * @param {number} startTime - from monotonicNow(), or 0 to skip duration
 * @param {any} [ws] - the calling socket, for the cohort label (guard paths that reject pre-identification omit it)
 */
export function _recordRpcMetrics(path, code, startTime, ws) {
	const mi = state.metricsInstruments;
	if (!mi) return;
	// Bound both label values so no path/code can inflate series cardinality.
	path = _metricPath(path);
	if (code) code = _metricCode(code);
	const status = code ? 'error' : 'ok';
	if (mi.cohortFn) {
		const cohort = _cohortOf(ws);
		mi.rpcCount.inc({ path, status, cohort });
		if (code) mi.rpcErrors.inc({ path, code, cohort });
		if (startTime) mi.rpcDuration.observe({ path, cohort }, (monotonicNow() - startTime) / 1000);
		return;
	}
	mi.rpcCount.inc({ path, status });
	if (code) mi.rpcErrors.inc({ path, code });
	if (startTime) mi.rpcDuration.observe({ path }, (monotonicNow() - startTime) / 1000);
}

/**
 * Duration histogram bounds, in seconds with fractional bucket edges from 1 ms
 * to 10 s (the same list the adapter registers for its HTTP and upgrade
 * durations). Explicit bounds preserve this 1 ms to 10 s layout regardless
 * of a registry's configured defaultBuckets. Every duration histogram passes
 * this list explicitly because recorded samples cannot be rebucketed later.
 */
export const DURATION_BUCKETS_SECONDS = Object.freeze([
	0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1,
	0.25, 0.5, 1, 2.5, 5, 10
]);

/**
 * Opt-in Prometheus metrics integration. Instruments RPC calls, stream
 * subscriptions, and background work (`BACKGROUND_METRICS`). Disabled until
 * called. RPC reply delivery has its own bounded path/outcome counter, without
 * cohort labels.
 *
 * Call once at server start (e.g. the top of `src/hooks.ws.{js,ts}`).
 *
 * The registry is any object exposing:
 *   counter({ name, help, labelNames }) -> { inc(labels?) }
 *   histogram({ name, help, labelNames, buckets }) -> { observe(labels, value) }
 *   gauge({ name, help, labelNames }) -> { inc(), dec(), set?(labels, value) }
 * Durations are seconds; `buckets` carries the fractional-second bounds the
 * registry must honour (a registry adapter that drops them measures nothing).
 *
 * Options:
 * - `cohort(userData) => string`: stratify RPC execution series by client cohort
 *   (device class, network class, region - whatever your upgrade hook stashed
 *   on the connection's user data). Small cardinality REQUIRED: distinct
 *   labels are bounded at 16 (overflow folds into 'other'), classify once per
 *   connection. Never trust the aggregate - a healthy-looking p99 can hide a
 *   cohort that is entirely broken.
 * - `lifeline: true | { intervalMs }`: pause-aware scrape path. The registry
 *   output is pre-serialized on a background interval (default 5s, unref'd)
 *   into an in-memory snapshot, and the admin route `GET <adminPath>/metrics`
 *   serves THAT string - a scrape costs O(1) at request time, so it keeps
 *   answering (with a stamped snapshot age) while the process is melting
 *   under load instead of adding serialization work to the overloaded loop.
 *   Requires a registry with `serialize()` (the extensions `createMetrics()`
 *   has one) and the `realtime({ admin })` route for auth.
 *
 * See `docs/metrics.md` for a working example that pairs this with
 * `createMetrics()` from `svelte-adapter-uws-extensions/prometheus`.
 *
 * @param {any} registry - Object with counter, histogram, and gauge factories
 * @param {{ cohort?: (userData: any) => string, lifeline?: boolean | { intervalMs?: number } }} [options]
 */
const _liveMetrics = function metrics(registry, options = {}) {
	if (options.cohort !== undefined && typeof options.cohort !== 'function') {
		throw new Error('[svelte-realtime] live.metrics: cohort must be a function (userData) => string');
	}
	_assertPlainOption(options.cohort, 'live.metrics: cohort', 'Decide it in the upgrade hook and keep it in the user data.');
	// The extensions factories take name and help separately. Adapt them
	// once, including registrations made later by live.perfBudget. Never
	// retry a failed registration, which could already have created a series.
	if (typeof registry.serialize === 'function' && typeof registry.tokenEquals === 'function' &&
		typeof registry.mapTopic === 'function' && registry.counter.length >= 2 &&
		registry.histogram.length >= 2 && registry.gauge.length >= 2) {
		const source = registry;
		registry = {
			counter: ({ name, help, labelNames }) => source.counter(name, help, labelNames),
			gauge: ({ name, help, labelNames }) => source.gauge(name, help, labelNames),
			histogram: ({ name, help, labelNames, buckets }) => source.histogram(name, help, { labelNames, buckets }),
			serialize: () => source.serialize()
		};
	}
	const cohortFn = options.cohort || null;
	const rpcLabels = cohortFn ? ['path', 'status', 'cohort'] : ['path', 'status'];
	state.metricsInstruments = {
		registry,
		cohortFn,
		rpcCount: registry.counter({ name: 'svelte_realtime_rpc_total', help: 'Total RPC calls', labelNames: rpcLabels }),
		rpcDuration: registry.histogram({ name: 'svelte_realtime_rpc_duration_seconds', help: 'RPC call duration', labelNames: cohortFn ? ['path', 'cohort'] : ['path'], buckets: [...DURATION_BUCKETS_SECONDS] }),
		rpcErrors: registry.counter({ name: 'svelte_realtime_rpc_errors_total', help: 'Total RPC errors', labelNames: cohortFn ? ['path', 'code', 'cohort'] : ['path', 'code'] }),
		rpcOverloaded: registry.counter({ name: 'svelte_realtime_rpc_overloaded_total', help: 'RPC calls refused by admission', labelNames: ['path', 'reason', 'scope'] }),
		rpcInflight: registry.gauge({ name: 'svelte_realtime_rpc_inflight', help: 'RPC calls running in this process', labelNames: ['path'] }),
		rpcQueued: registry.gauge({ name: 'svelte_realtime_rpc_queued', help: 'RPC calls waiting for admission in this process', labelNames: ['path'] }),
		rpcDelivery: registry.counter({ name: 'svelte_realtime_rpc_delivery_total', help: 'RPC reply transport outcomes', labelNames: ['path', 'outcome'] }),
		streamGauge: registry.gauge({ name: 'svelte_realtime_stream_subscriptions', help: 'Active stream subscriptions', labelNames: [] }),
		cronCount: registry.counter({ name: 'svelte_realtime_cron_total', help: 'Total cron executions', labelNames: ['path', 'status'] }),
		lockWaiters: registry.gauge({ name: 'svelte_realtime_lock_waiters', help: 'Queued in-process lock callers', labelNames: [] }),
		lockEvents: registry.counter({ name: 'svelte_realtime_lock_events_total', help: 'Lock queue and execution events', labelNames: ['status'] }),
		docPeerRefusals: registry.counter({ name: 'svelte_realtime_doc_peer_refusals_total', help: 'Peer document merges refused by local document size or root-type limits', labelNames: ['source'] }),
		docRefusals: registry.counter({ name: 'svelte_realtime_doc_refusals_total', help: 'Document edits refused or sent back for another sync, by error code', labelNames: ['code'] }),
		uploadLimits: registry.counter({ name: 'svelte_realtime_upload_limits_total', help: 'Upload starts and chunks refused by a concurrency or buffer limit', labelNames: ['limit'] }),
		idempotencyCapacity: registry.counter({ name: 'svelte_realtime_idempotency_capacity_total', help: 'In-process idempotency admissions at a capacity limit, replaced or rejected', labelNames: ['outcome'] }),
		cronErrors: registry.counter({ name: 'svelte_realtime_cron_errors_total', help: 'Total cron errors', labelNames: ['path'] }),
		assertions: registry.counter({ name: 'svelte_realtime_assertion_violations_total', help: 'Production-assertion violations by category and severity', labelNames: ['category', 'severity'] }),
		webhookAdmissionDenied: registry.counter({ name: 'svelte_realtime_webhook_admission_denied_total', help: 'Outbound webhook deliveries refused before their first attempt', labelNames: [] }),
		deadLetterFailures: registry.counter({ name: 'svelte_realtime_webhook_dead_letter_failures_total', help: 'Failed webhook deliveries the dead-letter store could not persist', labelNames: [] }),
		smoothLateTicks: registry.counter({ name: 'svelte_realtime_smooth_ticks_late_total', help: 'Authoritative smooth ticks at least one period late', labelNames: [] }),
		smoothDroppedDebt: registry.histogram({ name: 'svelte_realtime_smooth_tick_dropped_debt_ticks', help: 'Authoritative tick deadlines discarded in a smooth debt drop', labelNames: [], buckets: [1, 8, 32, 120, 512, 2048] }),
		smoothOverrunBackoffs: registry.counter({ name: 'svelte_realtime_smooth_tick_overrun_backoffs_total', help: 'Authoritative smooth timer bursts that discarded debt and backed off', labelNames: [] }),
		..._registerBackgroundMetrics(registry)
	};
	state.metricsInstruments.lockWaiters.set?.(state.lockWaiterCount);
	_publishBackgroundGauges();
	_publishRpcGauges();
	wireAssertionMetrics((category, severity) => state.metricsInstruments.assertions.inc({ category, severity }));

	if (options.lifeline) {
		if (typeof registry.serialize !== 'function') {
			throw new Error('[svelte-realtime] live.metrics: the lifeline option requires a registry with serialize() (e.g. createMetrics() from svelte-adapter-uws-extensions/prometheus)');
		}
		const intervalMs = (typeof options.lifeline === 'object' && options.lifeline.intervalMs) || 5000;
		if (!Number.isFinite(intervalMs) || intervalMs < 100) {
			throw new Error('[svelte-realtime] live.metrics: lifeline.intervalMs must be a number >= 100');
		}
		state.metricsLifeline = { text: null, at: 0 };
		let rendering = false;
		const render = async () => {
			if (rendering) return;
			rendering = true;
			try {
				const text = await registry.serialize();
				state.metricsLifeline = { text: String(text), at: monotonicNow() };
			} catch { /* keep the last good snapshot */ } finally {
				rendering = false;
			}
		};
		void render();
		const timer = setIntervalTimer(render, intervalMs);
		if (timer && timer.unref) timer.unref();
	}
};

/**
 * Per-subsystem performance budget with drift tracking: declare how long a
 * subsystem is ALLOWED to take, measure what it ACTUALLY takes, and let the
 * dashboards render budget vs actual over time (the drift is the early
 * warning; the `exceeded` counter is the alert). Requires `live.metrics()`
 * to have been installed first.
 *
 * Emits, labeled by `subsystem`:
 * - `svelte_realtime_perf_budget_seconds` (gauge): the declared budget.
 * - `svelte_realtime_perf_actual_seconds` (histogram): observed durations.
 * - `svelte_realtime_perf_budget_exceeded_total` (counter): observations over budget.
 *
 * @param {string} subsystem - small-cardinality name ('tick', 'render', 'db')
 * @param {number} budgetMs
 * @returns {{ track(ms: number): void, measure<T>(fn: () => T): T }}
 */
const _livePerfBudget = function perfBudget(subsystem, budgetMs) {
	if (typeof subsystem !== 'string' || subsystem.length === 0 || subsystem.length > 64) {
		throw new Error('[svelte-realtime] live.perfBudget: subsystem must be a non-empty string (<= 64 chars)');
	}
	if (typeof budgetMs !== 'number' || !Number.isFinite(budgetMs) || budgetMs <= 0) {
		throw new Error('[svelte-realtime] live.perfBudget: budgetMs must be a positive number');
	}
	const mi = state.metricsInstruments;
	if (!mi || !mi.registry) {
		throw new Error('[svelte-realtime] live.perfBudget requires live.metrics(registry) to be installed first');
	}
	if (!mi.budgetGauge) {
		mi.budgetGauge = mi.registry.gauge({ name: 'svelte_realtime_perf_budget_seconds', help: 'Declared per-subsystem performance budget', labelNames: ['subsystem'] });
		mi.budgetActual = mi.registry.histogram({ name: 'svelte_realtime_perf_actual_seconds', help: 'Observed per-subsystem duration', labelNames: ['subsystem'], buckets: [...DURATION_BUCKETS_SECONDS] });
		mi.budgetExceeded = mi.registry.counter({ name: 'svelte_realtime_perf_budget_exceeded_total', help: 'Observations over the declared budget', labelNames: ['subsystem'] });
	}
	// The budget gauge needs a settable gauge (the extensions registry has
	// one); a minimal inc/dec-only registry still gets actual + exceeded.
	if (typeof mi.budgetGauge.set === 'function') mi.budgetGauge.set({ subsystem }, budgetMs / 1000);

	function track(ms) {
		if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return;
		mi.budgetActual.observe({ subsystem }, ms / 1000);
		if (ms > budgetMs) mi.budgetExceeded.inc({ subsystem });
	}

	return {
		track,
		measure(fn) {
			const start = monotonicNow();
			const out = fn();
			if (out && typeof (/** @type {any} */ (out).then) === 'function') {
				return /** @type {any} */ (out).then(
					(/** @type {any} */ v) => { track(monotonicNow() - start); return v; },
					(/** @type {any} */ err) => { track(monotonicNow() - start); throw err; }
				);
			}
			track(monotonicNow() - start);
			return out;
		}
	};
};

let _pollWarned = false;

/**
 * Push, not poll. This helper IS a polling loop (`fn` every `intervalMs`,
 * stop via the returned function) - but reaching for it earns a one-time dev
 * nudge toward the push-shaped primitive that almost always fits better:
 * `live.stream` with `invalidateOn` (re-run a loader when a topic publishes),
 * `live.derived` (recompute on source publishes), or `ctx.setAlarm()` (scheduled
 * per-room work). Polling burns CPU/DB on unchanged data and adds latency up
 * to a full interval; a publish costs nothing until something actually
 * changes. Production builds skip the warning.
 *
 * @param {() => void | Promise<void>} fn
 * @param {number} intervalMs
 * @returns {() => void} stop
 */
const _livePoll = function poll(fn, intervalMs) {
	if (typeof fn !== 'function') {
		throw new Error('[svelte-realtime] live.poll: fn must be a function');
	}
	if (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs) || intervalMs < 1) {
		throw new Error('[svelte-realtime] live.poll: intervalMs must be a positive number (ms)');
	}
	if (_IS_DEV && !_pollWarned) {
		_pollWarned = true;
		console.warn(
			'[svelte-realtime] live.poll: polling is an anti-pattern in a push system - it burns work on unchanged data ' +
			'and adds up to a full interval of latency. Prefer live.stream with invalidateOn (loader re-runs when a topic ' +
			'publishes), live.derived (recompute on source publishes), or ctx.setAlarm() (scheduled per-room work). ' +
			'This warning fires once per process.\n  See: https://svti.me/derived'
		);
	}
	const timer = setIntervalTimer(() => {
		const startedAt = _bgClock();
		_bgInflight('poll', 1);
		try {
			const out = fn();
			if (out && typeof (/** @type {any} */ (out).then) === 'function') {
				/** @type {any} */ (out).then(() => {
					_bgInflight('poll', -1);
					_bgDone('poll', startedAt, 'ok');
				}, (err) => {
					_bgInflight('poll', -1);
					_bgDone('poll', startedAt, 'error');
					emitOperationalEvent({
						source: 'svelte-realtime',
						component: 'server.poll',
						event: 'poll.tick.failed',
						severity: 'error',
						dataClass: 'application',
						message: 'A live.poll callback rejected; the interval remains active.',
						attributes: { error: diagnosticErrorMessage(err) }
					});
				});
			} else {
				_bgInflight('poll', -1);
				_bgDone('poll', startedAt, 'ok');
			}
		} catch (err) {
			_bgInflight('poll', -1);
			_bgDone('poll', startedAt, 'error');
			emitOperationalEvent({
				source: 'svelte-realtime',
				component: 'server.poll',
				event: 'poll.tick.failed',
				severity: 'error',
				dataClass: 'application',
				message: 'A live.poll callback threw; the interval remains active.',
				attributes: { error: diagnosticErrorMessage(err) }
			});
		}
	}, intervalMs);
	let stopped = false;
	return () => {
		if (stopped) return;
		stopped = true;
		clearIntervalTimer(timer);
	};
};

export function installMetrics(live) {
	live.metrics = _liveMetrics;
	live.perfBudget = _livePerfBudget;
	live.poll = _livePoll;
}
