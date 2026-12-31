import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileModule } from 'svelte/compiler';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import * as smoothPlugin from 'svelte-adapter-uws/plugins/smooth';
import {
	live,
	realtime,
	publish,
	getIdentityKey,
	__register,
	__registerDerived,
	__registerAggregate,
	__registerEffect,
	__registerFlag,
	__registerCron,
	__registerWebhookOut,
	_activateDerived,
	setCronPlatform,
	_tickCron,
	_clearCron,
	handleRpc,
	close,
	configureForget,
	configureWebhooks,
	createDeadLetterStore,
	createForgetJobStore,
	resumeForgetJobs,
	configureAlarm,
	_resetAlarms,
	_resetAggregates,
	_resetForget,
	_resetCrdt,
	_resetSmooth,
	_setSmoothRuntime,
	_resetReplayRouting,
	_resetRedactRegistry,
	_resetCoalesceRegistry,
	_resetInvalidationWatch,
	_resetPushRegistry,
	_resetLifecycle,
	_prepareHmr,
	LiveError
} from '../src/server.js';
import { _buildCtx, _getCtxHelpers } from '../src/server/ctx.js';
import { _resolveCoalesce, _resolveRedactor } from '../src/server/publish-helpers.js';
import { _derivedScope, _matchesDerivedScope } from '../src/server/derived-topic.js';
import {
	_SHARED_TOPIC_NS,
	_validateScope,
	_isSharedTopic,
	_sharedTopic,
	_stripSharedTopic,
	_stripAnyTenantTopic,
	_topicInTenant,
	_setTenantResolver,
	_resetTenantResolver
} from '../src/server/tenant.js';
import { _sharedParticipantKey, _getSurfaceIdentityKey } from '../src/server/identity.js';
import { _presenceRef, state } from '../src/server/state.js';
import { _crdtDecls } from '../src/server/crdt.js';
import { _smoothTopics } from '../src/server/smooth.js';
import { _ownerGet, _resetOwnerForTests } from '../src/server/room-owner.js';
import { _pollAlarms } from '../src/server/alarm.js';
import { _generateRegistry } from '../src/vite/codegen-registry.js';
import { _extractFlagDecl, _extractStreamScope } from '../src/vite/extract-options.js';
import { createTestContext } from '../src/testing.js';
import { monotonicNow } from '../src/shared/runtime.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { toArrayBuffer } from './helpers/encode.js';
import { holdCronClock } from './helpers/cron-clock.js';

const flush = () => new Promise((r) => setTimeout(r, 15));

function ctxFor(platform, user, ws = {}) {
	return _buildCtx(user, ws, platform, _getCtxHelpers(platform), null, null);
}

function resetAll() {
	_resetLifecycle();
	_resetTenantResolver();
	_resetForget();
	_resetPushRegistry();
	_resetCrdt();
	_resetSmooth();
	_setSmoothRuntime(null);
	_resetAlarms();
	configureAlarm(null);
	_resetAggregates();
	_resetReplayRouting();
	_resetRedactRegistry();
	_resetCoalesceRegistry();
	_resetInvalidationWatch();
	_resetOwnerForTests();
	_clearCron();
	configureWebhooks({ deadLetter: false });
	configureForget(null);
	setCronPlatform(null);
	state.derivedPlatform = null;
	_presenceRef.clear();
	_prepareHmr();
}

beforeEach(resetAll);
afterEach(resetAll);

describe('scope validation and reserved @s/ namespace invariants', () => {
	it('validates scope values fail-closed and keeps @s/ disjoint from tenant and bare namespaces', () => {
		expect(_validateScope(undefined)).toBe('tenant');
		expect(_validateScope('tenant')).toBe('tenant');
		expect(_validateScope('shared')).toBe('shared');
		for (const bad of ['public', 'global', true, false, null, '', 123, {}]) {
			expect(() => _validateScope(bad)).toThrow(/scope must be 'tenant' or 'shared'/);
		}

		expect(_isSharedTopic('@s/gallery')).toBe(true);
		expect(_isSharedTopic('@t/acme/gallery')).toBe(false);
		expect(_isSharedTopic('gallery')).toBe(false);
		expect(_sharedTopic('gallery:1')).toBe('@s/gallery:1');
		expect(_stripSharedTopic('@s/gallery:1')).toBe('gallery:1');
		expect(_stripSharedTopic('gallery:1')).toBe('gallery:1');
		// Commutes with room sub-topic suffixes.
		expect(_sharedTopic('room:1') + ':presence').toBe(_sharedTopic('room:1:presence'));
		// _stripAnyTenantTopic leaves @s/ intact so metadata registries stay disjoint.
		expect(_stripAnyTenantTopic('@t/acme/gallery')).toBe('gallery');
		expect(_stripAnyTenantTopic('@s/gallery')).toBe('@s/gallery');
		// _topicInTenant excludes @s/ from both tenanted and null-tenant scopes.
		expect(_topicInTenant(null, '@s/gallery')).toBe(false);
		expect(_topicInTenant('acme', '@s/gallery')).toBe(false);
		expect(_topicInTenant(null, 'gallery')).toBe(true);
		expect(_topicInTenant('acme', '@t/acme/gallery')).toBe(true);
	});

	it('rejects invalid scope and manual @s/ prefixes across surface declarations', () => {
		expect(() => live.stream('gallery', async () => [], { scope: /** @type {any} */ ('public') })).toThrow();
		expect(() => live.stream('@s/gallery', async () => [])).toThrow(/reserved shared prefix/);
		expect(() => live.channel('@s/typing')).toThrow(/reserved shared prefix/);
		expect(() => live.flag('@s/feat', false)).toThrow(/reserved shared prefix/);
		expect(() => live.flag('feat', false, { scope: /** @type {any} */ ('world') })).toThrow();
		expect(() => live.derived(['@s/src'], async () => 1)).toThrow(/Reserved topic prefix/);
		expect(() => live.derived(['@t/a/src'], async () => 1, { scope: 'shared' })).toThrow(/Reserved topic prefix/);
		expect(() => live.derived(['__internal'], async () => 1, { scope: 'shared' })).toThrow(/Reserved topic prefix/);
		expect(() => live.aggregate('@s/src', { n: { init: () => 0 } }, { topic: 'out' })).toThrow(/Reserved topic prefix/);
		expect(() => live.aggregate('src', { n: { init: () => 0 } }, { topic: '@s/out' })).toThrow(/Reserved topic prefix/);
		expect(() => live.aggregate('@t/a/src', { n: { init: () => 0 } }, { topic: 'out', scope: 'shared' })).toThrow(/Reserved topic prefix/);
		expect(() => live.effect(['@s/src'], async () => {})).toThrow(/Reserved topic prefix/);
		expect(() => live.effect(['@t/a/src'], async () => {}, { scope: 'shared' })).toThrow(/Reserved topic prefix/);
		expect(() => live.cron('* * * * *', '@s/tick', async () => 1)).toThrow(/Reserved topic prefix/);
		expect(() => live.cron('* * * * *', '@t/a/tick', async () => 1, { scope: 'shared' })).toThrow(/Reserved topic prefix/);
		expect(() => live.webhook('@s/hook', { verify: () => true, transform: () => null })).toThrow(/Reserved topic prefix/);
		expect(() => live.webhooks.outbound(['@s/src'], { url: 'https://example.com/hook' })).toThrow(/Reserved topic prefix/);
		expect(() => live.doc({ topic: '@s/doc' })).toThrow(/Reserved topic prefix/);
		expect(() => live.doc({ topic: '@t/a/doc', scope: 'shared' })).toThrow(/Reserved topic prefix/);
		expect(() => live.smooth({ topic: '@s/world', apply: (s) => s })).toThrow(/Reserved topic prefix/);
		expect(() => live.smooth({ topic: '__world', apply: (s) => s, scope: 'shared' })).toThrow(/Reserved topic prefix/);
		expect(() => live.room({ topic: () => 'r', init: async () => [], scope: /** @type {any} */ (true) })).toThrow();
		expect(() => live.multiplayer({ topic: () => 'r', scope: /** @type {any} */ ('all') })).toThrow();
	});

	it('refuses manual @s/ on logical publish boundaries and never silently reroutes ctx.publish', async () => {
		live.stream('gallery', async () => [], { scope: 'shared' });
		const platform = mockPlatform();
		setCronPlatform(platform);

		// Without tenancy configured: ctx.publish still refuses manual @s/ and keeps plain topics bare.
		const noTenancyCtx = ctxFor(platform, { id: 'u1' });
		expect(() => noTenancyCtx.publish('@s/gallery', 'add', {})).toThrow(/refuses '@s\/'/);
		expect(() => noTenancyCtx.batch([{ topic: '@s/gallery', event: 'add', data: {} }])).toThrow(/refuses '@s\/'/);
		expect(() => noTenancyCtx.publishBatched([{ topic: '@s/gallery', event: 'add', data: {} }])).toThrow(/refuses '@s\/'/);
		expect(() => noTenancyCtx.publishThrottled('@s/gallery', 'add', {}, 10)).toThrow(/refuses '@s\/'/);
		expect(() => noTenancyCtx.publishDebounced('@s/gallery', 'add', {}, 10)).toThrow(/refuses '@s\/'/);
		expect(() => publish('@s/gallery', 'add', {})).toThrow(/refuses '@s\/'/);

		// Plain publish without tenancy stays bare 'gallery' (never rerouted to @s/gallery).
		noTenancyCtx.publish('gallery', 'add', { id: 1 });
		expect(platform.published[0].topic).toBe('gallery');

		// With tenancy configured: ctx.publish stays inside caller's tenant and refuses @s/.
		_setTenantResolver((u) => u?.org ?? null);
		const acmeCtx = ctxFor(platform, { id: 'u1', org: 'acme' });
		const guestCtx = ctxFor(platform, { id: 'u2' });

		acmeCtx.publish('gallery', 'add', { id: 2 });
		expect(platform.published[1].topic).toBe('@t/acme/gallery');
		expect(() => acmeCtx.publish('@s/gallery', 'add', {})).toThrow(/refuses '@s\/'/);
		expect(() => guestCtx.publish('@s/gallery', 'add', {})).toThrow(/refuses '@s\/'/);
		expect(() => acmeCtx.tenant('beta').publish('@s/gallery', 'add', {})).toThrow(/refuses '@s\/'/);
		expect(() => acmeCtx.batch([{ topic: '@s/gallery', event: 'add', data: {} }])).toThrow(/refuses '@s\/'/);
		expect(() => guestCtx.batch([{ topic: '@s/gallery', event: 'add', data: {} }])).toThrow(/refuses '@s\/'/);
	});

	it('refuses a tenant-scoped topic factory that resolves into the shared namespace', async () => {
		// A shared stream admits callers through its own access check. A tenant-scoped
		// stream whose factory returns a client-chosen name must not reach the same wire topic.
		__register('gate/shared', live.public(live.stream('gallery', async () => ['shared row'], {
			scope: 'shared', merge: 'set', access: () => false
		})));
		__register('gate/echo', live.public(live.stream((_ctx, name) => name, async () => ['echo'], { merge: 'set' })));
		const platform = mockPlatform();
		const reply = async (ws, id, path, args) => {
			handleRpc(ws, toArrayBuffer({ rpc: path, id, args, stream: true }), platform);
			await flush();
			return platform.sent.find((f) => f.event === id)?.data;
		};

		const visitor = mockWs({ id: 'v1' });
		expect(await reply(visitor, 'e1', 'gate/shared', [])).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(await reply(visitor, 'e2', 'gate/echo', ['@s/gallery'])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(visitor.isSubscribed('@s/gallery')).toBe(false);

		_setTenantResolver((u) => u?.org ?? null);
		const guest = mockWs({ id: 'g1' });
		const acme = mockWs({ id: 'a1', org: 'acme' });
		expect(await reply(guest, 'e3', 'gate/echo', ['@s/gallery'])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await reply(acme, 'e4', 'gate/echo', ['@s/gallery'])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(guest.isSubscribed('@s/gallery')).toBe(false);
		expect(acme.isSubscribed('@t/acme/@s/gallery')).toBe(false);
	});
});

describe('ctx.shared, live.shared, atomic ctx.batch(fn), and createTestContext', () => {
	it('publishes to @s/<logical> via ctx.shared and live.shared and validates logical topics', async () => {
		vi.useFakeTimers();
		try {
			_setTenantResolver((u) => u?.org ?? null);
			const platform = mockPlatform();
			platform.batch = vi.fn((list) => {
				for (const item of list) platform.publish(item.topic, item.event, item.data, item.options);
			});
			platform.publishBatched = vi.fn((list) => {
				for (const item of list) platform.publish(item.topic, item.event, item.data, item.options);
				return true;
			});
			setCronPlatform(platform);

			const ctx = ctxFor(platform, { id: 'u1', org: 'acme' });
			ctx.shared.publish('gallery', 'created', { id: 'a' });
			ctx.shared.batch([{ topic: 'gallery', event: 'updated', data: { id: 'a' } }]);
			ctx.shared.publishBatched([{ topic: 'gallery:feed', event: 'created', data: { id: 'b' } }]);
			ctx.shared.publishThrottled('gallery:live', 'tick', { n: 1 }, 50);
			ctx.shared.publishDebounced('gallery:deb', 'set', { n: 2 }, 50);
			vi.advanceTimersByTime(60);

			live.shared.publish('gallery:oob', 'ping', { ok: true });
			await Promise.resolve();
			expect(live.shared.topic('gallery:1')).toBe('@s/gallery:1');

			const topics = platform.published.map((p) => p.topic);
			expect(topics).toEqual([
				'@s/gallery',
				'@s/gallery',
				'@s/gallery:feed',
				'@s/gallery:live',
				'@s/gallery:deb',
				'@s/gallery:oob'
			]);

			for (const bad of ['', '__sys', '@t/acme/x', '@s/x', null, 42]) {
				expect(() => ctx.shared.publish(/** @type {any} */ (bad), 'e', {})).toThrow();
				expect(() => ctx.shared.publishThrottled(/** @type {any} */ (bad), 'e', {}, 10)).toThrow();
				expect(() => ctx.shared.publishDebounced(/** @type {any} */ (bad), 'e', {}, 10)).toThrow();
				expect(() => live.shared.publish(/** @type {any} */ (bad), 'e', {})).toThrow();
				expect(() => live.shared.topic(/** @type {any} */ (bad))).toThrow();
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it('collects ctx.shared.publish/batch/publishBatched atomically inside ctx.batch(fn)', async () => {
		_setTenantResolver((u) => u?.org ?? null);
		const platform = mockPlatform();
		const ctx = ctxFor(platform, { id: 'u1', org: 'acme' });

		// Commit path: preserves exact call order across tenant + shared publishes.
		const ret = await ctx.batch(async (c) => {
			c.publish('notes', 'created', { id: 1 });
			c.shared.publish('gallery', 'created', { id: 2 });
			await Promise.resolve();
			c.shared.batch([{ topic: 'gallery', event: 'updated', data: { id: 2 } }]);
			c.shared.publishBatched([{ topic: 'gallery:meta', event: 'set', data: { count: 1 } }]);
			expect(platform.published).toHaveLength(0);
			return 'committed';
		});
		expect(ret).toBe('committed');
		expect(platform.published.map((p) => [p.topic, p.event])).toEqual([
			['@t/acme/notes', 'created'],
			['@s/gallery', 'created'],
			['@s/gallery', 'updated'],
			['@s/gallery:meta', 'set']
		]);

		// Rollback path: drops both tenant and shared buffered publishes on throw.
		platform.published.length = 0;
		await expect(ctx.batch(async (c) => {
			c.publish('notes', 'created', { id: 3 });
			c.shared.publish('gallery', 'created', { id: 4 });
			c.shared.batch([{ topic: 'gallery', event: 'deleted', data: { id: 4 } }]);
			throw new Error('boom');
		})).rejects.toThrow('boom');
		expect(platform.published).toHaveLength(0);

		// Testing helper mirrors production ctx.shared + atomic ctx.batch(fn).
		const recorded = [];
		const tctx = createTestContext({ tenantId: 'acme' });
		tctx.publish = (topic, event, data) => { recorded.push({ topic, event, data }); return true; };
		expect(tctx.tenantId).toBe('acme');
		tctx.batch((c) => {
			c.publish('notes', 'add', { n: 1 });
			c.shared.publish('gallery', 'add', { n: 2 });
			c.shared.batch([{ topic: 'gallery', event: 'upd', data: { n: 3 } }]);
		});
		expect(recorded).toEqual([
			{ topic: 'notes', event: 'add', data: { n: 1 } },
			{ topic: '@s/gallery', event: 'add', data: { n: 2 } },
			{ topic: '@s/gallery', event: 'upd', data: { n: 3 } }
		]);
		expect(() => tctx.shared.publish('@s/dup', 'e', {})).toThrow();
	});
});

describe('zero conflation on the same logical name (replay, redact, coalesce, invalidation)', () => {
	it('keeps tenant and shared replay, redaction, and coalescing strictly disjoint on the same logical name', async () => {
		_setTenantResolver((u) => u?.org ?? null);
		const platform = mockPlatform();
		platform.replay = createReplay({ size: 20 });
		const coalesced = [];
		platform.relayCoalesced = (topic, event, data, key) => { coalesced.push({ topic, event, data, key }); return true; };

		// Same logical name 'gallery' declared twice: once tenant-scoped, once shared.
		live.stream('gallery', async () => [], {
			replay: true,
			piiRedact: (d) => ({ ...d, redactedBy: 'tenant', secret: undefined }),
			coalesceBy: (d) => 't:' + d.id
		});
		live.stream('gallery', async () => [], {
			scope: 'shared',
			replay: true,
			piiRedact: (d) => ({ ...d, redactedBy: 'shared', email: undefined }),
			coalesceBy: (d) => 's:' + d.id
		});

		// Dynamic factories with identical logical shape: tenant vs shared.
		live.stream((_ctx, id) => 'card:' + id, async () => [], {
			replay: true,
			piiRedact: (d) => ({ ...d, dyn: 'tenant' })
		});
		live.stream((_ctx, id) => 'card:' + id, async () => [], {
			scope: 'shared',
			replay: true,
			piiRedact: (d) => ({ ...d, dyn: 'shared' })
		});

		const acmeCtx = ctxFor(platform, { id: 'u1', org: 'acme' });
		acmeCtx.publish('gallery', 'updated', { id: '1', secret: 's', email: 'a@b.c' });
		acmeCtx.shared.publish('gallery', 'updated', { id: '1', secret: 's', email: 'a@b.c' });

		expect(coalesced).toEqual([
			{ topic: '@t/acme/gallery', event: 'updated', data: { id: '1', redactedBy: 'tenant', secret: undefined, email: 'a@b.c' }, key: 't:1' },
			{ topic: '@s/gallery', event: 'updated', data: { id: '1', redactedBy: 'shared', secret: 's', email: undefined }, key: 's:1' }
		]);

		acmeCtx.publish('card:9', 'updated', { id: '9' });
		acmeCtx.shared.publish('card:9', 'updated', { id: '9' });

		const tenantBuf = await platform.replay.since('@t/acme/card:9', 0);
		const sharedBuf = await platform.replay.since('@s/card:9', 0);
		expect(tenantBuf).toHaveLength(1);
		expect(tenantBuf[0].data).toEqual({ id: '9', dyn: 'tenant' });
		expect(sharedBuf).toHaveLength(1);
		expect(sharedBuf[0].data).toEqual({ id: '9', dyn: 'shared' });
	});

	it('isolates invalidateOn wildcards between bare, tenant, and shared streams', async () => {
		const hooks = realtime({ tenant: (u) => u?.org ?? null });
		const platform = mockPlatform();
		platform.subscribeHook = hooks.subscribe;

		let bareLoads = 0;
		let sharedLoads = 0;
		const loaderIdentities = [];
		__register('inv/bare', live.public(live.stream('bare-view', async () => ({ n: ++bareLoads }), {
			merge: 'set',
			invalidateOn: ['*']
		})));
		__register('inv/shared', live.public(live.stream('shared-view', async (ctx) => {
			loaderIdentities.push([ctx.tenantId, ctx.user?.id, ctx.ws]);
			return { n: ++sharedLoads };
		}, {
			scope: 'shared',
			merge: 'set',
			invalidateOn: ['items:*']
		})));

		const guestWs = mockWs({ id: 'g1' });
		const acmeWs = mockWs({ id: 'a1', org: 'acme' });
		handleRpc(guestWs, toArrayBuffer({ rpc: 'inv/bare', id: 'b1', args: [], stream: true }), platform);
		handleRpc(acmeWs, toArrayBuffer({ rpc: 'inv/shared', id: 's1', args: [], stream: true }), platform);
		await flush();
		expect(bareLoads).toBe(1);
		expect(sharedLoads).toBe(1);

		const acmeCtx = ctxFor(platform, { id: 'a1', org: 'acme' });
		const guestCtx = ctxFor(platform, { id: 'g1' });

		// Publishing to shared @s/items:1 triggers ONLY shared-view, NOT bare '*' watcher!
		acmeCtx.shared.publish('items:1', 'updated', { ok: true });
		await flush();
		expect(sharedLoads).toBe(2);
		expect(loaderIdentities).toEqual([['acme', 'a1', acmeWs], [null, undefined, null]]);
		expect(bareLoads).toBe(1);

		// Publishing to tenant items:1 or bare items:1 must NOT trigger shared-view.
		acmeCtx.publish('items:1', 'updated', { ok: true });
		guestCtx.publish('items:1', 'updated', { ok: true });
		await flush();
		expect(sharedLoads).toBe(2);
		expect(bareLoads).toBe(2); // only from bare guestCtx.publish('items:1')
	});
});

describe('subscribe hooks and batch partitioning for @s/ topics', () => {
	it('passes scope and real tenantId, partitions mixed tenant/shared batches, and refuses malformed @s/ topics', async () => {
		const singleCalls = [];
		const batchCalls = [];
		const hooks = realtime({
			tenant: (u) => u?.org ?? null,
			subscribe: (_ws, logical, ctx) => {
				singleCalls.push({ logical, tenantId: ctx.tenantId, wireTopic: ctx.wireTopic, scope: ctx.scope });
				return ctx.scope === 'shared' ? true : logical !== 'blocked';
			},
			subscribeBatch: (_ws, logicals, ctx) => {
				batchCalls.push({ logicals: [...logicals], tenantId: ctx.tenantId, wireTopics: [...ctx.wireTopics], scope: ctx.scope });
				const out = {};
				for (const l of logicals) {
					// Approve shared 'gallery' while denying tenant 'gallery' with the exact same logical name.
					if (l === 'gallery' && ctx.scope === 'tenant') out[l] = 'TENANT_DENIED';
				}
				return out;
			}
		});

		const platform = mockPlatform();
		const acme = mockWs({ id: 'a1', org: 'acme' });
		const guest = mockWs({ id: 'g1' });

		expect(await hooks.subscribe(acme, '@s/gallery', { platform })).toBe(true);
		expect(await hooks.subscribe(guest, '@s/gallery', { platform })).toBe(true);
		expect(await hooks.subscribe(acme, '__crdt:@s/board', { platform })).toBe(true);
		expect(await hooks.subscribe(acme, '__smooth:@s/arena', { platform })).toBe(true);
		expect(await hooks.subscribe(acme, '__smoothcell:@s/arena#0,0', { platform })).toBe(true);
		expect(singleCalls).toEqual([
			{ logical: 'gallery', tenantId: 'acme', wireTopic: '@s/gallery', scope: 'shared' },
			{ logical: 'gallery', tenantId: null, wireTopic: '@s/gallery', scope: 'shared' },
			{ logical: '__crdt:board', tenantId: 'acme', wireTopic: '__crdt:@s/board', scope: 'shared' },
			{ logical: '__smooth:arena', tenantId: 'acme', wireTopic: '__smooth:@s/arena', scope: 'shared' },
			{ logical: '__smoothcell:arena#0,0', tenantId: 'acme', wireTopic: '__smoothcell:@s/arena#0,0', scope: 'shared' }
		]);

		// Malformed or cross-tenant topics are refused before any app gate runs.
		singleCalls.length = 0;
		for (const bad of ['@s/', '@s/__evil', '@s/@t/acme/x', '@s/@s/x', '__crdt:@s/__evil', '__crdt:@t/beta/doc', '__smooth:@t/beta/w']) {
			expect(await hooks.subscribe(acme, bad, { platform })).toBe('FORBIDDEN');
		}
		expect(singleCalls).toHaveLength(0);

		// Mixed subscribeBatch: @t/acme/gallery and @s/gallery must NOT collide on key 'gallery'.
		const batchResult = await hooks.subscribeBatch(
			acme,
			['@t/acme/gallery', '@s/gallery', '@t/beta/gallery', '@s/other'],
			{ platform }
		);
		expect({ ...batchResult }).toEqual({
			'@t/beta/gallery': 'FORBIDDEN',
			'@t/acme/gallery': 'TENANT_DENIED'
		});
		expect(batchCalls).toEqual([
			{ logicals: ['gallery'], tenantId: 'acme', wireTopics: ['@t/acme/gallery'], scope: 'tenant' },
			{ logicals: ['gallery', 'other'], tenantId: 'acme', wireTopics: ['@s/gallery', '@s/other'], scope: 'shared' }
		]);
	});

	it('requires realtime() subscribe hooks for shared streams even for unscoped callers when tenancy is enabled', async () => {
		realtime({ tenant: (u) => u?.org ?? null });
		const platform = mockPlatform();
		platform.subscribeHook = null; // missing hooks export!
		__register('guard/shared', live.public(live.stream('pub-gallery', async () => ['ok'], { scope: 'shared', merge: 'set' })));

		const guestWs = mockWs({ id: 'g1' });
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			handleRpc(guestWs, toArrayBuffer({ rpc: 'guard/shared', id: 'r1', args: [], stream: true }), platform);
			await flush();
			const reply = platform.sent.find((f) => f.event === 'r1')?.data;
			expect(reply).toMatchObject({ ok: false, code: 'TENANT_GUARD_REQUIRED' });
			expect(guestWs.isSubscribed('@s/pub-gallery')).toBe(false);
		} finally {
			warn.mockRestore();
		}
	});
});

describe('reactive families, flags, cron, webhooks, Vite codegen, and alarms on scope: shared', () => {
	it('wires live.flag with scope: shared, eager __registerFlag, and Vite codegen', async () => {
		const hooks = realtime({ tenant: (u) => u?.org ?? null });
		const platform = mockPlatform();
		platform.subscribeHook = hooks.subscribe;
		platform.replay = createReplay({ size: 5 });
		_activateDerived(platform);
		setCronPlatform(platform);

		__registerFlag('maintenance', false, { scope: 'shared' });
		const flag = live.flag('maintenance', false, { scope: 'shared' });
		__register('flags/maintenance', live.public(flag));

		expect(flag.get()).toBe(false);
		flag.set(true);
		expect(flag.get()).toBe(true);
		expect(await flag.getLatest()).toBe(true);
		expect(await platform.replay.since('@s/maintenance', 0)).toHaveLength(1);

		const acmeWs = mockWs({ id: 'a1', org: 'acme' });
		const guestWs = mockWs({ id: 'g1' });
		handleRpc(acmeWs, toArrayBuffer({ rpc: 'flags/maintenance', id: 'f1', args: [], stream: true }), platform);
		handleRpc(guestWs, toArrayBuffer({ rpc: 'flags/maintenance', id: 'f2', args: [], stream: true }), platform);
		await flush();
		expect(platform.sent.find((f) => f.event === 'f1')?.data).toMatchObject({
			ok: true,
			topic: '@s/maintenance',
			replay: true,
			data: [expect.objectContaining({ event: 'set', data: true, topic: '@s/maintenance' })]
		});
		expect(platform.sent.find((f) => f.event === 'f2')?.data).toMatchObject({
			ok: true,
			topic: '@s/maintenance',
			replay: true,
			data: [expect.objectContaining({ event: 'set', data: true, topic: '@s/maintenance' })]
		});

		// Verify Vite codegen extracts scope on live.flag and allows tenant + shared live.stream on same logical name.
		const src = [
			"export const tenantGallery = live.stream('gallery', async () => []);",
			"export const sharedGallery = live.stream('gallery', async () => [], { scope: 'shared' });",
			"export const banner = live.flag('banner', 'hello', { scope: 'shared' });"
		].join('\n');
		expect(_extractStreamScope(src, 'tenantGallery')).toBe('tenant');
		expect(_extractStreamScope(src, 'sharedGallery')).toBe('shared');
		expect(_extractFlagDecl(src, 'banner')).toEqual({ topic: 'banner', initialArg: '"hello"', scope: 'shared' });

		const tmp = mkdtempSync(resolve(tmpdir(), 'shared-codegen-'));
		try {
			const liveDir = resolve(tmp, 'src/live');
			mkdirSync(liveDir, { recursive: true });
			writeFileSync(resolve(liveDir, 'gallery.js'), src);
			const reg = _generateRegistry(liveDir, 'src/live', null, false);
			expect(reg).toContain('__registerFlag("banner", "hello", { scope: \'shared\' });');
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it('wires static and dynamic live.derived and single/windowed live.aggregate on scope: shared with replay', async () => {
		const hooks = realtime({ tenant: (u) => u?.org ?? null });
		const platform = mockPlatform();
		platform.subscribeHook = hooks.subscribe;
		platform.replay = createReplay({ size: 20 });
		_activateDerived(platform);
		setCronPlatform(platform);

		let counter = 0;
		const summary = live.derived(['gallery'], async () => ({ total: counter }), { scope: 'shared', replay: true });
		__register('stats/summary', live.public(summary));
		__registerDerived('stats/summary', summary);

		const dynView = live.derived(
			(boardId) => ['board:' + boardId],
			async (_ctx, boardId) => ({ boardId, rev: counter }),
			{ scope: 'shared', scopeKey: (_ctx, boardId) => boardId }
		);
		__register('stats/dyn', live.public(dynView));
		__registerDerived('stats/dyn', dynView);

		const tally = live.aggregate('votes', {
			count: { init: () => 0, reduce: (acc) => acc + 1 }
		}, { topic: 'tally', scope: 'shared', replay: true });
		__register('stats/tally', live.public(tally));
		__registerAggregate('stats/tally', tally);

		const windowed = live.aggregate('votes', {
			count: { init: () => 0, reduce: (acc) => acc + 1 }
		}, { topic: 'wtally', scope: 'shared', replay: true, windows: { all: { type: 'lifetime' } } });
		__registerAggregate('stats/wtally', windowed);
		__register('stats/wtally/__window/all', live.public(windowed.__windowStreams.all));

		const acmeWs = mockWs({ id: 'u1', org: 'acme' });
		const betaWs = mockWs({ id: 'u1', org: 'beta' });
		const guestWs = mockWs({ id: 'u1' });

		handleRpc(acmeWs, toArrayBuffer({ rpc: 'stats/summary', id: 'sd1', args: [], stream: true }), platform);
		handleRpc(betaWs, toArrayBuffer({ rpc: 'stats/summary', id: 'sd2', args: [], stream: true }), platform);
		handleRpc(guestWs, toArrayBuffer({ rpc: 'stats/summary', id: 'sd3', args: [], stream: true }), platform);
		handleRpc(acmeWs, toArrayBuffer({ rpc: 'stats/dyn', id: 'dd1', args: ['b1'], stream: true }), platform);
		handleRpc(betaWs, toArrayBuffer({ rpc: 'stats/dyn', id: 'dd2', args: ['b1'], stream: true }), platform);
		handleRpc(guestWs, toArrayBuffer({ rpc: 'stats/dyn', id: 'dd3', args: ['b1'], stream: true }), platform);
		handleRpc(acmeWs, toArrayBuffer({ rpc: 'stats/tally', id: 'ag1', args: [], stream: true }), platform);
		handleRpc(guestWs, toArrayBuffer({ rpc: 'stats/wtally/__window/all', id: 'wag1', args: [], stream: true }), platform);
		await flush();

		const sd1 = platform.sent.find((f) => f.event === 'sd1')?.data;
		const sd2 = platform.sent.find((f) => f.event === 'sd2')?.data;
		const sd3 = platform.sent.find((f) => f.event === 'sd3')?.data;
		expect(sd1.topic).toBe('@s/stats/summary');
		expect(sd2.topic).toBe('@s/stats/summary');
		expect(sd3.topic).toBe('@s/stats/summary');

		const dd1 = platform.sent.find((f) => f.event === 'dd1')?.data;
		const dd2 = platform.sent.find((f) => f.event === 'dd2')?.data;
		const dd3 = platform.sent.find((f) => f.event === 'dd3')?.data;
		expect(dd1.topic).toMatch(/^@s\/stats\/dyn~/);
		expect(dd2.topic).toBe(dd1.topic);
		expect(dd3.topic).toBe(dd1.topic);

		expect(platform.sent.find((f) => f.event === 'ag1')?.data).toMatchObject({ ok: true, topic: '@s/tally', data: { count: 0 } });
		expect(platform.sent.find((f) => f.event === 'wag1')?.data).toMatchObject({ ok: true, topic: '@s/wtally:all', data: { count: 0 } });

		// Tenant-scoped publish to 'gallery' / 'votes' must NOT trigger shared derived or aggregate.
		const acmeCtx = ctxFor(platform, { id: 'u1', org: 'acme' });
		counter = 5;
		acmeCtx.publish('gallery', 'add', { id: 1 });
		acmeCtx.publish('votes', 'cast', { v: 1 });
		await flush();
		expect(await platform.replay.since('@s/stats/summary', 0)).toHaveLength(0);
		expect(await platform.replay.since('@s/tally', 0)).toHaveLength(0);

		// Shared publish triggers static derived, dynamic derived, single + windowed aggregates and captures replay!
		acmeCtx.shared.publish('gallery', 'add', { id: 2 });
		acmeCtx.shared.publish('board:b1', 'edit', { ok: true });
		acmeCtx.shared.publish('votes', 'cast', { v: 2 });
		await flush();

		const summaryReplay = await platform.replay.since('@s/stats/summary', 0);
		expect(summaryReplay).toHaveLength(1);
		expect(summaryReplay[0].data).toEqual({ total: 5 });

		const tallyReplay = await platform.replay.since('@s/tally', 0);
		expect(tallyReplay).toHaveLength(1);
		expect(tallyReplay[0].data).toEqual({ count: 1 });

		const winReplay = await platform.replay.since('@s/wtally:all', 0);
		expect(winReplay).toHaveLength(1);
		expect(winReplay[0].data).toEqual({ count: 1 });

		// Revoking Tenant A's tenant on shared dynamic derived removes ONLY Tenant A; Tenant B & guest keep receiving recomputes.
		acmeWs.getUserData().org = 'revoked';
		counter = 9;
		acmeCtx.shared.publish('board:b1', 'edit', { ok: true });
		await flush();
		expect(acmeWs.isSubscribed(dd1.topic)).toBe(false);
		expect(betaWs.isSubscribed(dd1.topic)).toBe(true);
		expect(guestWs.isSubscribed(dd1.topic)).toBe(true);
		const dynUpdates = platform.published.filter((p) => p.topic === dd1.topic && p.data?.rev === 9);
		expect(dynUpdates).toHaveLength(1);
	});

	it('routes live.effect, live.cron, live.webhook, and live.webhooks.outbound with scope: shared', async () => {
		holdCronClock();
		_setTenantResolver((u) => u?.org ?? null);
		const platform = mockPlatform();
		_activateDerived(platform);
		setCronPlatform(platform);

		const effectEvents = [];
		const eff = live.effect(['gallery'], async (event, data) => { effectEvents.push({ event, data }); }, { scope: 'shared' });
		__registerEffect('eff/shared', eff);

		const cronJob = live.cron('* * * * *', 'digest', async (ctx) => {
			ctx.shared.publish('gallery', 'cron-ping', { ok: true });
			return { summary: 'fresh' };
		}, { scope: 'shared' });
		__registerCron('cron/digest', cronJob);

		const inbound = live.webhook('incoming', {
			scope: 'shared',
			verify: () => ({ id: 'w1' }),
			transform: (evt) => ({ event: 'received', data: evt })
		});
		const outbound = live.webhooks.outbound(['outbound-only'], {
			scope: 'shared',
			url: 'https://example.com/hook'
		});
		const incompatible = createDeadLetterStore({ forgetUserId: ({ data }) => data.userId });
		configureWebhooks({ deadLetter: incompatible });
		expect(() => __registerWebhookOut('wh/out', outbound)).toThrow(/forgetTenantId/);
		configureWebhooks({ deadLetter: null });
		__registerWebhookOut('wh/out', outbound);
		expect(() => configureWebhooks({ deadLetter: incompatible })).toThrow(/forgetTenantId/);
		expect(state.webhookDeadLetter).toBe(null);
		expect(outbound.__webhookOutSources).toEqual(['@s/outbound-only']);

		await _tickCron();
		await flush();
		expect(effectEvents).toEqual([{ event: 'cron-ping', data: { ok: true } }]);
		expect(platform.published.some((p) => p.topic === '@s/digest' && p.event === 'set' && p.data.summary === 'fresh')).toBe(true);

		const res = await inbound.handle({ body: '{}', headers: {}, platform });
		expect(res.status).toBe(200);
		expect(platform.published.some((p) => p.topic === '@s/incoming' && p.event === 'received')).toBe(true);
	});

	it('binds shared alarms with tenantId: null and refuses non-null tenant metadata on @s/ recovery', async () => {
		const hooks = realtime({ tenant: (u) => u?.org ?? null });
		const platform = mockPlatform();
		platform.subscribeHook = hooks.subscribe;
		setCronPlatform(platform);

		const fired = [];
		const room = live.room({
			scope: 'shared',
			topic: (_ctx, id) => 'alarm-room:' + id,
			topicArgs: 1,
			init: async () => [],
			alarm: {
				onAlarm: async (ctx) => {
					fired.push({ tenantId: ctx.tenantId });
					ctx.publish('expired', { done: true });
				}
			},
			actions: {
				arm: async (ctx, _id, delayMs) => {
					await ctx.setAlarm(Date.now() + delayMs);
					return 'armed';
				}
			}
		});
		room.__setEnumId?.('alarm/shared');
		__register('alarm/shared/__data', live.public(room.__dataStream));
		__register('alarm/shared/arm', live.public(room.__actions.arm));

		const rows = new Map();
		const scheduled = Promise.withResolvers();
		const completed = Promise.withResolvers();
		let gen = 0;
		const store = {
			async nextGeneration() { return String(++gen); },
			async get(topic) { return rows.get(topic) || null; },
			async set(topic, at, meta, generation) {
				rows.set(topic, { topic, at, meta, generation });
				scheduled.resolve({ topic, meta });
				return true;
			},
			async delete(topic) { return rows.delete(topic); },
			async claim(topic, generation) {
				const row = rows.get(topic);
				if (!row || row.generation !== generation) return null;
				return { attempt: 1 };
			},
			async complete(topic) { rows.delete(topic); completed.resolve(topic); },
			async fail() {},
			async getExecution() { return null; },
			async executions() { return []; },
			async requeue() { return false; },
			async due(nowMs) { return [...rows.values()].filter((r) => r.at <= nowMs); }
		};
		configureAlarm({ store, pollMs: 60000 });

		// Arm from Tenant A: persisted metadata must store tenantId: null.
		const acmeWs = mockWs({ id: 'a1', org: 'acme' });
		handleRpc(acmeWs, toArrayBuffer({ rpc: 'alarm/shared/arm', id: 'a1', args: ['r1', 15] }), platform);
		expect(await scheduled.promise).toMatchObject({ topic: '@s/alarm-room:r1', meta: { tenantId: null } });

		expect(await completed.promise).toBe('@s/alarm-room:r1');
		expect(fired).toEqual([{ tenantId: null }]);
		expect(platform.published.some((p) => p.topic === '@s/alarm-room:r1' && p.event === 'expired')).toBe(true);

		// A corrupted durable row with non-null tenantId for an @s/ wire topic must be ignored (fail closed).
		fired.length = 0;
		rows.set('@s/alarm-room:r1', {
			topic: '@s/alarm-room:r1',
			at: Date.now() - 1000,
			meta: { path: 'alarm/shared/__data', tenantId: 'acme' },
			generation: String(++gen)
		});
		await _pollAlarms();
		expect(fired).toHaveLength(0);
		expect(rows.has('@s/alarm-room:r1')).toBe(true);
	});
});

describe('collision-free shared participant identity, rooms, multiplayer, and MultiplayerRoom client self', () => {
	it('produces injective tenant-qualified participant keys and exposes getIdentityKey(conn, { scope: shared })', () => {
		_setTenantResolver((u) => u?.org ?? null);

		expect(_sharedParticipantKey('acme', '1')).toBe('@t/acme/1');
		expect(_sharedParticipantKey('beta', '1')).toBe('@t/beta/1');
		expect(_sharedParticipantKey(null, '1')).toBe('1');
		// Unscoped user literally named '@t/acme/1' is escaped so it can never collide with tenant acme user '1'.
		expect(_sharedParticipantKey(null, '@t/acme/1')).toBe('__auth_@t/acme/1');
		expect(_sharedParticipantKey(null, '@t/acme/1')).not.toBe(_sharedParticipantKey('acme', '1'));

		const wsA = mockWs({ id: '1', org: 'acme' });
		const wsB = mockWs({ id: '1', org: 'beta' });
		const wsU = mockWs({ id: '1' });
		const wsAnon = mockWs({});

		expect(getIdentityKey(wsA)).toBe('1');
		expect(getIdentityKey(wsA, { scope: 'shared' })).toBe('@t/acme/1');
		expect(getIdentityKey(wsB, { scope: 'shared' })).toBe('@t/beta/1');
		expect(getIdentityKey(wsU, { scope: 'shared' })).toBe('1');
		expect(getIdentityKey(wsAnon, { scope: 'shared' })).toMatch(/^__guest_/);
		expect(_getSurfaceIdentityKey({ user: null, ws: null, tenantId: 'acme' }, true)).toBe('@t/acme/anon');
		expect(_getSurfaceIdentityKey({ user: null, ws: null, tenantId: null }, true)).toBe('anon');
		expect(() => getIdentityKey(wsA, { scope: /** @type {any} */ ('bad') })).toThrow();
	});

	it('isolates identical userIds across tenants in shared live.room (presence, ownerOnly, enumeration, guard, disconnect)', async () => {
		const hooks = realtime({ tenant: (u) => u?.org ?? null });
		const platform = mockPlatform();
		platform.subscribeHook = hooks.subscribe;

		const guardTenants = [];
		const enumTenants = [];
		const ownerChanges = [];

		const room = live.room({
			scope: 'shared',
			topic: (_ctx, id) => 'lobby:' + id,
			topicArgs: 1,
			init: async () => [],
			guard: (ctx) => {
				guardTenants.push(ctx.tenantId);
				if (ctx.tenantId === 'blocked') throw new Error('denied');
			},
			presence: (ctx) => ({ label: (ctx.tenantId || 'public') + ':' + ctx.user.id }),
			owner: true,
			ownerOnly: ['privileged'],
			onOwnerChange: (c) => ownerChanges.push(c),
			enumerable: (ctx) => {
				enumTenants.push(ctx.tenantId);
				return true;
			},
			actions: {
				privileged: async (ctx) => {
					ctx.publish('updated', { by: ctx.tenantId, owner: await ctx.owner() });
					return { ok: true, isOwner: await ctx.isOwner() };
				}
			}
		});
		room.__setEnumId('rooms/shared-lobby');
		__register('rooms/lobby/__data', live.public(room.__dataStream));
		__register('rooms/lobby/__presence', live.public(room.__presenceStream));
		__register('rooms/lobby/__owner', live.public(room.__ownerStream));
		__register('rooms/lobby/__rooms', live.public(room.__roomsStream));
		__register('rooms/lobby/privileged', live.public(room.__actions.privileged));

		const wsA = mockWs({ id: '1', org: 'acme' });
		const wsB = mockWs({ id: '1', org: 'beta' });
		const wsU = mockWs({ id: '1' });
		const wsBlocked = mockWs({ id: '9', org: 'blocked' });

		// Blocked tenant denied by guard (sees real ctx.tenantId === 'blocked').
		handleRpc(wsBlocked, toArrayBuffer({ rpc: 'rooms/lobby/__data', id: 'blk', args: ['main'], stream: true }), platform);
		await flush();
		expect(platform.sent.find((f) => f.event === 'blk')?.data).toMatchObject({ ok: false, code: 'FORBIDDEN' });

		// Tenant A, Tenant B, and unscoped user all have userId === '1' and join the same shared room.
		handleRpc(wsA, toArrayBuffer({ rpc: 'rooms/lobby/__data', id: 'ja', args: ['main'], stream: true }), platform);
		await flush();
		handleRpc(wsB, toArrayBuffer({ rpc: 'rooms/lobby/__data', id: 'jb', args: ['main'], stream: true }), platform);
		await flush();
		handleRpc(wsU, toArrayBuffer({ rpc: 'rooms/lobby/__data', id: 'ju', args: ['main'], stream: true }), platform);
		await flush();

		// Subscribe replies report `self` participant key for shared rooms.
		expect(platform.sent.find((f) => f.event === 'ja')?.data).toMatchObject({ ok: true, topic: '@s/lobby:main', self: '@t/acme/1' });
		expect(platform.sent.find((f) => f.event === 'jb')?.data).toMatchObject({ ok: true, topic: '@s/lobby:main', self: '@t/beta/1' });
		expect(platform.sent.find((f) => f.event === 'ju')?.data).toMatchObject({ ok: true, topic: '@s/lobby:main', self: '1' });

		// Presence roster holds 3 distinct entries (no collision).
		handleRpc(wsB, toArrayBuffer({ rpc: 'rooms/lobby/__presence', id: 'pb', args: ['main'], stream: true }), platform);
		await flush();
		const roster = platform.sent.find((f) => f.event === 'pb')?.data?.data;
		expect(roster.map((e) => e.key).sort()).toEqual(['1', '@t/acme/1', '@t/beta/1']);

		// Owner is Tenant A ('@t/acme/1'); Tenant B ('@t/beta/1') is refused ownerOnly action!
		expect(await _ownerGet(platform, '@s/lobby:main')).toBe('@t/acme/1');
		handleRpc(wsB, toArrayBuffer({ rpc: 'rooms/lobby/privileged', id: 'actB', args: ['main'] }), platform);
		handleRpc(wsA, toArrayBuffer({ rpc: 'rooms/lobby/privileged', id: 'actA', args: ['main'] }), platform);
		await flush();
		expect(platform.sent.find((f) => f.event === 'actB')?.data).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(platform.sent.find((f) => f.event === 'actA')?.data).toMatchObject({ ok: true, data: { ok: true, isOwner: true } });
		expect(platform.published.some((p) => p.topic === '@s/lobby:main' && p.event === 'updated')).toBe(true);

		// Shared enumeration sees the room across tenants and passes viewer's real tenantId to predicate.
		handleRpc(wsB, toArrayBuffer({ rpc: 'rooms/lobby/__rooms', id: 'enB', args: [], stream: true }), platform);
		await flush();
		const listed = platform.sent.find((f) => f.event === 'enB')?.data?.data;
		expect(listed).toEqual([expect.objectContaining({ topic: 'lobby:main', count: 3 })]);
		expect(enumTenants).toContain('beta');
		expect(guardTenants).toContain('blocked');

		// Immediate close of Tenant A removes ONLY '@t/acme/1' and hands ownership to '@t/beta/1'.
		close(wsA, { platform, leave: true });
		await flush();
		expect(await _ownerGet(platform, '@s/lobby:main')).toBe('@t/beta/1');
		expect(_presenceRef.has('@s/lobby:main\0@t/acme/1')).toBe(false);
		expect(_presenceRef.has('@s/lobby:main\0@t/beta/1')).toBe(true);
		expect(_presenceRef.has('@s/lobby:main\u00001')).toBe(true);
		// onOwnerChange receives logical topic stripped of @s/.
		expect(ownerChanges[0]).toMatchObject({ topic: 'lobby:main', owner: '@t/acme/1', reason: 'claimed' });
		expect(ownerChanges[ownerChanges.length - 1]).toMatchObject({ topic: 'lobby:main', owner: '@t/beta/1', previous: '@t/acme/1', reason: 'succeeded' });
	});

	it('recognizes server-assigned self key in MultiplayerRoom even when client calls identify(localUserId)', async () => {
		const probeDir = mkdtempSync(resolve(tmpdir(), 'shared-mp-rune-'));
		try {
			const rootDir = resolve(import.meta.dirname, '..');
			const colorSrc = readFileSync(resolve(rootDir, 'src/shared/color.js'), 'utf8');
			writeFileSync(resolve(probeDir, 'color.js'), colorSrc);
			const runeSrc = readFileSync(resolve(rootDir, 'src/client-multiplayer.svelte.js'), 'utf8')
				.replace(/(['"])\.\/shared\/color\.js\1/g, "'./color.js'")
				.replace(/(['"])\.\/client\/multiplayer-rpc\.js\1/g, JSON.stringify(pathToFileURL(resolve(rootDir, 'src/client/multiplayer-rpc.js')).href))
				.replace('./client/current.js', pathToFileURL(resolve(rootDir, 'src/client/current.js')).href)
				.replace(/(['"])\.\/client\/rpc-error\.js\1/g, JSON.stringify(pathToFileURL(resolve(rootDir, 'src/client/rpc-error.js')).href));
			const { js } = compileModule(runeSrc, { filename: 'client-multiplayer.svelte.js', generate: 'client' });
			const svelteClientIndex = pathToFileURL(resolve(rootDir, 'node_modules/svelte/src/index-client.js')).href;
			const svelteClientReact = pathToFileURL(resolve(rootDir, 'node_modules/svelte/src/reactivity/index-client.js')).href;
			const out = resolve(probeDir, 'client-multiplayer.js');
			writeFileSync(out, js.code
				.replace(/(['"])svelte\/reactivity\1/g, JSON.stringify(svelteClientReact))
				.replace(/from (['"])svelte\1/g, 'from ' + JSON.stringify(svelteClientIndex)));
			const { MultiplayerRoom, localKeySource } = await import(pathToFileURL(out).href);

			let pushSelf;
			const presenceStore = {
				subscribe(fn) {
					fn([
						{ key: '@t/acme/1', data: { name: 'Acme Alice' }, typing: true },
						{ key: '@t/beta/1', data: { name: 'Beta Bob' }, typing: true }
					]);
					return () => {};
				},
				__subscribeSelf(fn) {
					pushSelf = fn;
					fn(null);
					return () => {};
				}
			};
			const ownerStore = { subscribe(fn) { fn({ key: '@t/acme/1', reason: 'claimed' }); return () => {}; } };
			const emptyStore = { subscribe(fn) { fn([]); return () => {}; } };
			const statusStore = { subscribe(fn) { fn('connected'); return () => {}; } };

			const meSource = localKeySource('1');
			const room = new MultiplayerRoom({
				me: meSource,
				presence: presenceStore,
				cursors: emptyStore,
				owner: ownerStore,
				status: statusStore,
				membership: emptyStore
			});

			// Before server reports self, falls back to identify('1').
			expect(room.me).toBe('1');
			expect(room.isOwner).toBe(false);

			// Once shared room stream reports server self '@t/acme/1', me/others/typing/isOwner all match.
			pushSelf('@t/acme/1');
			expect(room.me).toBe('@t/acme/1');
			expect(room.isOwner).toBe(true);
			expect(room.others.map((o) => o.key)).toEqual(['@t/beta/1']);
			expect(room.typing).toEqual(['@t/beta/1']);
			room.destroy();
		} finally {
			rmSync(probeDir, { recursive: true, force: true });
		}
	});
});

describe('live.forget erasure across shared surfaces and cascade.sharedCrdt', () => {
	it('erases one tenant user from shared room, owner, smooth, dead-letter, and sharedCrdt without touching another tenant', async () => {
		const hooks = realtime({ tenant: (u) => u?.org ?? null });
		const platform = mockPlatform();
		platform.subscribeHook = hooks.subscribe;
		_setSmoothRuntime(smoothPlugin);

		// 1. Shared room with Tenant A user '1', Tenant B user '1', and unscoped user '1'.
		const mp = live.multiplayer({
			scope: 'shared',
			topic: (_ctx, id) => 'board:' + id,
			topicArgs: 1,
			presence: (ctx) => ({ name: ctx.tenantId || 'public' }),
			cursors: true,
			owner: true
		});
		__register('fgt/board/__data', live.public(mp.__dataStream));
		const wsA = mockWs({ id: '1', org: 'acme' });
		const wsB = mockWs({ id: '1', org: 'beta' });
		const wsU = mockWs({ id: '1' });
		handleRpc(wsA, toArrayBuffer({ rpc: 'fgt/board/__data', id: 'j1', args: ['g1'], stream: true }), platform);
		await flush();
		handleRpc(wsB, toArrayBuffer({ rpc: 'fgt/board/__data', id: 'j2', args: ['g1'], stream: true }), platform);
		await flush();
		handleRpc(wsU, toArrayBuffer({ rpc: 'fgt/board/__data', id: 'j3', args: ['g1'], stream: true }), platform);
		await flush();
		expect(await _ownerGet(platform, '@s/board:g1')).toBe('@t/acme/1');

		// 2. Shared smooth world with Tenant A user '1' and Tenant B user '1' (interest enabled so registry + interest state track both).
		const world = live.smooth({
			scope: 'shared',
			topic: (_ctx, id) => 'arena:' + id,
			topicArgs: 1,
			tickMs: 50,
			initial: { x: 0 },
			interest: { position: (s) => ({ x: s.x, y: 0 }), radius: 100 },
			guard: () => true,
			apply: (s) => s
		});
		__register('fgt/world/__smooth/sync', live.public(world.__smoothSync));
		handleRpc(wsA, toArrayBuffer({ rpc: 'fgt/world/__smooth/sync', id: 'sm1', args: ['a1'] }), platform);
		handleRpc(wsB, toArrayBuffer({ rpc: 'fgt/world/__smooth/sync', id: 'sm2', args: ['a1'] }), platform);
		await flush();
		const smoothRec = _smoothTopics.get('@s/arena:a1');
		expect(smoothRec.registry.has('@t/acme/1')).toBe(true);
		expect(smoothRec.registry.has('@t/beta/1')).toBe(true);

		// 3. Built-in dead-letter store holding tenant and shared records keyed by shared participant keys.
		const dlq = createDeadLetterStore({
			forgetUserId: ({ data }) => data?.author ?? null,
			forgetTenantId: ({ data }) => data.tenant
		});
		configureWebhooks({ deadLetter: dlq });
		expect(() => dlq.add({ topic: '@s/ev', data: { author: '1' } })).toThrow(/tenant id/);
		dlq.add({ webhookId: 'w1', topic: '@t/acme/ev', event: 'e', data: { author: '1' }, failedAt: Date.now() });
		dlq.add({ webhookId: 'w1', topic: '@s/ev', event: 'e', data: { author: '1', tenant: 'acme' }, failedAt: Date.now() });
		dlq.add({ webhookId: 'w1', topic: '@s/ev', event: 'e', data: { author: '1', tenant: 'beta' }, failedAt: Date.now() });

		// 4. CRDT declarations holding tenant and shared replicas.
		const loadedDocs = new Set(['@t/acme/priv', '@t/beta/priv', '@s/pub-gallery', 'pub-gallery']);
		_crdtDecls.set('decl-all', {
			key: 'decl-all',
			authority: { drop: (name) => loadedDocs.delete(name) }
		});

		// Validation checks on cascade.crdt and cascade.sharedCrdt.
		await expect(live.forget('1', { tenantId: 'acme', cascade: { crdt: ['@s/pub-gallery'] } }))
			.rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		for (const bad of ['__bad', '@t/acme/bad', '@s/bad', '']) {
			await expect(live.forget('1', { tenantId: 'acme', cascade: { sharedCrdt: [bad] } }))
				.rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		}

		// Erase Tenant A user '1' with both tenant crdt and sharedCrdt drops.
		const inFlightStart = monotonicNow();
		configureForget({ jobs: createForgetJobStore(), hashKey: 'k'.repeat(32) });
		const res = await live.forget('1', {
			tenantId: 'acme',
			cascade: { crdt: ['priv'], sharedCrdt: ['pub-gallery'] }
		});
		expect(res.ok).toBe(true);
		expect(res.surfaces.presence).toBe(1);
		expect(res.surfaces.smooth).toBeGreaterThanOrEqual(1);
		expect(res.surfaces.webhookDeadLetter).toBe(2);
		expect(dlq.purgeUser(null, '1')).toBe(0);
		expect(res.surfaces.crdtDocs).toBe(2);

		// Tenant A erased; Tenant B and unscoped user completely untouched!
		expect(_presenceRef.has('@s/board:g1\0@t/acme/1')).toBe(false);
		expect(_presenceRef.has('@s/board:g1\0@t/beta/1')).toBe(true);
		expect(_presenceRef.has('@s/board:g1\u00001')).toBe(true);
		expect(await _ownerGet(platform, '@s/board:g1')).toBe('@t/beta/1');
		expect(smoothRec.registry.has('@t/acme/1')).toBe(false);
		expect(smoothRec.registry.has('@t/beta/1')).toBe(true);
		expect(state.webhookDeadLetter.list({ topic: '@s/ev' }).map((r) => r.userId)).toEqual(['@t/beta/1']);
		expect([...loadedDocs].sort()).toEqual(['@t/beta/priv', 'pub-gallery']);

		// Late in-flight dead-letter capture (started before forget) for the forgotten tenant user on @s/ev hits the tombstone; other tenant still accepted.
		expect(dlq.add({ webhookId: 'w1', topic: '@s/ev', event: 'e', data: { author: '1', tenant: 'acme' }, failedAt: Date.now(), startedAt: inFlightStart })).toBe(null);
		expect(dlq.add({ webhookId: 'w1', topic: '@s/ev', event: 'e', data: { author: '1', tenant: 'beta' }, failedAt: Date.now(), startedAt: inFlightStart })).not.toBe(null);
		expect(dlq.list({ topic: '@s/ev' }).map((r) => r.userId)).toEqual(['@t/beta/1', '@t/beta/1']);

		// Resume runs cleanly with no leftover failures.
		expect(await resumeForgetJobs()).toEqual({ total: 0, completed: 0, failed: 0, results: [] });
	});
});

describe('shared-surface boundary hardening regressions', () => {
	it('prevents @-prefixed tenant dynamic factories from intercepting @s/ and static @t/ streams across piiRedact, coalesceBy, and replay', async () => {
		const hooks = realtime({ tenant: (u) => u?.org ?? null });
		const platform = mockPlatform();
		platform.subscribeHook = hooks.subscribe;
		platform.replay = createReplay({ size: 20 });
		const relayCoalescedCalls = [];
		platform.relayCoalesced = (topic, event, data, key) => {
			relayCoalescedCalls.push({ topic, event, data, key });
			return true;
		};

		// Tenant dynamic stream starting with '@' with all three declaration-time pattern features.
		const atTenantDyn = live.stream(
			(_ctx, ns, id) => '@' + ns + '/' + id,
			async () => [],
			{
				piiRedact: { fields: { secret: 'omit' } },
				coalesceBy: (d) => d.group,
				replay: true
			}
		);
		// 3-segment '@'-prefixed tenant dynamic stream that matches '@t/<tenant>/<name>' shape if tenant prefix were not stripped first.
		const atTenantThreeSeg = live.stream(
			(_ctx, ns, seg, name) => '@' + ns + '/' + seg + '/' + name,
			async () => [],
			{
				piiRedact: { fields: { secret: 'omit' } },
				coalesceBy: (d) => d.group,
				replay: true
			}
		);
		// Dynamic shared stream resolving to 'gallery' (wire '@s/gallery') WITHOUT piiRedact, coalesceBy, or replay.
		const sharedDyn = live.stream(
			(_ctx, name) => name,
			async () => [],
			{ scope: 'shared' }
		);
		// Static tenant stream 'staticName' (wire '@t/acme/staticName') WITHOUT piiRedact, coalesceBy, or replay.
		const staticTenant = live.stream(
			'staticName',
			async () => []
		);
		__register('reg/at-dyn', live.public(atTenantDyn));
		__register('reg/at-3seg', live.public(atTenantThreeSeg));
		__register('reg/shared-dyn', live.public(sharedDyn));
		__register('reg/static-tenant', live.public(staticTenant));

		// Direct resolver assertions.
		expect(_resolveRedactor('@s/gallery')).toBe(null);
		expect(_resolveCoalesce('@s/gallery')).toBe(null);
		expect(_resolveRedactor('@t/acme/staticName')).toBe(null);
		expect(_resolveCoalesce('@t/acme/staticName')).toBe(null);

		// Tenant dynamic stream's own valid topic ('@foo/bar') still matches all three.
		expect(_resolveRedactor('@t/acme/@foo/bar')).not.toBe(null);
		expect(_resolveCoalesce('@t/acme/@foo/bar')).not.toBe(null);

		// Publish to dynamic shared stream '@s/gallery' and static tenant stream '@t/acme/staticName'.
		const acmeCtx = ctxFor(platform, { id: 'u1', org: 'acme' });
		acmeCtx.shared.publish('gallery', 'created', { secret: 'shared-raw', group: 'g1' });
		acmeCtx.publish('staticName', 'created', { secret: 'static-raw', group: 'g2' });
		await flush();

		expect(platform.published.find((p) => p.topic === '@s/gallery')?.data).toEqual({ secret: 'shared-raw', group: 'g1' });
		expect(platform.published.find((p) => p.topic === '@t/acme/staticName')?.data).toEqual({ secret: 'static-raw', group: 'g2' });
		expect(relayCoalescedCalls).toEqual([]);
		expect(await platform.replay.since('@s/gallery', 0)).toEqual([]);
		expect(await platform.replay.since('@t/acme/staticName', 0)).toEqual([]);

		// Meanwhile publishing to the tenant '@'-prefixed dynamic stream's own topic still redacts, coalesces, and replays.
		acmeCtx.publish('@foo/bar', 'created', { secret: 'hide-me', group: 'g3' });
		await flush();
		expect(relayCoalescedCalls).toEqual([
			{ topic: '@t/acme/@foo/bar', event: 'created', data: { group: 'g3' }, key: 'g3' }
		]);
		delete platform.relayCoalesced;
		acmeCtx.publish('@foo/baz', 'created', { secret: 'hide-too', group: 'g4' });
		await flush();
		const rep = await platform.replay.since('@t/acme/@foo/baz', 0);
		expect(rep).toHaveLength(1);
		expect(rep[0].data).toEqual({ group: 'g4' });
	});

	it('rejects live.aggregate combining replay with relayOutput: false or forget: reset', () => {
		const reducers = { count: { init: () => 0, reduce: (acc) => acc + 1 } };
		expect(() => live.aggregate('votes', reducers, { topic: 'tally', relayOutput: false, replay: true }))
			.toThrow(LiveError);
		try {
			live.aggregate('votes', reducers, { topic: 'tally', scope: 'shared', relayOutput: false, replay: true });
		} catch (err) {
			expect(err).toBeInstanceOf(LiveError);
			expect(err.code).toBe('VALIDATION');
		}

		expect(() => live.aggregate('votes', reducers, { topic: 'tally', forget: 'reset', replay: true }))
			.toThrow(LiveError);
		try {
			live.aggregate('votes', reducers, {
				topic: 'wtally',
				scope: 'shared',
				forget: 'reset',
				replay: { size: 10 },
				windows: { all: { type: 'lifetime' } }
			});
		} catch (err) {
			expect(err).toBeInstanceOf(LiveError);
			expect(err.code).toBe('VALIDATION');
		}

		// Compatible combinations remain accepted.
		expect(() => live.aggregate('votes', reducers, { topic: 'tally-ok', scope: 'shared', forget: 'retain', replay: true })).not.toThrow();
		expect(() => live.aggregate('votes', reducers, { topic: 'tally-local', relayOutput: false, forget: 'reset' })).not.toThrow();
	});

	it('purges rec.cells PII in live.forget and refuses denied/unguarded __smoothcell:@s/ subscriptions', async () => {
		const denyCell = '__smoothcell:@s/cells-arena:a1#0,0';
		const hooks = realtime({
			tenant: (u) => u?.org ?? null,
			subscribe: (ws, _logical, gateCtx) => {
				if (gateCtx.wireTopic === denyCell && ws.getUserData().id === '2') return 'FORBIDDEN';
				return true;
			}
		});
		const platform = mockPlatform();
		platform.subscribeHook = hooks.subscribe;
		_setSmoothRuntime(smoothPlugin);

		const world = live.smooth({
			scope: 'shared',
			topic: (_ctx, id) => 'cells-arena:' + id,
			topicArgs: 1,
			tickMs: 50,
			initial: { x: 10, y: 20 },
			interest: {
				cells: true, radius: 100, cell: 256, position: s => s,
				observer: key => key === '@t/acme/1'
			},
			guard: () => true,
			apply: (s, cmd) => ({ x: s.x + (cmd.dx || 0), y: s.y + (cmd.dy || 0) })
		});
		__register('fgt/cells/__smooth/sync', live.public(world.__smoothSync));
		__register('fgt/cells/__smooth/center', live.public(world.__smoothCenter));

		const wsA = mockWs({ id: '1', org: 'acme' });
		const wsB = mockWs({ id: '1', org: 'beta' });
		const wsC = mockWs({ id: '2', org: 'acme' });
		async function call(ws, id, center) {
			const rpc = 'fgt/cells/__smooth/' + (center ? 'center' : 'sync');
			const args = center ? ['a1', center] : ['a1'];
			handleRpc(ws, toArrayBuffer({ rpc, id, args }), platform);
			const result = () => platform.sent.find(p => p.topic === '__rpc' && p.event === id)?.data;
			await expect.poll(result).toBeDefined();
			return result();
		}
		expect(await call(wsA, 'cs1')).toMatchObject({ ok: true });
		expect(await call(wsB, 'cs2')).toMatchObject({ ok: true });

		const rec = _smoothTopics.get('@s/cells-arena:a1');
		// A refused cell rolls back the entire initial placement, including the
		// global subscription. An existing viewer's grants are unaffected.
		expect(await call(wsC, 'cs3')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(wsC.getTopics()).toEqual([]);
		expect(rec.cells.tabs.has('@t/acme/2')).toBe(false);
		expect(wsB.isSubscribed(denyCell)).toBe(true);
		expect(rec.cells.subs.get('@t/beta/1').has('all')).toBe(true);

		// The Acme viewer has no active entity. Simulate retained spatial history
		// from a previous player role, alongside the current spectator grants.
		expect(await call(wsA, 'cc1', { x: 500, y: 600 })).toMatchObject({ ok: true });
		expect(await call(wsB, 'cc2', { x: 500, y: 600 })).toMatchObject({ ok: true });
		rec.cells.lastPos.set('@t/acme/1', { x: 10, y: 20 });
		rec.cells.lastPos.set('@t/beta/1', { x: 10, y: 20 });
		rec.cells.entityCell.set('@t/acme/1', '1,2');
		rec.cells.entityCell.set('@t/beta/1', '1,2');

		expect(rec.cells.centers.has('@t/acme/1')).toBe(true);
		expect(rec.cells.lastPos.has('@t/acme/1')).toBe(true);
		expect(rec.cells.entityCell.has('@t/acme/1')).toBe(true);

		// Forget Tenant A user '1': all four rec.cells maps are purged for acme without touching beta.
		const res = await live.forget('1', { tenantId: 'acme' });
		expect(res.ok).toBe(true);
		expect(rec.cells.subs.has('@t/acme/1')).toBe(false);
		expect(rec.cells.tabs.has('@t/acme/1')).toBe(false);
		expect(wsA.getTopics().filter(t => t.startsWith('__smoothcell:'))).toEqual([]);
		expect(rec.cells.centers.has('@t/acme/1')).toBe(false);
		expect(rec.cells.lastPos.has('@t/acme/1')).toBe(false);
		expect(rec.cells.entityCell.has('@t/acme/1')).toBe(false);
		expect(rec.cells.subs.has('@t/beta/1')).toBe(true);
		expect(rec.cells.centers.has('@t/beta/1')).toBe(true);
		expect(rec.cells.lastPos.has('@t/beta/1')).toBe(true);
		expect(rec.cells.entityCell.has('@t/beta/1')).toBe(true);

		// An explicit camera pan must retain its old grants if the adapter
		// refuses synchronously or omits the required tenant hooks.
		const before = wsB.getTopics().sort();
		platform.subscribe = vi.fn(() => 'FORBIDDEN');
		await call(wsB, 'cc3', { x: 3000, y: 4000 });
		expect(platform.subscribe).toHaveBeenCalled();
		expect(wsB.getTopics().sort()).toEqual(before);
		platform.subscribe = vi.fn((ws, topic) => { ws.subscribe(topic); return null; });
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			await call(wsB, 'cc4', { x: 3000, y: 4000 });
			expect(platform.subscribe).toHaveBeenCalled();
			expect(wsB.getTopics().sort()).toEqual(before);
			expect(rec.cells.centers.get('@t/beta/1')).toMatchObject({ x: 500, y: 600 });
		} finally {
			warn.mockRestore();
		}
	});

	it('validates ctx.publish, ctx.batch(list), and ctx.publishBatched(list) eagerly inside ctx.batch(fn) so invalid topics drop the entire batch', () => {
		_setTenantResolver((u) => u?.org ?? null);
		const platform = mockPlatform();
		const scoped = ctxFor(platform, { id: 'u1', org: 'acme' });
		const unscoped = ctxFor(platform, { id: 'g1' });

		// Invalid ctx.publish('@s/...') inside ctx.batch(fn) throws eagerly and publishes NOTHING.
		expect(() => scoped.batch(() => {
			scoped.publish('ok', 'e', 1);
			scoped.publish('@s/forged', 'e', 2);
		})).toThrow(/'@s\/'-prefixed/);
		expect(platform.published).toEqual([]);

		// Invalid ctx.publish('__sys') inside ctx.batch(fn) throws eagerly and publishes NOTHING.
		expect(() => scoped.batch(() => {
			scoped.publish('ok', 'e', 1);
			scoped.publish('__sys', 'e', 2);
		})).toThrow(/'__'-prefixed/);
		expect(platform.published).toEqual([]);

		// Invalid unscoped ctx.publish('@t/acme/x') inside ctx.batch(fn) throws eagerly and publishes NOTHING.
		expect(() => unscoped.batch(() => {
			unscoped.publish('ok', 'e', 1);
			unscoped.publish('@t/acme/x', 'e', 2);
		})).toThrow(/'@t\/'-prefixed/);
		expect(platform.published).toEqual([]);

		// Invalid ctx.batch(list) and ctx.publishBatched(list) inside ctx.batch(fn) drop earlier buffered publishes too.
		expect(() => scoped.batch(() => {
			scoped.publish('ok', 'e', 1);
			scoped.batch([{ topic: '@s/forged', event: 'e', data: 2 }]);
		})).toThrow(/'@s\/'-prefixed/);
		expect(() => scoped.batch(() => {
			scoped.publish('ok', 'e', 1);
			scoped.publishBatched([{ topic: '__sys', event: 'e', data: 2 }]);
		})).toThrow(/'__'-prefixed/);
		expect(platform.published).toEqual([]);
	});

	it('rejects empty static logical topics at declaration time for shared live.stream and live.channel', () => {
		expect(() => live.stream('', async () => [], { scope: 'shared' })).toThrow(/non-empty string/);
		expect(() => live.channel('', { scope: 'shared' })).toThrow(/non-empty string/);
	});

	it('isolates socketless anonymous callers by tenant in shared dynamic live.derived scope', () => {
		const acmeAnon = { user: null, ws: null, tenantId: 'acme' };
		const betaAnon = { user: null, ws: null, tenantId: 'beta' };
		const bareAnon = { user: null, ws: null, tenantId: null };

		const scopeA = _derivedScope(acmeAnon, [], undefined, true);
		const scopeB = _derivedScope(betaAnon, [], undefined, true);
		const scopeU = _derivedScope(bareAnon, [], undefined, true);

		expect(scopeA).toEqual(['guest', '@t/acme/anon']);
		expect(scopeB).toEqual(['guest', '@t/beta/anon']);
		expect(scopeU).toEqual(['guest', 'anon']);
		expect(_matchesDerivedScope(acmeAnon, [], undefined, scopeA, true)).toBe(true);
		expect(_matchesDerivedScope(betaAnon, [], undefined, scopeA, true)).toBe(false);
		expect(_matchesDerivedScope(bareAnon, [], undefined, scopeA, true)).toBe(false);
	});

	it('tracks MultiplayerRoom subscription when reading room.me on an unheld room', async () => {
		const probeDir = mkdtempSync(resolve(tmpdir(), 'shared-mp-me-'));
		try {
			const rootDir = resolve(import.meta.dirname, '..');
			const colorSrc = readFileSync(resolve(rootDir, 'src/shared/color.js'), 'utf8');
			writeFileSync(resolve(probeDir, 'color.js'), colorSrc);
			const runeSrc = readFileSync(resolve(rootDir, 'src/client-multiplayer.svelte.js'), 'utf8')
				.replace(/(['"])\.\/shared\/color\.js\1/g, "'./color.js'")
				.replace(/(['"])\.\/client\/multiplayer-rpc\.js\1/g, JSON.stringify(pathToFileURL(resolve(rootDir, 'src/client/multiplayer-rpc.js')).href))
				.replace('./client/current.js', pathToFileURL(resolve(rootDir, 'src/client/current.js')).href)
				.replace(/(['"])\.\/client\/rpc-error\.js\1/g, JSON.stringify(pathToFileURL(resolve(rootDir, 'src/client/rpc-error.js')).href));
			const { js } = compileModule(runeSrc, { filename: 'client-multiplayer.svelte.js', generate: 'client' });
			const svelteClientIndex = pathToFileURL(resolve(rootDir, 'node_modules/svelte/src/index-client.js')).href;
			const svelteClientReact = pathToFileURL(resolve(rootDir, 'node_modules/svelte/src/reactivity/index-client.js')).href;
			const out = resolve(probeDir, 'client-multiplayer.js');
			writeFileSync(out, js.code
				.replace(/(['"])svelte\/reactivity\1/g, JSON.stringify(svelteClientReact))
				.replace(/from (['"])svelte\1/g, 'from ' + JSON.stringify(svelteClientIndex)));

			// Build a tiny Svelte 5 probe module that creates a MultiplayerRoom inside an unowned
			// $derived (so `#held` stays false) and observes ONLY `room.me` inside an effect.
			const harnessSrc = `
				import { flushSync } from 'svelte';
				import { MultiplayerRoom, localKeySource } from './client-multiplayer.js';
				export function runMeTrackProbe(deps) {
					const observed = [];
					const room = $derived.by(() => new MultiplayerRoom({ me: localKeySource('1'), ...deps }));
					const dispose = $effect.root(() => {
						$effect(() => {
							observed.push(room.me);
						});
					});
					flushSync();
					return { observed, flushSync, dispose };
				}
			`;
			const harnessCompiled = compileModule(harnessSrc, { filename: 'probe.svelte.js', generate: 'client' });
			const harnessOut = resolve(probeDir, 'probe.js');
			writeFileSync(harnessOut, harnessCompiled.js.code
				.replace(/from (['"])svelte\1/g, 'from ' + JSON.stringify(svelteClientIndex)));
			const { runMeTrackProbe } = await import(pathToFileURL(harnessOut).href);

			let subscribed = 0;
			let pushSelf = null;
			const presenceStore = {
				subscribe(fn) {
					subscribed++;
					fn([]);
					return () => {};
				},
				__subscribeSelf(fn) {
					pushSelf = fn;
					fn(null);
					return () => {};
				}
			};
			const emptyStore = { subscribe(fn) { fn([]); return () => {}; } };
			const statusStore = { subscribe(fn) { fn('connected'); return () => {}; } };

			const probe = runMeTrackProbe({
				presence: presenceStore,
				cursors: emptyStore,
				status: statusStore,
				membership: emptyStore
			});
			try {
				expect(subscribed).toBe(1);
				expect(probe.observed).toEqual(['1']);
				pushSelf('@t/acme/1');
				probe.flushSync();
				expect(probe.observed).toEqual(['1', '@t/acme/1']);
			} finally {
				probe.dispose();
			}
		} finally {
			rmSync(probeDir, { recursive: true, force: true });
		}
	});

	it('resolves module-local const option bindings in _extractStreamScope and _extractFlagDecl', () => {
		const src = [
			"const SHARED = 'shared';",
			"const sharedOpts = { scope: 'shared', merge: 'set' };",
			"const frozenOpts = Object.freeze({ scope: SHARED });",
			"const baseOpts = { scope: 'shared' };",
			"export const s1 = live.stream('gallery', async () => [], sharedOpts);",
			"export const s2 = live.stream('gallery2', async () => ({ scope: 'shared' }), { merge: 'set' });",
			"export const s3 = live.stream('gallery3', async () => [], { ...baseOpts, merge: 'latest' });",
			"export const s4 = live.stream('gallery4', async () => [], frozenOpts);",
			"export const f1 = live.flag('banner', false, sharedOpts);",
			"export const f2 = live.flag('banner2', 'ok', { ...baseOpts, replay: false });",
			"export const f3 = live.flag('banner3', 1, frozenOpts);"
		].join('\n');
		expect(_extractStreamScope(src, 's1')).toBe('shared');
		expect(_extractStreamScope(src, 's2')).toBe('tenant');
		expect(_extractStreamScope(src, 's3')).toBe('shared');
		expect(_extractStreamScope(src, 's4')).toBe('shared');
		expect(_extractFlagDecl(src, 'f1')).toEqual({ topic: 'banner', initialArg: 'false', scope: 'shared' });
		expect(_extractFlagDecl(src, 'f2')).toEqual({ topic: 'banner2', initialArg: '"ok"', scope: 'shared' });
		expect(_extractFlagDecl(src, 'f3')).toEqual({ topic: 'banner3', initialArg: '1', scope: 'shared' });
	});

	it('routes shared room actions and multiplayer sub-topics via ctx.shared.publish when custom ctx omits _publishWire', async () => {
		const sharedCalls = [];
		const makeCustomCtx = (user) => ({
			user,
			ws: mockWs(user),
			tenantId: user?.org ?? null,
			platform: mockPlatform(),
			publish(topic) {
				if (typeof topic === 'string' && topic.startsWith('@s/')) {
					throw new Error('ctx.publish must not receive @s/ wire topic');
				}
			},
			shared: {
				publish(topic, event, data, options) {
					sharedCalls.push({ topic, event, data, options });
					return true;
				}
			}
		});

		const room = live.room({
			scope: 'shared',
			topic: (_ctx, id) => 'custom:' + id,
			topicArgs: 1,
			init: async () => [],
			actions: {
				ping: async (ctx) => {
					ctx.publish('pong', { ok: true });
					return 'done';
				}
			}
		});
		const mp = live.multiplayer({
			scope: 'shared',
			topic: (_ctx, id) => 'mpcustom:' + id,
			topicArgs: 1,
			presence: (ctx) => ({ name: ctx.user?.id }),
			cursors: true,
			typing: true,
			reactions: true
		});

		const ctx = makeCustomCtx({ id: 'u1', org: 'acme' });
		const refKey = '@s/mpcustom:m1\0' + getIdentityKey(ctx, { scope: 'shared' });
		_presenceRef.set(refKey, { count: 1, timer: null, data: { name: 'u1' } });
		try {
			await room.__actions.ping(ctx, 'r1');
			await mp.__cursorMove(ctx, 'm1', { x: 1, y: 2 });
			await mp.__presenceUpdate(ctx, 'm1', { typing: true });
			await mp.__reactionEmit(ctx, 'm1', 'fire', { x: 3, y: 4 });
		} finally {
			_presenceRef.delete(refKey);
		}

		expect(sharedCalls.map((c) => [c.topic, c.event])).toEqual([
			['custom:r1', 'pong'],
			['mpcustom:m1:cursors', 'update'],
			['mpcustom:m1:presence', 'update'],
			['mpcustom:m1:reactions', 'reaction']
		]);
	});
});
