// @ts-check
import { isNativeError } from 'node:util/types';
import { checkUrl } from 'svelte-adapter-uws/safe-url';
import { createRetryBudget, createWebhookAdmission, createWebhookBreaker } from 'svelte-adapter-uws/plugins/webhooks';
import { _redactUrl, _replayWebhookOut } from './webhook-out.js';
import { state, _webhookOutById } from './state.js';
import { createDeadLetterStore, _isMemoryDeadLetterStore } from './dead-letter.js';
import { reportUnsharedState } from './deployment-error.js';
import { _policiesSettled } from './lazy.js';
import { UNSEQUENCED } from './publish-helpers.js';
import { _publishTransformedAndRedacted } from './ctx.js';
import { _MAX_TIMER_DELAY_MS } from '../shared/function-timeout.js';
import { LiveError } from './live-error.js';
import { _isSharedTopic, _validateScope, _sharedTopic, _assertLogicalSharedTopic, _SHARED_TOPIC_NS } from './tenant.js';
import { emitOperationalEvent } from '../shared/diagnostic.js';
import { _validateLaneLimit } from './work-lane.js';
import { _bgClock, _bgCount, _bgDone, _bgInflight, _bgDeadLetterChanged } from './background-metrics.js';
import { _checkOptionNames } from './option-names.js';

/** Webhook configs whose `verify` was reported for returning nothing. @type {WeakSet<object>} */
const _reportedSilentVerify = new WeakSet();

async function _handleInboundWebhook(req, config, topic) {
	let event;
	try {
		event = await config.verify({ body: req.body, headers: req.headers });
	} catch {
		return { status: 400, body: 'Verification failed' };
	}
	// A failed check in the form of a value. An empty header makes a chain such as
	// headers['x-signature'] && check(...) answer '', and with ?.length 0.
	if (!event || event instanceof Error || (typeof event === 'object' && isNativeError(event))) {
		if (event === undefined && !_reportedSilentVerify.has(config)) {
			_reportedSilentVerify.add(config);
			emitOperationalEvent({
				source: 'svelte-realtime', component: 'server.webhook', event: 'webhook.verify.no-event', severity: 'warn', dataClass: 'operational',
				message: 'live.webhook verify returned nothing, so the request was refused with 400. Return the verified event, or true when transform does not need it.'
			});
		}
		return { status: 400, body: 'Verification failed' };
	}

	const mapped = await config.transform(event);
	if (!mapped) return { status: 200, body: 'Ignored' };

	if (req.platform) {
		// The first request can arrive before the server is ready.
		const policies = _policiesSettled();
		if (policies !== null) await policies;
		_publishTransformedAndRedacted(req.platform, topic, mapped.event, mapped.data, UNSEQUENCED);
	}
	return { status: 200, body: 'OK' };
}

/**
 * Create a webhook-to-stream bridge.
 *
 * Webhooks are server-only utilities; the Vite plugin marks them as known
 * exports (so they are not flagged as "not wrapped in live()") but does NOT
 * generate a SvelteKit `+server.js` endpoint. Wire one yourself by importing
 * the exported handler and calling its `.handle({ body, headers, platform })`
 * inside a POST handler. See docs/webhooks.md for the canonical example.
 *
 * @param {string} topic - Topic to publish events to
 * @param {{ verify: (req: { body: string, headers: Record<string, string> }) => any, transform: (event: any) => { event: string, data: any } | null }} config
 * @returns {any}
 */
export const _webhookRegister = function webhook(topic, config) {
	_checkOptionNames('live.webhook', config);
	const scope = _validateScope(config?.scope);
	let wireTopic = topic;
	if (scope === 'shared') {
		_assertLogicalSharedTopic(topic);
		wireTopic = _sharedTopic(topic);
	} else if (typeof topic === 'string' && topic.startsWith(_SHARED_TOPIC_NS)) {
		throw new LiveError('INVALID_REQUEST', 'Reserved topic prefix');
	}
	const handler = {
		__isWebhook: true,
		__webhookTopic: wireTopic,
		__webhookScope: scope,
		__verify: config.verify,
		__transform: config.transform,

		/**
		 * Handle an incoming webhook request.
		 * Call this from a SvelteKit +server.js POST handler.
		 *
		 * @param {{ body: string, headers: Record<string, string>, platform: any }} req
		 * @returns {{ status: number, body?: string }}
		 */
		async handle(req) {
			const trace = req.platform?.trace;
			if (!trace?.enabled) return _handleInboundWebhook(req, config, wireTopic);
			return trace.run('realtime.webhook.inbound', {
				kind: 'server',
				parent: trace.extract(req.headers),
				attributes: { 'messaging.system': 'webhook', 'messaging.operation': 'receive' }
			}, () => _handleInboundWebhook(req, config, wireTopic));
		}
	};

	return handler;
};

/**
 * Webhook namespace. `live.webhooks.inbound(topic, config)` is `live.webhook`
 * (bridge an external HTTP webhook into a topic). `live.webhooks.outbound(
 * sources, config)` fires an outbound HTTP webhook when any source topic
 * publishes: leader-gated (pass `realtime({ bus, leader })` for cluster dedup;
 * without a leader every worker fires, same as cron; while nobody leads, events
 * are skipped for good), retried with backoff,
 * optionally HMAC-signed, with an `idempotency-key` header so receivers can
 * dedup to effectively-once. The target URL is SSRF-checked (strict by default)
 * at definition time for a static url and again at fire time for a dynamic url.
 * Both directions are server-only; the flat `live.webhook` stays as a permanent
 * back-compat alias.
 */
export const _webhooksOutboundRegister = function outbound(sources, config) {
	_checkOptionNames('live.webhooks.outbound', config);
	if (!Array.isArray(sources) || sources.length === 0) {
		throw new Error('[svelte-realtime] live.webhooks.outbound: sources must be a non-empty array of topic names');
	}
	const scope = _validateScope(config?.scope);
	let watchedSources = sources;
	if (scope === 'shared') {
		watchedSources = sources.map((s) => {
			_assertLogicalSharedTopic(s);
			return _sharedTopic(s);
		});
	} else {
		for (const s of sources) {
			if (typeof s === 'string' && s.startsWith(_SHARED_TOPIC_NS)) {
				throw new LiveError('INVALID_REQUEST', 'Reserved topic prefix');
			}
		}
	}
	if (!config || (typeof config.url !== 'string' && typeof config.url !== 'function')) {
		throw new Error('[svelte-realtime] live.webhooks.outbound: config.url must be a string or a (event, data) => string function');
	}
	if (config.validateUrl !== undefined && typeof config.validateUrl !== 'function') {
		throw new Error('[svelte-realtime] live.webhooks.outbound: validateUrl must be a function');
	}
	if (config.resolve !== undefined && typeof config.resolve !== 'function') {
		throw new Error('[svelte-realtime] live.webhooks.outbound: resolve must be a function');
	}
	if (config.urlMode !== undefined && config.urlMode !== 'strict' && config.urlMode !== 'allowlist' && config.urlMode !== 'off') {
		throw new Error("[svelte-realtime] live.webhooks.outbound: urlMode must be 'strict', 'allowlist', or 'off'");
	}
	// The adapter refuses every URL while the prefix cannot be read. Say so at
	// the start, also when `url` is a function that is first asked at an event.
	if (config.urlMode !== 'off' && checkUrl('https://example.com/', { nat64Prefix: config.nat64Prefix }).reason === 'invalid-nat64-prefix') {
		throw new Error("[svelte-realtime] live.webhooks.outbound: nat64Prefix must be an IPv6 address, a slash and one of 32, 40, 48, 56, 64, 96, such as '64:ff9b::/96'");
	}
	if (config.secret !== undefined && (typeof config.secret !== 'string' || config.secret.length === 0)) {
		throw new Error('[svelte-realtime] live.webhooks.outbound: secret must be a non-empty string');
	}
	if (config.previousSecret !== undefined) {
		if (typeof config.previousSecret !== 'string' || config.previousSecret.length === 0) {
			throw new Error('[svelte-realtime] live.webhooks.outbound: previousSecret must be a non-empty string');
		}
		if (config.secret === undefined) {
			throw new Error('[svelte-realtime] live.webhooks.outbound: previousSecret requires secret (the current key) to be set');
		}
	}
	_validateDelay('timeoutMs', config.timeoutMs, 1);
	_validateDelay('callbackTimeoutMs', config.callbackTimeoutMs, 1);
	_validateDelay('retry.initialDelayMs', config.retry?.initialDelayMs, 0);
	_validateDelay('retry.maxDelayMs', config.retry?.maxDelayMs, 0);
	_validateLaneLimit('live.webhooks.outbound', 'maxConcurrent', config.maxConcurrent, 1);
	_validateLaneLimit('live.webhooks.outbound', 'maxQueued', config.maxQueued, 0);
	// Fail fast on a static url: the always-on scheme gate plus, in
	// strict/allowlist mode, the literal range floor are checked at definition
	// time so a misconfigured endpoint is caught at boot, not on the first
	// event. A custom validateUrl can only narrow the allowed set, so it is
	// not run here (it is awaited at fire time alongside the DNS-resolved
	// re-check); a static url that fails the floor is blocked regardless.
	if (typeof config.url === 'string') {
		const base = checkUrl(config.url, { mode: config.urlMode || 'strict', allow: config.allow, nat64Prefix: config.nat64Prefix });
		if (!base.safe) {
			throw new Error(
				`[svelte-realtime] live.webhooks.outbound: url "${_redactUrl(config.url)}" is blocked (${base.reason}) - it points inside the trust boundary or uses a non-http(s) scheme. ` +
				"Use urlMode: 'allowlist' with allow: [...] for a public host, or urlMode: 'off' with a validateUrl that allows exactly your endpoint to reach a private one."
			);
		}
	}
	return {
		__isWebhookOut: true,
		__webhookOutScope: scope,
		__webhookOutSources: watchedSources,
		__webhookOutConfig: config
	};
};

/**
 * A longer delay overflows the timer, which then fires after 1 ms.
 * @param {string} name @param {unknown} value @param {number} min
 */
function _validateDelay(name, value, min) {
	if (value === undefined) return;
	if (typeof value !== 'number' || !(value >= min && value <= _MAX_TIMER_DELAY_MS)) {
		throw new Error('[svelte-realtime] live.webhooks.outbound: ' + name + ' must be a number from ' + min + ' to ' + _MAX_TIMER_DELAY_MS);
	}
}

/** The in-process gate stays warm across repeated calls with admission: true. */
let _defaultWebhookAdmission = null;

/**
 * Configure the outbound-webhook plane.
 *
 * `deadLetter` enables the dead-letter store that retains UNDELIVERABLE
 * outbound-webhook events (retry-exhausted, SSRF-blocked, etc.) for admin
 * inspection + replay, instead of reporting then dropping them. Off by default -
 * a DLQ retains attacker-influenced event data, so it is opt-in.
 *
 * `admission` gates first attempts. The adapter charges one unit per pinned
 * destination address on the initial hop. Redirects cost no additional units.
 * It awaits take(destination). False (including a Redis integer zero) refuses,
 * and a throwing gate admits.
 * A refusal is reported with zero attempts. Enable deadLetter to keep the event
 * for replay, which checks admission again.
 *
 * `budget` rations retry AMPLIFICATION so a storm of failing deliveries to one
 * endpoint cannot launch unbounded retry work. `breaker` ejects a persistently-failing endpoint:
 * an open circuit fast-fails to the dead-letter store without touching the
 * network, and heals after a probe succeeds. Both are keyed by the webhook's
 * registration id, so one endpoint cannot trip or starve another. Off by
 * default.
 *
 * Each option takes `true` for the built-in single-instance default (an
 * in-memory store / an in-process token bucket / an in-process breaker), an
 * instance for a cluster (e.g. a Redis dead-letter store, or a shared
 * budget/breaker coordinator) for cross-instance durability, or `false`/`null`
 * to disable. Also wired from `realtime({ webhooks: { deadLetter, admission,
 * budget, breaker } })`.
 *
 * @param {{ deadLetter?: boolean | object | null, admission?: boolean | import('svelte-adapter-uws/plugins/webhooks').WebhookAdmission | null, budget?: boolean | object | null, breaker?: boolean | object | null }} [config]
 */
export function configureWebhooks(config = {}) {
	if (config.deadLetter && _webhookOutById.size) {
		const next = config.deadLetter === true ? state.webhookDeadLetter ?? createDeadLetterStore() : config.deadLetter;
		for (const entry of _webhookOutById.values()) _checkSharedDeadLetters(entry.sources, next);
	}
	if (config.deadLetter !== undefined) {
		if (config.deadLetter === true) {
			if (!state.webhookDeadLetter) state.webhookDeadLetter = createDeadLetterStore();
		} else if (config.deadLetter && typeof config.deadLetter === 'object') {
			state.webhookDeadLetter = config.deadLetter;
		} else {
			state.webhookDeadLetter = null;
		}
		if (_isMemoryDeadLetterStore(state.webhookDeadLetter)) {
			reportUnsharedState('dead-letters',
				'Each worker keeps its own list of undelivered webhooks, so getDeadLetter() and replayDeadLetter() find only those of the worker that answers. ' +
				'Pass deadLetter: createDeadLetter(redis) from svelte-adapter-uws-extensions/redis/dead-letter or /postgres/dead-letter, or run one worker.');
		}
		_bgDeadLetterChanged();
	}
	if (config.admission !== undefined) {
		const gate = config.admission;
		if (gate === true) {
			_defaultWebhookAdmission ??= createWebhookAdmission();
			state.webhookAdmission = _defaultWebhookAdmission;
		} else {
			if (gate !== false && gate !== null && (typeof gate !== 'object' || typeof gate.take !== 'function')) {
				throw new Error('[svelte-realtime] configureWebhooks({ admission }): an admission gate must have a take(destination) method (or pass true for the built-in)');
			}
			_defaultWebhookAdmission = null;
			state.webhookAdmission = gate || null;
		}
	}
	if (config.budget !== undefined) {
		if (config.budget === true) {
			if (!state.webhookBudget) state.webhookBudget = createRetryBudget();
		} else if (config.budget && typeof config.budget === 'object') {
			if (typeof config.budget.take !== 'function') {
				throw new Error('[svelte-realtime] configureWebhooks({ budget }): a budget must have a take(key) method (or pass true for the built-in)');
			}
			state.webhookBudget = config.budget;
		} else {
			state.webhookBudget = null;
		}
	}
	if (config.breaker !== undefined) {
		if (config.breaker === true) {
			if (!state.webhookBreaker) state.webhookBreaker = createWebhookBreaker();
		} else if (config.breaker && typeof config.breaker === 'object') {
			const b = config.breaker;
			if (typeof b.guard !== 'function' || typeof b.success !== 'function' || typeof b.failure !== 'function') {
				throw new Error('[svelte-realtime] configureWebhooks({ breaker }): a breaker must have guard(key), success(key), and failure(err, key) methods (or pass true for the built-in)');
			}
			state.webhookBreaker = b;
		} else {
			state.webhookBreaker = null;
		}
	}
}

/**
 * The configured dead-letter store, or `null` when capture is off. Read it to
 * inspect or replay undeliverable outbound-webhook events from app code; the
 * admin route uses the same store.
 * @returns {any}
 */
export function getDeadLetter() {
	return state.webhookDeadLetter;
}

// One replay call re-fires at most this many records (the default matches the
// list endpoint's default page). Replayed records leave the queue, so a larger
// replay calls again; naming records by id covers a precise selection. A single
// privileged call cannot turn the whole queue into third-party traffic and an
// unbounded result array.
const _REPLAY_DEFAULT_LIMIT = 100;
const _REPLAY_MAX_LIMIT = 1000;
const _REPLAY_MAX_INITIATOR = 128;

const _REPLAY_OPTIONS = ['topic', 'ids', 'dryRun', 'limit', 'initiator'];

/** @param {string} message @returns {never} */
function _invalidReplay(message) {
	throw new LiveError('INVALID_REQUEST', 'replayDeadLetter: ' + message);
}

/**
 * Replay dead-lettered outbound-webhook events. Re-attempts delivery for each
 * matching record via its original webhook (looked up by id); on a successful
 * re-fire the record is removed. With `dryRun`, reports what WOULD replay (and
 * whether each webhook is still registered) without sending or removing.
 *
 * A call handles at most `limit` records (default 100, at most 1000) in the
 * store's list order. Replayed records leave the queue, so calling again
 * continues with the records that remain; records that failed or whose webhook
 * is gone stay at the front of that order. `ids` names records explicitly (at
 * most 1000), and an empty list names none. An argument, name or value that is
 * not one of these is refused, because the call would send more than was meant.
 * Each call emits a `webhook.dead-letter.replayed` operational
 * event with its `initiator` (default 'api') and counts.
 *
 * @param {{ topic?: string, ids?: string[], dryRun?: boolean, limit?: number, initiator?: string }} [opts]
 * @returns {Promise<{ dryRun: boolean, total: number, replayed: number, removed: number, results: Array<{ id: string, ok: boolean, status: string, error?: string }> }>}
 */
export async function replayDeadLetter(opts = {}) {
	const proto = opts !== null && typeof opts === 'object' ? Object.getPrototypeOf(opts) : undefined;
	if (proto === undefined || (proto !== null && Object.getPrototypeOf(proto) !== null)) {
		_invalidReplay('pass an object such as { topic, ids, dryRun: true }');
	}
	for (const name of Object.keys(opts)) {
		if (!_REPLAY_OPTIONS.includes(name)) _invalidReplay('unknown option ' + JSON.stringify(name) + ', use ' + _REPLAY_OPTIONS.join(', '));
	}
	if (opts.dryRun !== undefined && typeof opts.dryRun !== 'boolean') _invalidReplay('dryRun must be true or false');
	if (opts.topic !== undefined && typeof opts.topic !== 'string') _invalidReplay('topic must be a string');
	const dryRun = opts.dryRun === true;
	const limit = opts.limit === undefined ? _REPLAY_DEFAULT_LIMIT : opts.limit;
	if (!Number.isInteger(limit) || limit < 1 || limit > _REPLAY_MAX_LIMIT) {
		_invalidReplay('limit must be an integer from 1 to ' + _REPLAY_MAX_LIMIT);
	}
	let ids = null;
	if (opts.ids !== undefined) {
		if (!Array.isArray(opts.ids) || opts.ids.some((id) => typeof id !== 'string' || id.length === 0)) {
			_invalidReplay('ids must be an array of non-empty strings');
		}
		if (opts.ids.length > _REPLAY_MAX_LIMIT) _invalidReplay('ids may name at most ' + _REPLAY_MAX_LIMIT + ' records per call');
		ids = opts.ids;
	}
	const initiator = opts.initiator === undefined ? 'api' : opts.initiator;
	if (typeof initiator !== 'string' || initiator.length === 0 || initiator.length > _REPLAY_MAX_INITIATOR) {
		_invalidReplay('initiator must be a non-empty string of at most ' + _REPLAY_MAX_INITIATOR + ' characters');
	}
	const store = state.webhookDeadLetter;
	if (!store) return { dryRun, total: 0, replayed: 0, removed: 0, results: [] };

	// `list` / `get` / `remove` may be sync (in-memory) or async (a Redis/Postgres
	// cluster store); awaiting tolerates both (await on a non-Promise is a no-op).
	/** @type {any[]} */
	let records;
	if (ids) {
		records = [];
		for (const id of new Set(ids)) {
			const rec = await store.get(id);
			if (rec && (opts.topic === undefined || rec.topic === opts.topic)) records.push(rec);
		}
	} else {
		records = await store.list({ topic: opts.topic, limit });
		// A store that ignores the limit still replays only one bounded call.
		if (records.length > limit) records = records.slice(0, limit);
	}

	const results = [];
	let replayed = 0;
	let removed = 0;
	for (const rec of records) {
		const entry = _webhookOutById.get(rec.webhookId);
		if (!entry) {
			// The webhook was unregistered (e.g. removed from code) since the
			// event was dead-lettered; it cannot be replayed.
			if (!dryRun) _bgCount('dlq', 'skipped');
			results.push({ id: rec.id, ok: false, status: 'webhook-unregistered' });
			continue;
		}
		if (dryRun) {
			results.push({ id: rec.id, ok: true, status: 'would-replay' });
			continue;
		}
		let outcome;
		_bgInflight('dlq', 1);
		const startedAt = _bgClock();
		try {
			outcome = await _replayWebhookOut(
				entry,
				rec.topic,
				rec.event,
				rec.data,
				rec.traceContext ?? null,
				state.cronPlatform
			);
		} catch (err) {
			outcome = { ok: false, error: String((err && err.message) || err) };
		}
		_bgInflight('dlq', -1);
		_bgDone('dlq', startedAt, outcome.ok ? 'ok' : outcome.admissionDenied ? 'skipped' : 'error');
		if (outcome.ok) {
			replayed++;
			if (await store.remove(rec.id)) removed++;
			results.push({ id: rec.id, ok: true, status: 'replayed' });
		} else {
			results.push({ id: rec.id, ok: false, status: outcome.admissionDenied ? 'admission-denied' : 'failed', error: outcome.error });
		}
	}
	if (removed) _bgDeadLetterChanged();
	const admissionDenied = results.filter((r) => r.status === 'admission-denied').length;
	try {
		emitOperationalEvent({
			source: 'svelte-realtime', component: 'server.webhook', event: 'webhook.dead-letter.replayed',
			severity: 'info', dataClass: 'application',
			message: 'Dead-lettered webhook events were replayed.',
			attributes: { initiator, dryRun, byIds: ids !== null, total: records.length, replayed, removed, ...(admissionDenied ? { admissionDenied } : {}), failed: results.filter((r) => r.status === 'failed').length, unregistered: results.filter((r) => r.status === 'webhook-unregistered').length }
		});
	} catch { /* Diagnostics must not fail a replay that already ran. */ }
	return { dryRun, total: records.length, replayed, removed, results };
}

/** A raw user id alone cannot distinguish subjects of relayed shared events. */
export function _checkSharedDeadLetters(sources, store = state.webhookDeadLetter) {
	if (store && sources.some(_isSharedTopic) &&
		(store.sharedParticipantKeys !== true || typeof store.purgeUser !== 'function')) {
		throw new LiveError('VALIDATION', 'Shared outbound webhooks need a tenant-aware dead-letter store. Configure forgetUserId and forgetTenantId on createDeadLetterStore or disable dead letters.');
	}
}
