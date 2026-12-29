import { it, expect } from 'vitest';
import ts from 'typescript';
import { resolve } from 'node:path';

// These consumers use uWS signatures even when other providers are installed.
const uwsRegistration = `
declare module 'svelte-realtime/server' {
	interface Register { adapter: 'svelte-adapter-uws' }
}
`;

it('accepts typed server options and rejects invalid values', () => {
	const file = resolve(import.meta.dirname, 'smooth-config-consumer.ts').replaceAll('\\', '/');
	const source = uwsRegistration + `
import { configureRevocation, REVOCATION_CLOSE_CODE, REVOCATION_REASONS, type RevocationConfig, type RevocationTarget, type RevocationTransport, configureForget, introspect, live, type SmoothConfig, type TenantConfig, type ClusterBus } from '../src/server.js';
import { onError, onCronError, realtime, type ServerErrorHandler } from '../src/server.js';
const syncBus: ClusterBus = { wrap(platform) { return platform; } };
const asyncBus: ClusterBus = {
  wrap(platform) {
    return {
      ...platform,
      publish: async (...args: Parameters<typeof platform.publish>) => platform.publish(...args),
      publishBatched: async (...args: Parameters<typeof platform.publishBatched>) => platform.publishBatched(...args),
      batch: async (...args: Parameters<typeof platform.batch>) => platform.batch(...args)
    };
  }
};
const publishOnlyBus: ClusterBus = {
  wrap(platform) {
    const { batch, publishBatched, ...rest } = platform;
    return { ...rest, publish: async (...args: Parameters<typeof platform.publish>) => platform.publish(...args) };
  }
};
const wrongBus: ClusterBus = {
  // @ts-expect-error a wrapped publish must return the adapter admission value
  wrap(platform) { return { ...platform, publish: () => 'sent' }; }
};
void syncBus; void asyncBus; void publishOnlyBus; void wrongBus;
const revCode: 4403 = REVOCATION_CLOSE_CODE;
const revReasons: readonly string[] = REVOCATION_REASONS;
const revTransport: RevocationTransport = {
  publish() {},
  subscribe() { return () => {}; }
};
configureRevocation({ transport: revTransport });
configureRevocation({ transport: null });
configureRevocation(null);
live.configureRevocation({ transport: revTransport });
realtime({ revocation: { transport: revTransport } });
realtime({ revocation: null });
const tUser: RevocationTarget = { userId: 'u1', tenantId: 'acme' };
const tSess: RevocationTarget = { sessionId: 's1' };
const tTenant: RevocationTarget = { tenantId: 'acme' };
void live.revoke(tUser, { reason: 'user_banned', excludeSessionId: 's2' });
void live.revoke(tSess);
void live.revoke(tTenant, { reason: 'tenant_suspended' });
// @ts-expect-error transport is required in RevocationConfig
const emptyRevCfg: RevocationConfig = {};
// @ts-expect-error configureRevocation rejects empty object at runtime
configureRevocation({});
// @ts-expect-error realtime({ revocation: {} }) rejects empty object at runtime
realtime({ revocation: {} });
// @ts-expect-error target cannot combine userId and sessionId
const mixedTarget: RevocationTarget = { userId: 'u1', sessionId: 's1' };
// @ts-expect-error live.revoke rejects combining userId and sessionId
void live.revoke({ userId: 'u1', sessionId: 's1' });
// @ts-expect-error reason must be a registered revocation token
void live.revoke({ userId: 'u1' }, { reason: 'reauthenticate' });
void revCode; void revReasons; void emptyRevCfg; void mixedTarget;
import type { StreamOptions } from '../src/server.js';
const projection: StreamOptions = {
	transform: row => ({ id: row.id }),
	transformTopic: name => name.startsWith('audit:')
};
// @ts-expect-error a promise cannot decide a synchronous projection
projection.transformTopic = async name => name.startsWith('audit:');
const legacyHandler = (path: string, err: unknown) => {};
live.derived(['orders'], () => 1, { timeoutMs: Infinity });
live.derived((id: string) => ['orders:' + id], () => 1, { timeoutMs: 2000 });
// @ts-expect-error a deadline must be a number of milliseconds
live.derived(['orders'], () => 1, { timeoutMs: '1s' });
onError(legacyHandler);
const report: ServerErrorHandler = (path, err, source) => {
	if (!source) return;
	const kind: 'derived' | 'effect' | 'aggregate' = source.kind;
	const registered: string = source.path;
	// @ts-expect-error a resolved topic may identify a subscriber
	source.topic;
};
onCronError(report);
onError((path, err, source) => report(path, err, source));
realtime({ onError(path, err, source) { report(path, err, source); } });
import { LiveError, type ErrorMetadata } from '../src/server.js';
import { RpcError } from '../src/client.js';
import type { SmoothCluster, SmoothClusterHandlers, SmoothOwnershipLease } from '../src/server.js';
import type { CrdtCluster } from '../src/server.js';
import { createCrdtCluster } from 'svelte-adapter-uws-extensions/redis/crdt';
const legacy = {
	onMessage() {},
	relayUpdate(_key: string, _topic: string, _bytes: number[]) {},
	requestSync(_key: string, _topic: string, _sv: number[]) {},
	sendSyncReply(_key: string, _topic: string, _bytes: number[]) {}
};
const arrays: CrdtCluster = legacy;
// @ts-expect-error a coordinator opting into binary transport must accept typed bytes
const wrongTransport: CrdtCluster = { ...legacy, binaryBytes: true };
declare const provider: ReturnType<typeof createCrdtCluster>;
const typed: CrdtCluster = Object.assign(provider, { binaryBytes: true });
const save: NonNullable<CrdtCluster['persistWithLease']> = async (topic, persist, hooks) => {
	const signal = new AbortController().signal;
	const fence = 1;
	// @ts-expect-error a coordinator must supply the signal
	await persist.load?.(topic);
	const bytes = hooks.getState();
	if (bytes) {
		// @ts-expect-error a coordinator must supply a fence and signal
		await persist.store(topic, bytes);
		await persist.store(topic, bytes, { fence, signal });
	}
	return { acquired: true, fresh: true, fence, stored: !!bytes, aborted: false };
};
live.doc({ topic: 'legacy', persist: { store(topic, bytes) {} } });
live.map({ topic: 'shared', persist: {
	async store(topic, bytes, info) {
		// @ts-expect-error a single worker or older coordinator omits the lease
		const required: number = info.fence;
		if (!info) throw new Error('Missing lease');
		const fence: number = info.fence;
		const signal: AbortSignal = info.signal;
		// @ts-expect-error a fence is numeric
		const text: string = info.fence;
		return false;
	}
} });
import { TOPIC_WS_COUNTS_WARN_THRESHOLD, SILENT_TOPIC_WARN_DEDUP_MAX, PUBLISH_RATE_WARN_DEDUP_MAX } from 'svelte-realtime/server';
import { configure as configureClient, MAX_OPTIMISTIC_QUEUE_DEPTH, assert, getAssertionCounters } from 'svelte-realtime/client';
configureClient({ upload: { frameSize: 65536, highWaterMark: 4194304, lowWaterMark: 1048576 } });
configureClient({ upload: { chunkSize: 16384 } });
// @ts-expect-error a frame size is in bytes
configureClient({ upload: { frameSize: '64kb' } });
// @ts-expect-error keep nested option names checked
configureClient({ upload: { highWatermark: 42 } });
const thresholds: number[] = [TOPIC_WS_COUNTS_WARN_THRESHOLD, SILENT_TOPIC_WARN_DEDUP_MAX, PUBLISH_RATE_WARN_DEDUP_MAX];
const depth: number = MAX_OPTIMISTIC_QUEUE_DEPTH;
const counters: Map<string, number> = getAssertionCounters();
const checks: void = assert(depth > 0, 'realtime/test.capacity', { depth });
assert(thresholds.every(n => n > 0), 'realtime/test.thresholds');
declare const maybeId: string | undefined;
assert(maybeId !== undefined, 'realtime/test.id');
// @ts-expect-error a production assertion can return even when the condition fails
maybeId.toUpperCase();
// @ts-expect-error a condition must be boolean
assert(depth, 'realtime/test.capacity');
// @ts-expect-error assertion categories must be strings
assert(false, 1);
// @ts-expect-error context is a record
assert(false, 'realtime/test.capacity', 'bad');
// @ts-expect-error counters use string categories
getAssertionCounters().get(1);
void counters; void checks;

const roomOptions = { topicArgs: 0, topic: () => 'rows', init: async () => [] };
live.room({ ...roomOptions, merge: 'crud' });
live.multiplayer({ ...roomOptions, merge: 'latest' });
// @ts-expect-error unknown room strategy
live.room({ ...roomOptions, merge: 'crdu' });
// @ts-expect-error unknown multiplayer strategy
live.multiplayer({ ...roomOptions, merge: 'crdu' });
// @ts-expect-error unknown static derived strategy
live.derived(['rows'], () => [], { merge: 'lates' });
// @ts-expect-error unknown dynamic derived strategy
live.derived(() => ['rows'], () => [], { merge: 'lates' });
// @ts-expect-error unknown channel strategy
live.channel('rows', { merge: 'lates' });
// @ts-expect-error unknown stream strategy
live.stream('rows', async () => [], { merge: 'crdu' });

const card = { id: 1, title: 'news' };
live.room({ ...roomOptions, actions: {
	add(ctx) {
		const accepted: boolean = ctx.publish('created', card);
		// @ts-expect-error the room supplies its own topic
		ctx.publish('other', 'created', card);
		return accepted;
	},
	typed(ctx: import('../src/server.js').LiveContext) { return ctx.user; }
} });
live.multiplayer({ ...roomOptions, actions: {
	edit(ctx) {
		ctx.publish('updated', card);
		// @ts-expect-error an event name must be a string
		ctx.publish(2, card);
	}
} });
live(ctx => {
	ctx.publish('other', 'created', card);
	// @ts-expect-error normal handlers need a topic and event name
	ctx.publish('created', card);
});

import { createMetrics } from 'svelte-adapter-uws-extensions/prometheus';
const metrics = createMetrics();
live.metrics(metrics, { lifeline: true });
function installMetrics(registry: Parameters<typeof live.metrics>[0]) {
  live.metrics(registry);
}
declare const objectRegistry: import('../src/server.js').MetricsRegistry;
installMetrics(objectRegistry);
installMetrics(metrics);
live.metrics({
  counter: ({ name, help, labelNames }) => metrics.counter(name, help, labelNames),
  histogram: ({ name, help, labelNames, buckets }) => metrics.histogram(name, help, { labelNames, buckets }),
  gauge: ({ name, help, labelNames }) => metrics.gauge(name, help, labelNames)
});

declare const coordinator: SmoothCluster;
declare const handlers: SmoothClusterHandlers;
const lease: SmoothOwnershipLease = { epoch: '9007199254740993', leaseMs: 10000 };
coordinator.acquireOwner('__smooth:room');
coordinator.acquireOwner('__smooth:room', undefined);
coordinator.acquireOwner('__smooth:room', lease.epoch);
coordinator.acquireOwner('__smooth:room', null);
const singleArgAcquire: SmoothCluster['acquireOwner'] = async (_topic: string) => lease;
const heldEpochAcquire: SmoothCluster['acquireOwner'] = async (_topic: string, _heldEpoch?: SmoothOwnershipLease['epoch'] | null) => lease;
coordinator.renewOwner('__smooth:room', lease.epoch);
coordinator.relayBroadcast('__smooth:room', 'event', {}, undefined, 0, lease.epoch);
handlers.onBroadcast('__smooth:room', 'event', {}, undefined, 0, 'owner', lease.epoch);
// @ts-expect-error epochs preserve exact decimal strings
const numericEpoch: SmoothOwnershipLease = { epoch: 1, leaseMs: 10000 };
// @ts-expect-error heldEpoch must be a decimal epoch string or null
coordinator.acquireOwner('__smooth:room', 1);
// @ts-expect-error a renewal must name the tenure
coordinator.renewOwner('__smooth:room');
// @ts-expect-error authoritative frames must carry their epoch
handlers.onAck('__smooth:room', 'user', { id: 1, state: {}, t: 0 });
// @ts-expect-error boolean acquisition has no fenced lease
const unfenced: SmoothCluster['acquireOwner'] = async () => true;
void numericEpoch; void unfenced; void singleArgAcquire; void heldEpochAcquire;

const publicError = new LiveError('LIMIT', 'Limit reached', { params: { count: 3 }, details: ['retry', null] });
const receivedError = new RpcError('LIMIT', 'Limit reached', { params: { count: 3 } });
const metadata: ErrorMetadata = { params: publicError.params, details: receivedError.details };
// @ts-expect-error metadata must be JSON-safe
new LiveError('LIMIT', 'Limit reached', { details: 1n });
// @ts-expect-error params must be an object
new RpcError('LIMIT', 'Limit reached', { params: ['bad'] });
// @ts-expect-error public metadata is readonly
if (publicError.params) publicError.params.count = 4;
void metadata;

import { configureWebhooks, createDeadLetterStore, type DeadLetterStore, type DeadLetterPage, type DeadLetterPageOptions } from '../src/server.js';
import type { RedisDeadLetterStore } from 'svelte-adapter-uws-extensions/redis/dead-letter';
import { createConnectionRegistry } from 'svelte-adapter-uws-extensions/redis/registry';
declare const pushRedis: Parameters<typeof createConnectionRegistry>[0];
const strings = createConnectionRegistry(pushRedis, {
  identify: () => 'account-7', sessionIdentify: () => 'session-7'
});
live.configurePush({ remoteRegistry: strings });
const identities = createConnectionRegistry(pushRedis, {
  identifyIdentity: () => ({ tenantId: 'workshop', userId: 'account-7' })
});
// @ts-expect-error push routes use string targets, while this registry requires identity objects
live.configurePush({ remoteRegistry: identities });
declare const redisDeadLetter: RedisDeadLetterStore;
live(async (_ctx) => 1, { timeout: 300_000 });
live.stream('budget', async (_ctx) => [], { timeout: 300_000 });
live.upload(async (_ctx) => 1, { timeout: 300_000 });
// @ts-expect-error timeout is numeric
live(async (_ctx) => 1, { timeout: '300000' });
// @ts-expect-error timeout is numeric
live.stream('budget', async (_ctx) => [], { timeout: '300000' });
// @ts-expect-error timeout is numeric
live.upload(async (_ctx) => 1, { timeout: '300000' });

live.webhooks.outbound(['orders'], { url: 'https://receiver.example/hook', pinCacheMs: 250 });
live.webhooks.outbound(['orders'], { url: 'https://receiver.example/hook', pinCacheMs: 0 });
// @ts-expect-error DNS pin cache durations are numeric
live.webhooks.outbound(['orders'], { url: 'https://receiver.example/hook', pinCacheMs: '250' });

configureWebhooks({ deadLetter: redisDeadLetter });
const asyncDeadLetter: DeadLetterStore = {
  add: async () => null, get: async () => null, remove: async () => false,
  count: async () => 0, list: async () => [],
  summary: async () => ({ total: 0, byTopic: {}, oldest: null, newest: null }),
  purgeUser: async () => 0, clear: async () => {}
};
configureWebhooks({ deadLetter: asyncDeadLetter });
const memoryCount: number = createDeadLetterStore().count();
const pageOptions: DeadLetterPageOptions = { topic: 'orders', limit: 10, maxBytes: 65536, after: null };
const memoryPage: DeadLetterPage = createDeadLetterStore().page(pageOptions);
const asyncPagedDeadLetter: DeadLetterStore = {
  ...asyncDeadLetter, page: async (_options) => ({ records: [], next: null })
};
if (asyncPagedDeadLetter.page) {
  const page: DeadLetterPage = await asyncPagedDeadLetter.page({ after: memoryPage.next });
  void page;
}
// @ts-expect-error a continuation is an opaque string, not an offset
createDeadLetterStore().page({ after: 10 });
// @ts-expect-error the limit is numeric
createDeadLetterStore().page({ limit: '10' });
// @ts-expect-error the byte budget is numeric
createDeadLetterStore().page({ maxBytes: '1mb' });
// @ts-expect-error custom stores may omit continuation
asyncDeadLetter.page();
void memoryCount;
const tenantConfig: TenantConfig = { metadata: { entitlement: 'pro', caps: { windowMs: 1000, actions: 1, bytes: 2048, recipientDeliveries: 2, storedBytes: 4096 } } };
const tenant = live.tenant('acme', tenantConfig);
const registered: TenantConfig | null = tenant.config;
void registered;
// @ts-expect-error legacy quota has no enforcement consumer
live.tenant('acme', { quota: { actions: 1 } });
// @ts-expect-error unknown metadata fields are rejected
live.tenant('acme', { metadata: { plan: 'pro' } });
// @ts-expect-error cap windows are required
live.tenant('acme', { metadata: { caps: { actions: 1 } } });
// @ts-expect-error cap values are numeric
live.tenant('acme', { metadata: { caps: { windowMs: 1000, bytes: '2048' } } });
// @ts-expect-error the registry exposes readonly metadata
if (tenant.config?.metadata?.caps) tenant.config.metadata.caps.actions = 2;
// @ts-expect-error handles expose a getter, not a writable config slot
tenant.config = {};
const publicHandler = live.public((ctx, label: string, count: number): string => {
  ctx.signal('reader', 'status', { label });
  return label.repeat(count);
});
const publicTyped: (ctx: import('../src/server.js').LiveContext, label: string, count: number) => string = publicHandler;
const publicAsync = live.public(async (_ctx, count: number): Promise<number> => count);
const publicAsyncTyped: (ctx: import('../src/server.js').LiveContext, count: number) => Promise<number> = publicAsync;
void publicTyped; void publicAsyncTyped;
// @ts-expect-error a public RPC marker requires a handler function
live.public(42);
// @ts-expect-error the marker preserves the required handler arguments
publicHandler({} as import('../src/server.js').LiveContext, 42, 'bad');
const config: SmoothConfig = {
  topic: 'positions', apply: (state) => state, initial: {},
  snapshot: true, snapshotDebounceMs: 250, maxCommandsPerTick: 2
};
const clock = live.smooth(config);
live(async (ctx, room: string) => {
  const waking: Promise<void> = clock.wake(ctx, room);
  await waking;
  // @ts-expect-error a room name alone lacks the caller's scope
  await clock.wake(room);
});
live.smooth({
  ...config, interest: { radius: 100, position: (state) => state },
  hitTest: {
    hitbox: { shape: 'circle', radius: 5 },
    shot: { type: 'ray', origin: (_cmd, state) => state, dir: () => 0, maxDist: 100 },
    onHit: (ctx, target, info) => {
      const rewindMs: number = info.rewindMs;
      ctx.emitEvent('hit', { target: target.key, rewindMs });
      // @ts-expect-error applied rewind duration is numeric
      const text: string = info.rewindMs;
      void text;
    }
  }
});
live.smooth({ topic: 'positions', apply: (state) => state, initial: {}, snapshot: false });
live.smooth({ ...config, onTick: (_world, t) => 5000 - t });
live.smooth({ ...config, onTick: (world) => world.get('a') ? 380 : world.topic === 'b' });
// @ts-expect-error a delay is a number of milliseconds
live.smooth({ ...config, onTick: () => '380' });
// @ts-expect-error snapshots are enabled with a boolean
const invalidSnapshot: SmoothConfig = { ...config, snapshot: 'true' };
// @ts-expect-error the cadence is numeric
const invalidCadence: SmoothConfig = { ...config, snapshotDebounceMs: '250' };
// @ts-expect-error command budgets are numeric
const invalidCommandBudget: SmoothConfig = { ...config, maxCommandsPerTick: '2' };
void invalidCommandBudget;
void invalidSnapshot; void invalidCadence;
configureForget({ hashKey: 'a'.repeat(32) });
configureForget({ hashKey: new Uint8Array(32) });
configureForget({ hashKey: null });
live.forget('user', { hashKey: new Uint8Array(32), onForget: ({ userIdHash }) => { const hash: string = userIdHash; void hash; } });
live.forget('user', { hashKey: null });
// @ts-expect-error audit keys must be strings, byte arrays or null
configureForget({ hashKey: 42 });
// @ts-expect-error audit keys must be strings, byte arrays or null
live.forget('user', { hashKey: true });
const versions = introspect().transport?.versions;
if (versions) {
  const adapter: string | null = versions.adapter;
  const protocol: number | null = versions.protocolRevision;
  const realtime: string | null = versions.realtime;
  const extensions: string | null = versions.extensions;
  void adapter; void protocol; void realtime; void extensions;
}

live.derived((id: string) => [id], (ctx, id: string) => id, {
  scopeKey: (ctx, id) => ctx.user.id + id
});
live.derived(() => ['source'], () => 1, { scopeKey: () => 7 });
// @ts-expect-error scope keys must be synchronous scalars
live.derived(() => ['source'], () => 1, { scopeKey: async () => 'scope' });
// @ts-expect-error object scope keys are not supported
live.derived(() => ['source'], () => 1, { scopeKey: () => ({ id: 'scope' }) });
import type { SmoothCustomShotConfig, SmoothHitTestConfig, SmoothShotTiming } from '../src/server.js';
const customProjectile: SmoothCustomShotConfig = {
  maxRewindMs: 100,
  resolveShot(ctx, command, timing) {
    const identity: string = ctx.identity;
    const bounded: SmoothShotTiming = timing;
    const rewind: number = bounded.rewindMs;
    const sample: number | null = bounded.maxUplink;
    const accepted: boolean = ctx.applyTo(identity, command);
    ctx.emitEvent('projectile', { rewind, sample, accepted });
    // @ts-expect-error admitted timing snapshots are readonly
    timing.reach = 999;
  }
};
const customConfig: SmoothConfig = { ...config, hitTest: customProjectile };
void customConfig;
// @ts-expect-error custom and built-in ray consequences cannot be combined
const mixedShot: SmoothCustomShotConfig = { resolveShot() {}, onHit() {} };
// @ts-expect-error custom resolvers must be functions
const invalidResolver: SmoothCustomShotConfig = { resolveShot: 5 };
void mixedShot; void invalidResolver;
const validRay: SmoothHitTestConfig = {
  shot: { type: 'ray', origin: (_command, state) => state, dir: () => 0, maxDist: 100 },
  hitbox: { shape: 'circle', radius: 5 },
  onHit() {}
};
const mixedProjectileVariable = { ...validRay, resolveShot() {} };
// @ts-expect-error predeclared ray configurations cannot carry a custom resolver
const mixedRayVariable: SmoothHitTestConfig = mixedProjectileVariable;
// @ts-expect-error union assignment rejects mixed modes beyond fresh object literals
const mixedConfigVariable: SmoothConfig = { ...config, hitTest: mixedProjectileVariable };
// @ts-expect-error public declaration rejects the same predeclared mixed configuration
live.smooth({ ...config, hitTest: mixedProjectileVariable });
void mixedRayVariable; void mixedConfigVariable;

const scopedChannel = live.scoped((ctx) => ctx.user?.role === 'admin', live.channel('admin:alerts'));
const scopedDynamicChannel = live.scoped(async (ctx, docId: string) => docId.length > 0, live.channel((ctx, docId: string) => 'cursors:' + docId));
const scopedRpc = live.scoped((ctx, orgId: string) => orgId === 'acme', async (ctx, orgId: string) => orgId.length);
const scopedRpcResult: Promise<number> = scopedRpc({} as any, 'acme');
// @ts-expect-error the predicate must answer with a boolean
live.scoped((ctx) => 'yes', live.channel('admin:alerts'));
// @ts-expect-error the predicate's args must match the handler's
live.scoped((ctx, orgId: number) => orgId > 0, async (ctx, orgId: string) => orgId.length);
// @ts-expect-error the predicate cannot take more args than the handler
live.scoped((ctx, orgId: string, extra: string) => orgId === extra, async (ctx, orgId: string) => orgId.length);
const channelFn: Function = live.channel('admin:alerts');
void scopedChannel; void scopedDynamicChannel; void scopedRpcResult; void channelFn;

live.metrics({
	counter: () => ({ inc() {} }),
	histogram: () => ({ observe() {} }),
	gauge: () => ({ inc() {}, dec() {} })
});
// @ts-expect-error positional registry without extensions markers does not match runtime detection
live.metrics({
	counter: (_name: string, _help: string) => ({ inc() {} }),
	histogram: (_name: string, _help: string, _opts: { labelNames?: string[]; buckets?: number[] }) => ({ observe() {} }),
	gauge: (_name: string, _help: string) => ({ inc() {}, dec() {} }),
	serialize: () => ''
});
live.idempotent({ ttlSeconds: 60 }, async (_ctx) => 1);
live.idempotent({ ttl: 60 }, async (_ctx) => 1);
// @ts-expect-error ttlSeconds must be numeric
live.idempotent({ ttlSeconds: '60' }, async (_ctx) => 1);

`;
	checkConsumer(file, source, {
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler
	});
}, 30000);

it('accepts guards that answer with a boolean', () => {
	const file = resolve(import.meta.dirname, 'guard-consumer.ts').replaceAll('\\', '/');
	const source = `
import { guard, live, LiveError } from '../src/server.js';
export const _guard = guard({ authenticated: true }, (ctx) => ctx.user.role === 'admin', async (ctx) => ctx.user.active === true);
export const throwing = guard((ctx) => { if (!ctx.user) throw new LiveError('FORBIDDEN'); });
const member = async (ctx: any, id: string) => id === ctx.user.board;
live.room({ topic: (ctx, id: string) => id, init: () => [], guard: member });
live.room({ topic: (ctx, id: string) => id, init: () => [], guard: live.access.owner() });
live.multiplayer({ topic: (ctx, id: string) => id, init: () => [], guard: member });
live.smooth({ topic: 'w', initial: {}, apply: (state: any) => state, guard: member });
// @ts-expect-error a guard answers with a boolean or nothing
guard(() => 'admin');
// @ts-expect-error a guard answers with a boolean or nothing
live.smooth({ topic: 'w', initial: {}, apply: (state: any) => state, guard: () => ({ read: true }) });
`;
	checkConsumer(file, source, {
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler
	});
}, 30000);

it('supports explicit loader types, narrower validator inputs and named reaction data', () => {
	const file = resolve(import.meta.dirname, 'explicit-consumer.mts').replaceAll('\\', '/');
	const source = `
import { live, pipe, type LiveContext, type StreamOptions } from 'svelte-realtime/server';
import type { MultiplayerRoom } from 'svelte-realtime/multiplayer';
declare const ctx: LiveContext;
declare const room: MultiplayerRoom;
interface Point { x: number; y: number }
const point: Point = { x: 2, y: 3 };
room.react('wave', point);
class Vector { x = 1; y = 2; *[Symbol.iterator]() { yield this.x; yield this.y; } }
class Position { x = 1; y = 2; [Symbol.toPrimitive]() { return 'position'; } }
room.react('wave', new Vector());
room.react('wave', new Position());
room.react('wave', new Uint8Array([1, 2]));
room.react('wave', null);
function forward<T extends Record<string, unknown>>(value: T) { room.react('wave', value); }
function forwardPoint<T extends Point>(value: T) { room.react('wave', value); }
interface IterablePoint extends Point, Iterable<number> {}
function forwardVector<T extends IterablePoint>(value: T) {
	room.react('wave', value);
	room.here().react('wave', value);
}
forwardVector(new Vector());
interface Vec extends IterablePoint {
	forEach(fn: (n: number) => void): void;
}
function send<T extends Vec>(v: T) {
	room.react('wave', v);
	room.here().react('wave', v);
}
class Pair extends Vector {
	forEach(fn: (n: number) => void) { fn(this.x); fn(this.y); }
}
send(new Pair());
class IndexedPair extends Pair {
	keys() { return [0, 1].values(); }
	values() { return [this.x, this.y].values(); }
	entries() { return [this.x, this.y].entries(); }
}
function sendIndexed<T extends IndexedPair>(v: T) { room.react('wave', v); }
sendIndexed(new IndexedPair());
class Coordinates extends IndexedPair {
	size = 2;
	has(n: number) { return this.x === n || this.y === n; }
}
function sendCoordinates<T extends Coordinates>(v: T) { room.react('wave', v); }
sendCoordinates(new Coordinates());
function sendPosition<T extends Position>(v: T) { room.here().react('wave', v); }
sendPosition(new Position());
function sendBytes<T extends Uint8Array>(v: T) { room.here().react('wave', v); }
declare const readonlyMap: ReadonlyMap<string, number>;
declare const readonlySet: ReadonlySet<number>;
// @ts-expect-error a readonly map is still a collection
room.react('wave', readonlyMap);
// @ts-expect-error a readonly set is still a collection
room.react('wave', readonlySet);
// @ts-expect-error readonly tuples are arrays
room.react('wave', [1, 2] as const);
// @ts-expect-error coordinates on an array do not make it an object on the wire
room.react('wave', Object.assign([1, 2], point));
// @ts-expect-error dates serialize to strings even with own coordinates
room.here().react('wave', Object.assign(new Date(), point));
// @ts-expect-error coordinates do not make a function a data object
room.react('wave', Object.assign(() => {}, point));
const load = (ctx: LiveContext, id: string) => [{ id, at: new Date() }];
const options: StreamOptions = { merge: 'set' };
const topic = (ctx: LiveContext, id: string) => 'docs:' + id;
const docs = live.stream<typeof load>('docs', load, options);
const byId = live.stream<typeof load>(topic, load, options);
const pair: Parameters<typeof live.stream> = [topic, load];
const typedPair: Parameters<typeof live.stream<typeof load>> = [topic, load];
function forwardTopic(fn: Parameters<typeof live.stream>[0]) {
	fn(ctx, 'a');
	return live.stream(fn, load);
}
forwardTopic(topic);
const projected = live.stream<typeof load>(topic, load, { transform: (row: { id: string }) => row.id });
live.stream<typeof load>('docs', load, { args: { safeParse: (input: string[]) => ({ success: true, data: input }) } });
live.stream<typeof load>('docs', load, { args: { '~standard': { version: 1, vendor: 'example', validate: input => ({ value: input }) } } });
live.stream<typeof load>('docs', load, { piiRedact: true });
const first: Date = pipe<typeof byId>(byId, pipe.limit(3))(ctx, 'a')[0].at;
const id: string = live.derived<typeof load>((id: string) => ['docs:' + id], load)(ctx, 'a')[0].id;
const sources = (id: string) => ['docs:' + id];
const forwardDerived = <T extends typeof load>(handler: T) => live.derived<T>(sources, handler);
const forwardedId: string = forwardDerived(load)(ctx, 'a')[0].id;
// @ts-expect-error a generic wrapper cannot supply the wrong source argument
const wrongDerived = <T extends typeof load>(handler: T) => live.derived<T>((n: number) => [String(n)], handler);
live.derived<typeof load>((id: string, page: number) => [id, String(page)], load);
const paged = live.derived<typeof load>((id: string, page = 1) => [id, String(page)], load);
const pageArgs: import('svelte-realtime/server').StreamClientArgs<typeof paged> = ['a', 2];
live.derived<typeof load>(id => [id.toUpperCase()], load);
// @ts-expect-error the forwarded loader still takes a string
forwardDerived(load)(ctx, 42);
// @ts-expect-error a numeric source cannot supply the loader's string id
live.derived<typeof load>((id: number) => [String(id)], load);
// @ts-expect-error scopeKey receives the loader's string id
live.derived<typeof load>(sources, load, { scopeKey: (ctx, id) => id.toFixed() });
// @ts-expect-error a dynamic source cannot restrict recomputation to the leader
live.derived<typeof load>(sources, load, { leaderOnly: true });
const onLeader = { debounce: 2, leaderOnly: true } as const;
live.derived(['docs'], () => [], onLeader);
// @ts-expect-error a named options object must also respect the dynamic source
live.derived<typeof load>(sources, load, onLeader);
// @ts-expect-error the same constraint applies with inferred types
live.derived(sources, load, onLeader);
live.derived(sources, load, { leaderOnly: false });
const local = { debounce: 4, leaderOnly: false };
live.derived(sources, load, local);
const explicitLocal = { debounce: 4, leaderOnly: false } as const;
live.derived<typeof load>(sources, load, explicitLocal);
live.derived<typeof sources>(sources, load, explicitLocal);
live.derived<typeof sources, typeof load>(sources, load, explicitLocal);
// @ts-expect-error a named true flag cannot target a dynamic source
live.derived<typeof sources, typeof load>(sources, load, onLeader);
// @ts-expect-error a known true flag still requires a fixed source list
live.derived(sources, load, { debounce: 4, leaderOnly: true });
live.derived<typeof sources>(sources, load);
live.derived<typeof sources, typeof load>(sources, load);
const names: string[] = live.derived<() => string[]>(() => ['docs'], () => ['name'])();
const constant = () => ['docs'];
live.derived<typeof constant>(constant, ctx => [ctx.user.id])(ctx);
const optional = (_ctx: LiveContext, id = 'all') => [id];
live.derived<typeof optional>(sources, optional);
const flexible = (_ctx: LiveContext, id: number | string) => [id];
live.derived<typeof flexible>(sources, flexible);
const inferred = live.derived(sources, (ctx, id) => id.toUpperCase(), { scopeKey: (ctx, id) => id.toLowerCase() });
// @ts-expect-error source arguments have contextual string types in the callback
live.derived(sources, (ctx, id) => id.toFixed());
// @ts-expect-error source arguments also constrain the scope key
live.derived(sources, load, { scopeKey: (ctx, id) => id.toFixed() });
// @ts-expect-error a derived callback keeps the source signature
inferred(ctx, 42);
const legacy = live.validated({ safeParse: (s: string) => ({ success: true, data: s }) }, (ctx, input: string) => input);
live.validated({ '~standard': { validate: (s: string) => ({ value: s }) } }, (ctx, input: string) => input);
// @ts-expect-error a named point still has to be an object
room.react('wave', 'x');
// @ts-expect-error arrays and functions cannot be reaction metadata
room.react('wave', []);
// @ts-expect-error non-data value
room.react('wave', () => true);
// @ts-expect-error a class instance with methods is not a plain metadata object
room.react('wave', new Date());
// @ts-expect-error a map is not JSON metadata
room.react('wave', new Map());
// @ts-expect-error a set is not JSON metadata
room.react('wave', new Set());
// @ts-expect-error the declared loader still takes a string
docs(ctx, 42);
// @ts-expect-error the explicit type must match the loader
live.stream<typeof load>('docs', (ctx, id: number) => [{ id, at: new Date() }], options);
// @ts-expect-error validator input annotations still constrain calls
legacy(ctx, false);
// @ts-expect-error malformed schema cannot select an explicit fallback
live.stream('docs', load, { args: { parse() {} } });
declare const schema: { '~standard': { validate(value: unknown): unknown; types: { input: [string]; output: [number] } } };
// @ts-expect-error the loader must accept the parsed number
live.stream('docs', load, { args: schema });
// @ts-expect-error the assignment target must not select the explicit overload
const wrong: typeof load = live.stream('docs', load, { args: schema });
// @ts-expect-error a contextual return type must not hide a dynamic topic mismatch either
const alsoWrong: Function = live.stream(topic, load, { args: schema });
// @ts-expect-error pipe steps are still checked
pipe<typeof byId>(byId, 42);
`;
	checkConsumer(file, source, {
		module: ts.ModuleKind.NodeNext,
		moduleResolution: ts.ModuleResolutionKind.NodeNext,
		skipLibCheck: false,
		types: ['node']
	});
}, 30000);

it('validates raw RPC arguments and gives the handler the parsed Standard Schema output', () => {
	const file = resolve(import.meta.dirname, 'validated-consumer.mts').replaceAll('\\', '/');
	const source = `
import { live, type LiveContext } from 'svelte-realtime/server';

interface StandardSchemaV1<Input = unknown, Output = Input> {
	readonly '~standard': {
		readonly version: 1;
		readonly vendor: string;
		readonly types?: { readonly input: Input; readonly output: Output } | undefined;
		readonly validate: (value: unknown) => { value: Output } | { issues: readonly unknown[] };
	};
}

type Raw = { text: string; count: string };
type Parsed = { text: string; count: number };
declare const schema: StandardSchemaV1<Raw, Parsed>;
declare const ctx: LiveContext;
const raw = { text: 'send', count: '2' };
const send = live.validated(schema, async (context, input, tag: string, limit = 0, ...flags: boolean[]) => {
	const checked: LiveContext = context;
	const n: number = input.count;
	// @ts-expect-error input.text is a string
	const bad: number = input.text;
	// @ts-expect-error missing property
	input.nope;
	return { n, tag, limit, flags };
});
const result: Promise<{ n: number; tag: string; limit: number; flags: boolean[] }> = send(ctx, raw, 'a');
send(ctx, raw, 'b', 1, true);
// @ts-expect-error RPC takes the schema input before transformation
send(ctx, { text: 'send', count: 2 }, 'a');
// @ts-expect-error invalid input
const wrong: Parameters<typeof send>[1] = 42;
// @ts-expect-error required trailing parameter
send(ctx, raw);
// @ts-expect-error rest parameters retain their element type
send(ctx, raw, 'a', 1, 'bad');
// @ts-expect-error handler cannot require an incompatible output
live.validated(schema, (ctx, input: Raw) => input);
const limited = live.rateLimit({ points: 2, window: 100 }, live.validated(schema, (ctx, input: unknown) => 1));
limited(ctx, raw);
// @ts-expect-error widening the handler must not widen the wire input
limited(ctx, 42);
const annotated = live.validated(schema, (ctx: unknown, input: Parsed) => input.count);
annotated(ctx, raw);
declare const optional: StandardSchemaV1<string | undefined>;
const maybe = live.validated(optional, (ctx, input?: string) => input);
maybe(ctx);
maybe(ctx, 'value');
// @ts-expect-error omission does not allow a wrong input type
maybe(ctx, 42);
const ignored = live.validated(schema, () => true);
ignored(ctx, raw);
// @ts-expect-error validation still runs when the handler ignores its input
ignored(ctx);
declare const generic: StandardSchemaV1;
live.validated(generic, (ctx, input) => {
	// @ts-expect-error a schema explicitly typed with unknown output needs narrowing
	input.text;
});

// Validators without Standard Schema type metadata keep their handler signatures.
const legacy = { safeParse(value: unknown) { return { success: true, data: value }; } };
live.validated(legacy, (ctx, input) => input.anything);
live.validated({ _run() {} }, (ctx, input) => input.anything);
live.validated({ '~standard': { validate(value: unknown) { return { value }; } } }, (ctx, input) => input.anything);
const legacyTyped = live.validated(legacy, (ctx, input: number, tag?: string) => input);
legacyTyped(ctx, 1);
// @ts-expect-error a legacy handler's explicit annotation is still checked
legacyTyped(ctx, 'wrong');
`;
	checkConsumer(file, source, {
		module: ts.ModuleKind.NodeNext,
		moduleResolution: ts.ModuleResolutionKind.NodeNext,
		types: []
	});
}, 30000);

it('accepts wrapped and raw room Redis clients and preserves adapter augmentations', () => {
	const file = resolve(import.meta.dirname, 'room-redis-consumer.mts').replaceAll('\\', '/');
	const imports = `
import type { Platform } from 'svelte-adapter-uws';
import type { LiveContext, RealtimeHooks } from 'svelte-realtime/server';
declare const platform: Platform;
declare const hooks: RealtimeHooks;
declare const ctx: LiveContext;
hooks.init({ platform });
`;
	const options = {
		module: ts.ModuleKind.NodeNext,
		moduleResolution: ts.ModuleResolutionKind.NodeNext
	};
	checkConsumer(file, imports + `
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
const client = createRedisClient({ keyPrefix: 'tb:' });
const init: RealtimeHooks['init'] = ({ platform }) => {
	platform.redis = client;
	platform.redis = client.redis;
	// @ts-expect-error a wrapper needs a key builder
	platform.redis = { redis: client.redis };
};
hooks.init({ platform: { ...platform, redis: client } });
hooks.init({ platform: { ...platform, redis: client.redis } });
const store = ctx.platform.redis;
if (store && 'key' in store) store.redis.hgetall(store.key('rooms'));
`, options);
	checkConsumer(file, imports + uwsRegistration + `
declare module 'svelte-adapter-uws' {
	interface Platform { redis: { appSpecific(): string } }
}
const init: RealtimeHooks['init'] = ({ platform }) => {
	const value: string = platform.redis.appSpecific();
};
const value: string = ctx.platform.redis.appSpecific();
// @ts-expect-error the application's Redis method returns a string
const wrong: number = ctx.platform.redis.appSpecific();
`, options);
}, 30000);

it('accepts test server hook contexts and preserves production platform types', () => {
	const file = resolve(import.meta.dirname, 'hook-consumer.mts').replaceAll('\\', '/');
	const source = `
import { createTestServer } from 'svelte-adapter-uws/testing';
import type { Platform as UwsPlatform, WebSocketHandler } from 'svelte-adapter-uws';
import { _activateDerived, close, live, message, unsubscribe, type RealtimeHooks } from 'svelte-realtime/server';

declare global { namespace App { interface Platform extends UwsPlatform {} } }

await createTestServer({
	authorizeWireSubscribe: 'strict',
	handler: {
		init: ({ platform }) => _activateDerived(platform),
		message: (ws, ctx) => message(ws, ctx),
		close: (ws, ctx) => close(ws, ctx),
		unsubscribe: (ws, topic, ctx) => unsubscribe(ws, topic, ctx)
	}
});
const server = await createTestServer({ handler: { message, close, unsubscribe } });
const production: WebSocketHandler = {
	init: ({ platform }) => _activateDerived(platform),
	message, close, unsubscribe
};
declare const ws: Parameters<typeof message>[0];
declare const connection: Parameters<typeof message>[1];
// @ts-expect-error a worker platform has no connection request ID
message(ws, { data: new ArrayBuffer(0), platform: server.platform });
// @ts-expect-error a message must still provide its payload
message(ws, { platform: connection.platform });
// @ts-expect-error a worker platform still needs its publishing methods
_activateDerived({});
// @ts-expect-error a close hook requires a platform
close(ws, {});
// @ts-expect-error an unsubscribe still requires a platform
unsubscribe(ws, 'posts', { platform: {} });

const platform: UwsPlatform = connection.platform;
connection.platform.forEachSubscriber('posts', socket => {
	const result: number = socket.ping();
	const topics: string[] = socket.getTopics();
	// @ts-expect-error native topics are strings
	const bad: number[] = socket.getTopics();
});
platform.onPressure(() => {});
platform.onPublishRate(() => {});
const onUnsubscribe: RealtimeHooks['unsubscribe'] = (ws, topic, ctx) => {
	ctx.platform.onPressure(() => {});
	unsubscribe(ws, topic, ctx);
};
live.room({
	topic: (_ctx, id: string) => 'auction:' + id,
	topicArgs: 1,
	init: async () => ({ open: true }),
	alarm: {
		onAlarm: async (ctx) => {
			ctx.publish('archived', { at: ctx.alarm?.firedAt ?? 0 });
			// @ts-expect-error alarm onAlarm ctx.publish is bound to the room topic (event, data)
			ctx.publish('auction:1', 'archived', { at: 0 });
		}
	}
});
live.stream('jobs', async () => [], {
	alarm: {
		onAlarm: (ctx) => {
			ctx.publish('expired', { lateMs: ctx.alarm?.lateMs ?? 0 });
		}
	}
});

// Upload wrappers preserve UploadContext, handler signatures, and access predicates
const baseUpload = live.upload(async (ctx, fileName: string, size: number) => {
	for await (const chunk of ctx.stream) void chunk;
	ctx.abortSignal.throwIfAborted();
	return { id: ctx.upload.id, fileName, size };
}, { maxSize: 1024 });
const pubUpload = live.public(baseUpload);
const rlUpload = live.rateLimit({ points: 5, window: 60_000, key: (ctx) => ctx.upload.id }, baseUpload);
const rlUploadLiveKey = live.rateLimit({ points: 5, window: 60_000, key: (ctx: Pick<import('svelte-realtime/server').LiveContext, 'user'>) => String(ctx.user) }, baseUpload);
const scopedUpload = live.scoped((ctx, fileName, size) => !ctx.abortSignal.aborted && fileName.length > 0 && size > 0, baseUpload);
const scopedUploadAccess = live.scoped(live.access.owner(), baseUpload);
const scopedUploadOrg = live.scoped(live.access.org(), baseUpload);
const lockedUpload = live.lock((ctx, fileName) => ctx.upload.id + ':' + fileName, baseUpload);
const lockedUploadCfg = live.lock({ key: (ctx, fileName) => String(ctx.user) + fileName, maxWaitMs: 500 }, baseUpload);
const idemUpload = live.idempotent({ keyFrom: (ctx, fileName) => ctx.upload.id + fileName }, baseUpload);
const nestedUpload = live.public(live.scoped(live.access.owner(), live.rateLimit({ points: 2, window: 10_000 }, live.lock('up', live.idempotent({}, baseUpload)))));
const uploadCheck: Promise<{ id: string; fileName: string; size: number }> = nestedUpload({} as import('svelte-realtime/server').UploadContext, 'a.png', 12);
void pubUpload; void rlUpload; void rlUploadLiveKey; void scopedUpload; void scopedUploadAccess; void scopedUploadOrg; void lockedUpload; void lockedUploadCfg; void idemUpload; void uploadCheck;
// @ts-expect-error live.volatile() does not accept upload handlers
live.volatile(baseUpload);
const noParams = live.upload(async () => 1);
const opaque = live.upload(async (_ctx: unknown, id: string) => id);
live.lock(ctx => ctx.upload.id, noParams);
live.rateLimit({ points: 1, window: 100, key: ctx => ctx.upload.id }, live.public(noParams));
live.idempotent({ keyFrom: ctx => ctx.upload.id }, live.lock('upload', opaque));
live.scoped((ctx, id) => ctx.abortSignal.aborted || id.length > 0, opaque);
const isAdmin = live.access.role({ admin: true });
live.scoped(isAdmin, opaque);
live.access.role({ admin: ctx => { ctx.signal('id', 'event', {}); return true; } });
live.scoped(live.access.role({ admin: (ctx: import('svelte-realtime/server').UploadContext) => !!ctx.upload.id }), opaque);
live.scoped(live.access.org({ from: (_ctx, id) => id }), opaque);
live.scoped(live.access.user({ from: (_ctx, id) => id }), opaque);
// @ts-expect-error an access extractor must return its ID synchronously
live.access.org({ from: async () => 'org' });
// @ts-expect-error an access extractor must return its ID synchronously
live.access.user({ from: async () => 'user' });
// @ts-expect-error a migration must return its row synchronously
live.stream('typed-migration', async () => [], { version: 2, migrate: { 1: async (item) => item } });
live.scoped(live.access.any(live.access.owner(), live.access.team()), opaque);
live.scoped(live.access.all(live.access.owner(), live.access.user()), opaque);
const members = live.access.all(live.access.owner(), live.access.team());
live.scoped(members, opaque);
live.access.any(live.access.owner(), ctx => { ctx.signal('id', 'event', {}); return true; });
live.scoped(live.access.all(live.access.owner(), ctx => !!ctx.upload.id), opaque);
live.upload(live.public(async (ctx: import('svelte-realtime/server').UploadContext, id: string) => ctx.upload.id + id));
const fileOrg = live.access.org<import('svelte-realtime/server').UploadContext>({ from: (_ctx, id) => id });
live.scoped(live.access.all(fileOrg, live.access.any(live.access.owner(), live.access.team())), opaque);
live.lock('rpc', ctx => ctx.signal('id', 'event', {}));
live.scoped(() => true, ctx => ctx.signal('id', 'event', {}));
live.idempotent({}, ctx => ctx.signal('id', 'event', {}));
live.rateLimit({ points: 2, window: 10 }, ctx => ctx.signal('id', 'event', {}));
// @ts-expect-error a regular callback has no upload stream
live.rateLimit({ points: 2, window: 10 }, ctx => ctx.stream);
const read = async (ctx: import('svelte-realtime/server').UploadContext, id: string) => ctx.upload.id + id;
live.upload(live.lock('files', read));
live.upload(live.idempotent({ keyFrom: ctx => ctx.upload.id }, read));
live.upload(live.scoped(ctx => !!ctx.upload.id, read));
live.upload(live.rateLimit({ points: 2, window: 10 }, read));
live.upload(live.volatile(async () => 1));
declare const named: { '~standard': { validate(value: unknown): unknown; types?: { input: string; output: string } } };
const checked = live.validated(named, noParams);
live.lock(ctx => ctx.upload.id, checked);
// @ts-expect-error validation keeps the upload an upload
live.volatile(checked);
// @ts-expect-error a parameterless upload still requires a reply
live.volatile(live.public(noParams));
// @ts-expect-error upload predicates receive an AbortSignal in place of the RPC signal method
live.scoped(ctx => { ctx.signal('id', 'event', {}); return true; }, noParams);
// @ts-expect-error a predicate that needs a full RPC context cannot run on an upload
live.scoped((ctx: import('svelte-realtime/server').LiveContext) => !!ctx.signal, baseUpload);
// @ts-expect-error a key that needs a full RPC context cannot run on an upload
live.rateLimit({ points: 1, window: 100, key: (ctx: import('svelte-realtime/server').LiveContext) => String(ctx.user) }, baseUpload);
// @ts-expect-error a regular handler cannot rely on upload fields
live.lock(ctx => ctx.upload.id, async () => 1);

// Dynamic live.derived() contextually types ctx and source arguments without implicit any
const dynamicDerived = live.derived(
	(orgId: string, page: number) => ['orders:' + orgId + ':' + page],
	async (ctx, orgId, page) => {
		const uid: unknown = ctx.user;
		return { orgId, page, ok: uid !== undefined };
	},
	{
		scopeKey: (ctx, orgId, page) => String(ctx.user) + ':' + orgId + ':' + page
	}
);
const derivedRes: Promise<{ orgId: string; page: number; ok: boolean }> = dynamicDerived({} as import('svelte-realtime/server').LiveContext, 'acme', 2);
void derivedRes;
live.derived(
	(orgId: string) => ['orders:' + orgId],
	// @ts-expect-error source argument type flows into the dynamic derived callback
	async (_ctx, orgId) => orgId.toFixed()
);
live.derived(
	(orgId: string) => ['orders:' + orgId],
	async (_ctx, orgId) => orgId,
	// @ts-expect-error source argument type flows into scopeKey
	{ scopeKey: (_ctx, orgId) => orgId.toFixed() }
);

// RoomConfig.init and MultiplayerConfig.init accept synchronous return values
live.room({
	topic: (_ctx, id: string) => 'sync-room:' + id,
	init: (_ctx, id: string) => ({ id, items: [] as string[] })
});
live.multiplayer({
	topic: (_ctx, id: string) => 'sync-mp:' + id,
	init: (_ctx, id: string) => [id]
});
void production; void onUnsubscribe;
`;
	checkConsumer(file, source, {
		module: ts.ModuleKind.NodeNext,
		moduleResolution: ts.ModuleResolutionKind.NodeNext
	});
}, 30000);

function checkConsumer(file, source, resolution) {
	const options = {
		noEmit: true, strict: true, skipLibCheck: true,
		target: ts.ScriptTarget.ES2022,
		...resolution
	};
	const host = ts.createCompilerHost(options);
	const getSourceFile = host.getSourceFile.bind(host);
	host.getSourceFile = (name, ...args) => name === file
		? ts.createSourceFile(name, source, options.target, true)
		: getSourceFile(name, ...args);
	const program = ts.createProgram([file], options, host);
	const diagnostics = ts.getPreEmitDiagnostics(program)
		.map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '));
	expect(diagnostics).toEqual([]);
}
