// Realtime wiring for the outbound-webhook delivery controls: configureWebhooks
// ({ budget, breaker }) installs / validates the collaborators, and
// _fireWebhookOut threads them (keyed by the webhook registration id) into the
// adapter's deliverWebhook. The control MECHANICS are covered by the adapter
// plugin's own suite; here we prove realtime installs and passes them.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createServer } from 'node:http';
import { createRetryBudget, createWebhookAdmission, createWebhookBreaker } from 'svelte-adapter-uws/plugins/webhooks';
import { checkUrl } from 'svelte-adapter-uws/safe-url';
import { configureWebhooks, getDeadLetter, replayDeadLetter, setOperationalEventSink, realtime, live, __registerWebhookOut, _resetAggregates, _prepareHmr } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';
import { _fireWebhookOut } from '../src/server/webhook-out.js';
import { state, _webhookOutById, _watchedTopics } from '../src/server/state.js';

function reset() {
	configureWebhooks({ deadLetter: false, budget: false, breaker: false, admission: false });
}

/** A scripted loopback server so a delivery has a real socket to reach. */
function makeServer() {
	let handler = (_req, res) => { res.writeHead(200); res.end(); };
	const received = [];
	const server = createServer((req, res) => {
		req.on('data', () => {});
		req.on('end', () => { received.push(req.url); handler(req, res); });
	});
	return {
		received,
		set(h) { handler = h; },
		listen() { return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port))); },
		close() { return new Promise((r) => server.close(r)); }
	};
}

const fastRetry = { attempts: 3, initialDelayMs: 2, maxDelayMs: 4 };

describe('configureWebhooks({ budget, breaker }) wiring', () => {
	beforeEach(reset);

	it('installs the built-in defaults on true', () => {
		configureWebhooks({ budget: true, breaker: true });
		expect(typeof state.webhookBudget.take).toBe('function');
		expect(typeof state.webhookBreaker.guard).toBe('function');
		expect(typeof state.webhookBreaker.success).toBe('function');
		expect(typeof state.webhookBreaker.failure).toBe('function');
	});

	it('accepts explicit instances', () => {
		const budget = createRetryBudget();
		const breaker = createWebhookBreaker();
		configureWebhooks({ budget, breaker });
		expect(state.webhookBudget).toBe(budget);
		expect(state.webhookBreaker).toBe(breaker);
	});

	it('rejects a budget without take() and a breaker missing methods', () => {
		expect(() => configureWebhooks({ budget: {} })).toThrow(/take\(key\) method/);
		expect(() => configureWebhooks({ breaker: { guard() {} } })).toThrow(/guard.*success.*failure/);
	});

	it('false / null disables', () => {
		configureWebhooks({ budget: true, breaker: true });
		configureWebhooks({ budget: false, breaker: null });
		expect(state.webhookBudget).toBeNull();
		expect(state.webhookBreaker).toBeNull();
	});

	it('validates, installs and disables first-attempt admission on both configuration paths', () => {
		expect(() => configureWebhooks({ admission: {} })).toThrow(/take\(destination\)/);
		realtime({ webhooks: { admission: true } });
		const builtin = state.webhookAdmission;
		expect(typeof builtin.take).toBe('function');
		configureWebhooks({ admission: true });
		expect(state.webhookAdmission).toBe(builtin);
		const custom = { take: async () => false };
		configureWebhooks({ admission: custom });
		expect(state.webhookAdmission).toBe(custom);
		configureWebhooks({ admission: true });
		expect(state.webhookAdmission).not.toBe(custom);
		expect(state.webhookAdmission.take('127.0.0.1:80')).toBe(true);
		for (const off of [false, null]) {
			configureWebhooks({ admission: true });
			configureWebhooks({ admission: off });
			expect(state.webhookAdmission).toBeNull();
		}
	});

	it('is also wired from realtime({ webhooks })', () => {
		realtime({ webhooks: { budget: true, breaker: true } });
		expect(state.webhookBudget).not.toBeNull();
		expect(state.webhookBreaker).not.toBeNull();
	});
});

describe('_fireWebhookOut threads the controls into delivery', () => {
	let srv;
	let port;
	beforeEach(async () => {
		reset();
		srv = makeServer();
		port = await srv.listen();
	});
	afterEach(async () => {
		await srv.close();
		reset();
	});

	const entry = (extra) => ({ id: 'orders/wh', config: { url: `http://127.0.0.1:${port}/hook`, urlMode: 'off', ...extra } });

	it('delivers after the last dynamic derived subscriber disconnects from a shared source', async () => {
		const env = createTestEnv();
		try {
			const onUnsubscribe = vi.fn();
			__registerWebhookOut('orders/wh', live.webhooks.outbound(['orders'], entry().config));
			env.register('stats', { count: live.derived(() => ['orders', 'refunds'], () => 1, { onUnsubscribe }) });
			const client = env.connect();
			await client.subscribe('stats/count').waitFor(value => value === 1);
			expect(_watchedTopics.has('refunds')).toBe(true);
			client.disconnect();
			await vi.waitFor(() => expect(onUnsubscribe).toHaveBeenCalledOnce());
			expect(_watchedTopics.has('refunds')).toBe(false);

			env.platform.publish('orders', 'created', { id: 1 });
			await vi.waitFor(() => expect(srv.received).toEqual(['/hook']));
		} finally { env.cleanup(); _prepareHmr(); }
	});

	it('preserves a webhook on a shared source when clearing aggregate registrations', async () => {
		const env = createTestEnv();
		try {
			__registerWebhookOut('orders/wh', live.webhooks.outbound(['orders'], entry().config));
			env.register('stats', { total: live.aggregate('orders', { count: { init: () => 0, reduce: n => n + 1 } }, { topic: 'stats:total' }) });
			_resetAggregates();
			env.platform.publish('orders', 'created', { id: 1 });
			await vi.waitFor(() => expect(srv.received).toEqual(['/hook']));
		} finally { env.cleanup(); _prepareHmr(); }
	});

	it.each([[60000, 1], [0, 2], [undefined, 2]])('forwards pinCacheMs=%s from registration through real delivery', async (pinCacheMs, expectedResolves) => {
		let resolves = 0;
		const config = {
			url: `http://receiver.test:${port}/hook`, urlMode: 'off',
			resolve: async () => { resolves++; return ['127.0.0.1']; },
			...(pinCacheMs === undefined ? {} : { pinCacheMs })
		};
		__registerWebhookOut('orders/pinned', live.webhooks.outbound(['orders'], config));
		try {
			const registered = _webhookOutById.get('orders/pinned');
			await _fireWebhookOut(registered, 'orders', 'created', { id: 1 }, null);
			await _fireWebhookOut(registered, 'orders', 'created', { id: 2 }, null);
			expect(srv.received).toEqual(['/hook', '/hook']);
			expect(resolves).toBe(expectedResolves);
		} finally { _prepareHmr(); }
	});

	it.each(['sync', 'async'])('keeps a refusal from the %s gate for replay and charges the pinned destination', async (mode) => {
		const take = vi.fn(() => false);
		const admission = { take: mode === 'async' ? async destination => take(destination) : take };
		const breaker = { guard: vi.fn(), failure: vi.fn(), success: vi.fn() };
		const onFailure = vi.fn();
		configureWebhooks({ admission, breaker, deadLetter: true });
		__registerWebhookOut('orders/wh', live.webhooks.outbound(['orders'], entry({ onFailure }).config));
		try {
			const registered = _webhookOutById.get('orders/wh');
			await _fireWebhookOut(registered, 'orders', 'created', { id: 1 }, null);
			expect(srv.received).toEqual([]);
			expect(take).toHaveBeenCalledTimes(1);
			expect(take.mock.calls[0][0]).toContain('127.0.0.1');
			expect(breaker.failure).not.toHaveBeenCalled();
			expect(breaker.success).not.toHaveBeenCalled();
			expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'WEBHOOK_ADMISSION_DENIED' }), 'created', { id: 1 }, 0);
			const [record] = getDeadLetter().list();
			expect(record).toMatchObject({ webhookId: 'orders/wh', attempts: 0, error: expect.stringContaining('first-attempt allowance') });
			expect(await replayDeadLetter({ ids: [record.id] })).toMatchObject({ replayed: 0, removed: 0 });
			expect(srv.received).toEqual([]);
			take.mockReturnValue(true);
			expect(await replayDeadLetter({ ids: [record.id] })).toMatchObject({ replayed: 1, removed: 1 });
			expect(take).toHaveBeenCalledTimes(3);
			expect(srv.received).toEqual(['/hook']);
			expect(getDeadLetter().list()).toEqual([]);
			expect(breaker.success).toHaveBeenCalledOnce();
		} finally { _prepareHmr(); }
	});

	it('uses the adapter verdict for a shared gate that returns zero or rejects', async () => {
		const take = vi.fn().mockResolvedValueOnce(0).mockRejectedValueOnce(new Error('gate offline'));
		const onFailure = vi.fn();
		configureWebhooks({ admission: { take } });
		const outbound = entry({ onFailure });
		await _fireWebhookOut(outbound, 'orders', 'created', {}, null);
		expect(srv.received).toEqual([]);
		await _fireWebhookOut(outbound, 'orders', 'created', {}, null);
		expect(srv.received).toEqual(['/hook']);
		expect(onFailure).toHaveBeenCalledTimes(1);
	});

	it('reports a refusal once without a store and counts it separately from exhausted deliveries', async () => {
		const onFailure = vi.fn();
		const records = [];
		const instruments = state.metricsInstruments;
		const denied = vi.fn();
		state.metricsInstruments = { ...instruments, webhookAdmissionDenied: { inc: denied } };
		setOperationalEventSink(record => records.push(record));
		try {
			const admission = createWebhookAdmission({ capacity: 1, refillPerSec: 0 });
			configureWebhooks({ admission });
			const outbound = entry({ onFailure });
			await _fireWebhookOut(outbound, 'orders', 'created', {}, null);
			await _fireWebhookOut(outbound, 'orders', 'created', {}, null);
			expect(srv.received).toEqual(['/hook']);
			expect(getDeadLetter()).toBeNull();
			expect(onFailure).toHaveBeenCalledTimes(1);
			expect(records.map(record => record.event)).toEqual(['webhook.admission.denied']);
			expect(records[0].attributes).toMatchObject({ webhookId: 'orders/wh', attempts: 0 });
			expect(denied).toHaveBeenCalledTimes(1);
		} finally {
			setOperationalEventSink(null);
			state.metricsInstruments = instruments;
		}
	});

	it('an open breaker ejects the delivery to the DLQ without touching the network', async () => {
		const breaker = createWebhookBreaker({ failureThreshold: 1, resetMs: 60000 });
		breaker.failure(new Error('prior'), 'orders/wh'); // open the endpoint's circuit
		configureWebhooks({ breaker, deadLetter: true });

		await _fireWebhookOut(entry(), 'orders', 'created', { id: 1 }, null);

		expect(srv.received).toHaveLength(0); // fast-failed, no socket
		const recs = getDeadLetter().list({ topic: 'orders' });
		expect(recs).toHaveLength(1);
		expect(recs[0]).toMatchObject({ webhookId: 'orders/wh', attempts: 0 });
		expect(recs[0].error).toContain('circuit open');
	});

	it('keys the breaker by the webhook registration id', async () => {
		const seen = [];
		const spy = { guard: (k) => seen.push(k), success: () => {}, failure: () => {} };
		configureWebhooks({ breaker: spy });
		await _fireWebhookOut(entry(), 'orders', 'created', {}, null);
		expect(seen).toEqual(['orders/wh']);
	});

	it('records success and heals the breaker on delivery', async () => {
		const breaker = createWebhookBreaker({ failureThreshold: 5, resetMs: 60000 });
		breaker.failure(new Error('x'), 'orders/wh'); // one prior failure, not yet open
		configureWebhooks({ breaker });
		await _fireWebhookOut(entry(), 'orders', 'created', {}, null);
		expect(srv.received).toHaveLength(1);
		expect(breaker.stateOf('orders/wh')).toBe('healthy');
	});

	it('rations retries through the budget, capturing the shortfall', async () => {
		srv.set((_req, res) => { res.writeHead(500); res.end(); });
		const budget = createRetryBudget({ capacity: 1, refillPerSec: 0 }); // one retry, then dry
		configureWebhooks({ budget, deadLetter: true });

		await _fireWebhookOut(entry({ retry: fastRetry }), 'orders', 'created', {}, null);

		expect(srv.received).toHaveLength(2); // 3 attempts allowed, budget stops after 2
		const recs = getDeadLetter().list({ topic: 'orders' });
		expect(recs[0]).toMatchObject({ webhookId: 'orders/wh', attempts: 2 });
	});

	it('forwards nat64Prefix into checkUrl during live.webhooks.outbound registration', async () => {
		const { live } = await import('../src/server.js');

		// A Network-Specific Prefix literal embedding the metadata IPv4 (169.254.169.254)
		// passes without nat64Prefix, but is rejected at registration time when nat64Prefix is forwarded.
		expect(() => live.webhooks.outbound(['orders'], {
			url: 'https://[2a01:4f8:1::a9fe:a9fe]/events'
		})).not.toThrow();
		expect(() => live.webhooks.outbound(['orders'], {
			url: 'https://[2a01:4f8:1::a9fe:a9fe]/events',
			nat64Prefix: '2a01:4f8:1::/96'
		})).toThrow(/metadata/);

		// A public IPv4 under RFC 8215 subnet 000a (93.184.216.34) is rejected without nat64Prefix
		// and admitted when the matching nat64Prefix is forwarded.
		expect(() => live.webhooks.outbound(['orders'], {
			url: 'https://[64:ff9b:1:a::5db8:d822]/events'
		})).toThrow(/rfc1918/);
		const hook = live.webhooks.outbound(['orders'], {
			url: 'https://[64:ff9b:1:a::5db8:d822]/events',
			nat64Prefix: '64:ff9b:1:a::/96'
		});
		expect(hook.__webhookOutConfig.nat64Prefix).toBe('64:ff9b:1:a::/96');
	});

	// Adapters up to 0.6.0-next.99 ignore a prefix they cannot read.
	it.runIf(checkUrl('https://example.com/', { nat64Prefix: '64:ff9b::' }).safe === false)('refuses a nat64Prefix that cannot be read when the webhook is declared', async () => {
		const { live } = await import('../src/server.js');
		const declare = (config) => () => live.webhooks.outbound(['orders'], config);
		for (const nat64Prefix of ['2a01:4f8:1::', '"2a01:4f8:1::/96"', '2a01:4f8:1::/95', '2a01:4f8:1:/96', 96]) {
			for (const url of ['https://example.com/events', () => 'https://example.com/events']) {
				expect(declare({ url, nat64Prefix }), String(nat64Prefix)).toThrow(/nat64Prefix must be an IPv6 address.*'64:ff9b::\/96'/);
			}
			expect(declare({ url: () => 'https://example.com/events', nat64Prefix, urlMode: 'allowlist', allow: ['example.com'] })).toThrow(/nat64Prefix/);
			// Nothing reads the prefix when the range checks are off.
			expect(declare({ url: 'https://example.com/events', nat64Prefix, urlMode: 'off' })).not.toThrow();
		}
		for (const nat64Prefix of [undefined, '', '64:ff9b::/96', ' 2a01:4f8:1::/96\n']) {
			expect(declare({ url: 'https://example.com/events', nat64Prefix })).not.toThrow();
		}
	});
});
