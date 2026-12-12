import { realtime, onShutdown } from 'svelte-realtime/server';

// Optional Redis pubsub bus. When REDIS_URL is set (the chaos harness
// passes this via env), `realtime({ bus })` wires the process-wide cluster
// bus and every framework publish surface (RPC `ctx.publish`, cron
// tick, reactive watchers' publish wrap, `live.webhook`, the top-
// level `publish()` helper) relays through it automatically - no
// per-publish wiring. The init hook activates its inbound receiver once.
// When REDIS_URL is unset, no bus is wired and
// publishes stay local (single-replica behaviour, identical to the
// pre-bus fixture).
//
// Top-level await keeps the lazy-import conditional: production
// fixtures that never set REDIS_URL never load `ioredis` or the
// extensions package.
let _bus = null;
let _redisRaw = null;
if (process.env.REDIS_URL) {
	const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
	const { createPubSubBus } = await import('svelte-adapter-uws-extensions/redis/pubsub');
	const _redis = createRedisClient({ url: process.env.REDIS_URL });
	_bus = createPubSubBus(_redis);
	// The raw ioredis client backs the cluster-shared stores of live.room:
	// the enumeration registry (`__live-rooms:*`), the presence roster
	// (`__live-presence:*`), and the owner store (`__live-room-owner:*`).
	_redisRaw = _redis.redis;
}

const hooks = realtime({ bus: _bus });
export const { message, close, unsubscribe, shutdown } = hooks;

export async function init(ctx) {
	if (_redisRaw && !ctx.platform.redis) ctx.platform.redis = _redisRaw;
	await hooks.init(ctx);
	if (process.env.REALTIME_LIFECYCLE_TEST === '1') console.log('lifecycle:init');
}

export function open(ws, ctx) {
	hooks.open(ws, ctx);
	// Apps can still opt into the bus's health channel in open. That
	// extension hook calls activate again on the same platform.
	if (_bus && ws.getUserData().role === 'bus-open') {
		return _bus.hooks.open(ws, ctx).then(() => _redisRaw.sadd('chaos:bus-open', process.env.CHAOS_INSTANCE_ID));
	}
}

if (process.env.REALTIME_LIFECYCLE_TEST === '1') {
	onShutdown(() => console.log('lifecycle:teardown'), {
		drainMs: Number(process.env.REALTIME_LIFECYCLE_DRAIN_MS)
	});
}

// Read user identity from cookies. Multi-page-auth e2e tests set
// `user` and `role` cookies via `context.addCookies(...)` BEFORE
// page.goto, so the WS upgrade includes them. Defaults keep the
// queue-replay / lock / smoke / reconnect / multi-page tests working
// unchanged (they don't set cookies).
export function upgrade({ cookies }) {
	const id = (cookies && cookies.user) || 'e2e-user';
	const role = (cookies && cookies.role) || 'user';
	return { id, role };
}
