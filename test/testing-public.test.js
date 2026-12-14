import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { live, guard, LiveError, _prepareHmr } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';

describe('createTestEnv registers the exports the built app serves', () => {
	let env, client;
	beforeEach(() => {
		env = createTestEnv();
		client = env.connect({ id: 'ada' });
	});
	afterEach(() => {
		client.disconnect();
		env.cleanup();
		_prepareHmr();
	});

	it.each([
		['live.public', () => live.public(async (ctx, name) => 'hi ' + name)],
		['live.public around live', () => live.public(live(async (ctx, name) => 'hi ' + name))],
		['live.deprecate around live.public', () => live.deprecate(live.public(async (ctx, name) => 'hi ' + name))],
		['live.public around live.rateLimit', () => live.public(live.rateLimit({ points: 5, window: 1000 }, async (ctx, name) => 'hi ' + name))]
	])('%s answers a call', async (_name, make) => {
		env.register('health', { ping: make() });
		expect(await client.call('health/ping', 'Ada')).toBe('hi Ada');
	});

	it('live.public keeps a stream a stream and preserves its identity', async () => {
		const streamDef = live.stream('feed', async () => [{ id: 1 }]);
		const wrapped = live.public(streamDef);
		expect(wrapped).toBe(streamDef);
		env.register('health', { feed: wrapped });
		const stream = client.subscribe('health/feed');
		await vi.waitFor(() => expect(stream.value).toEqual([{ id: 1 }]));
	});

	it('still runs the module guard before a public handler', async () => {
		let allow = false;
		const handler = vi.fn(async () => 'open');
		env.register('health-guarded', {
			_guard: guard(() => { if (!allow) throw new LiveError('FORBIDDEN', 'No'); }),
			ping: live.public(handler)
		});
		await expect(client.call('health-guarded/ping')).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'No' });
		expect(handler).not.toHaveBeenCalled();

		allow = true;
		expect(await client.call('health-guarded/ping')).toBe('open');
		expect(handler).toHaveBeenCalledTimes(1);
	});

	it('does not register a plain function export even when shared with live.public', async () => {
		const shared = async () => 'internal';
		env.register('health-shared', { helper: shared, ping: live.public(shared) });
		expect(await client.call('health-shared/ping')).toBe('internal');
		await expect(client.call('health-shared/helper')).rejects.toMatchObject({ code: 'FORBIDDEN' });
	});

	it('registers a cron wrapped in live.deprecate as a cron rather than an RPC', async () => {
		const job = live.deprecate(live.cron('* * * * *', 'health:tick', () => ({ ok: true })));
		env.register('health-cron', { tick: job });
		await expect(client.call('health-cron/tick')).rejects.toMatchObject({ code: 'FORBIDDEN' });
	});
});
