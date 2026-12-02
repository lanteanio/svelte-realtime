import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { live, pipe, LiveError, _resetInvalidationWatch, _resetStaleWatch } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';

describe('background reload isolation and refusal fallback', () => {
	let env;

	beforeEach(() => {
		_resetInvalidationWatch();
		_resetStaleWatch();
		env = createTestEnv();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		env?.cleanup();
		_resetInvalidationWatch();
		_resetStaleWatch();
	});

	describe('pipe() per-subscriber transform refusal on reloadable streams', () => {
		it('refuses pipe.filter around a staleAfterMs or invalidateOn stream', () => {
			expect(() => pipe(
				live.stream('tasks', async () => [], { merge: 'crud', key: 'id', staleAfterMs: 5000 }),
				pipe.filter((ctx, t) => t.assignee === ctx.user?.id)
			)).toThrow(LiveError);

			try {
				pipe(
					live.stream('tasks', async () => [], { merge: 'crud', key: 'id', invalidateOn: 'tasks:*' }),
					pipe.filter((ctx, t) => t.assignee === ctx.user?.id)
				);
				expect.unreachable('should have thrown');
			} catch (err) {
				expect(err).toBeInstanceOf(LiveError);
				expect(err.code).toBe('VALIDATION');
			}
		});

		it('refuses a custom ctx-taking transformInit on staleAfterMs and invalidateOn streams', () => {
			const custom = { transformInit: (data, ctx) => data.filter(row => row.owner === ctx.user?.id) };
			expect(() => pipe(
				live.stream('items', async () => [], { staleAfterMs: 1000 }),
				custom
			)).toThrow(LiveError);
			expect(() => pipe(
				live.stream('items', async () => [], { invalidateOn: 'items:*' }),
				custom
			)).toThrow(LiveError);
		});

		it('refuses nested pipe(pipe(...)) and wrapped live.scoped(...) combinations with pipe.filter', () => {
			const baseStale = live.stream('nested-stale', async () => [], { staleAfterMs: 2000 });
			const baseInv = live.stream('nested-inv', async () => [], { invalidateOn: 'nested:*' });
			expect(() => pipe(pipe(baseStale, pipe.sort('id')), pipe.filter((ctx, x) => x.id === ctx.user?.id))).toThrow(LiveError);
			expect(() => pipe(live.scoped(() => true, baseInv), pipe.filter((ctx, x) => x.id === ctx.user?.id))).toThrow(LiveError);
		});

		it('refuses pipe(plainLoader, pipe.filter(...)) passed into live.stream with staleAfterMs or invalidateOn', () => {
			const pipedLoader = pipe(async () => [], pipe.filter((ctx, x) => x.owner === ctx.user?.id));
			expect(() => live.stream('t1', pipedLoader, { staleAfterMs: 1000 })).toThrow(LiveError);
			expect(() => live.stream('t2', live.scoped(() => true, pipedLoader), { invalidateOn: 't2:*' })).toThrow(LiveError);
		});

		it('allows pipe.filter on non-reloadable streams and non-ctx pipe transforms on reloadable streams', async () => {
			let step = 0;
			const filtered = pipe(
				live.stream('non-reload', async () => [{ id: 1, owner: 'alice' }, { id: 2, owner: 'bob' }]),
				pipe.filter((ctx, row) => row.owner === ctx.user.id)
			);
			const sortedReload = pipe(
				live.stream('sorted-inv', async () => {
					step++;
					return step === 1 ? [{ id: 2 }, { id: 1 }] : [{ id: 3 }, { id: 1 }, { id: 2 }];
				}, { merge: 'crud', key: 'id', invalidateOn: 'sorted:*' }),
				pipe.sort('id', 'asc'),
				pipe.limit(2)
			);
			env.register('p', {
				filtered,
				sortedReload,
				bump: live(ctx => ctx.publish('sorted:change', 'changed', {}))
			});

			const alice = env.connect({ id: 'alice' });
			const bob = env.connect({ id: 'bob' });
			const fa = alice.subscribe('p/filtered');
			const fb = bob.subscribe('p/filtered');
			await fa.waitFor(v => Array.isArray(v) && v.length === 1);
			await fb.waitFor(v => Array.isArray(v) && v.length === 1);
			expect(fa.value).toEqual([{ id: 1, owner: 'alice' }]);
			expect(fb.value).toEqual([{ id: 2, owner: 'bob' }]);

			const sa = alice.subscribe('p/sortedReload');
			await sa.waitFor(v => Array.isArray(v) && v.length === 2);
			expect(sa.value).toEqual([{ id: 1 }, { id: 2 }]);
			await alice.call('p/bump');
			await vi.waitFor(() => expect(step).toBe(2));
			expect(sa.value).toEqual([{ id: 1 }, { id: 2 }]);
		});
	});

	describe('dev warning for viewer-dependent loader on shared reloadable topic', () => {
		it('warns when a static or non-viewer dynamic reloadable stream reads ctx.user or ctx.ws', () => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			live.stream('shared-u', async (ctx) => ctx.user.id, { staleAfterMs: 1000 });
			expect(warn).toHaveBeenCalledTimes(1);

			live.stream('shared-ws', async (ctx) => ctx.ws.getUserData(), { invalidateOn: 'x:*' });
			expect(warn).toHaveBeenCalledTimes(2);

			live.stream('shared-destruct', async ({ user }) => user.id, { staleAfterMs: 1000 });
			expect(warn).toHaveBeenCalledTimes(3);

			live.stream('shared-body-destruct', async (ctx) => { const { user } = ctx; return user.id; }, { invalidateOn: 'y:*' });
			expect(warn).toHaveBeenCalledTimes(4);

			live.stream((ctx, orgId) => 'org:' + orgId, async (ctx, orgId) => ({ orgId, u: ctx.user.id }), { staleAfterMs: 1000 });
			expect(warn).toHaveBeenCalledTimes(5);
		});

		it('stays quiet for per-viewer dynamic topics, tenant-only loaders, and leading live.scoped predicates', () => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			live.stream((ctx) => 'inbox:' + ctx.user.id, async (ctx) => ctx.user.id, { staleAfterMs: 1000 });
			live.stream(({ user }) => 'inbox:' + user.id, async ({ user }) => user.id, { invalidateOn: 'inbox:*' });
			live.stream('orders', async (ctx) => ctx.tenantId, { staleAfterMs: 1000 });
			live.stream('audit', async (ctx) => ({ rerun: ctx.rerun }), { invalidateOn: 'audit:*' });
			live.stream((ctx, orgId) => 'audit:' + orgId, async (ctx, orgId) => orgId, { staleAfterMs: 1000 });
			live.stream('scoped-shared', live.scoped((ctx) => ctx.user?.role === 'admin', async () => []), { staleAfterMs: 1000 });
			expect(warn).not.toHaveBeenCalled();
		});
	});

	describe('reload fallback when a bound subscriber loses access', () => {
		it('tries the next bound subscriber on invalidateOn when live.scoped refuses the first', async () => {
			const allowed = new Set(['alice', 'bob']);
			const errors = [];
			const loads = [];
			env.register('scoped', {
				feed: live.scoped(
					(ctx) => allowed.has(ctx.user?.id),
					live.stream('scoped:inv', async (ctx) => {
						loads.push(ctx.user?.id);
						return { n: loads.length };
					}, {
						merge: 'set',
						invalidateOn: 'scoped:bump',
						onError: (err) => { errors.push(err); }
					})
				),
				bump: live(ctx => ctx.publish('scoped:bump', 'changed', {}))
			});

			const alice = env.connect({ id: 'alice' });
			const bob = env.connect({ id: 'bob' });
			const sa = alice.subscribe('scoped/feed');
			await sa.waitFor(v => v?.n === 1);
			const sb = bob.subscribe('scoped/feed');
			await sb.waitFor(v => v?.n === 2);

			// Revoke Alice's access; Bob is still authorized so reload succeeds under Bob.
			allowed.delete('alice');
			await env.connect({ id: 'carol' }).call('scoped/bump');
			await sb.waitFor(v => v?.n === 3);
			expect(loads).toEqual(['alice', 'bob', 'bob']);
			expect(errors).toEqual([]);

			// Revoke Bob too; all bindings refused -> onError receives FORBIDDEN and nothing publishes.
			allowed.delete('bob');
			await env.connect({ id: 'carol' }).call('scoped/bump');
			await vi.waitFor(() => expect(errors).toHaveLength(1));
			expect(errors[0]).toBeInstanceOf(LiveError);
			expect(errors[0].code).toBe('FORBIDDEN');
			expect(loads).toEqual(['alice', 'bob', 'bob']);
		});

		it('tries the next bound subscriber on staleAfterMs when a scoped loader throws UNAUTHENTICATED or FORBIDDEN', async () => {
			vi.useFakeTimers();
			const allowed = new Set(['alice', 'bob']);
			const errors = [];
			const loads = [];
			env.register('stale', {
				feed: live.stream(
					'scoped:stale',
					live.scoped(
						(ctx) => allowed.has(ctx.user?.id),
						async (ctx) => {
							loads.push(ctx.user?.id);
							return { n: loads.length };
						}
					),
					{
						merge: 'set',
						staleAfterMs: 1000,
						onError: (err) => { errors.push(err); }
					}
				)
			});

			const alice = env.connect({ id: 'alice' });
			const bob = env.connect({ id: 'bob' });
			alice.subscribe('stale/feed');
			await vi.advanceTimersByTimeAsync(0);
			const sb = bob.subscribe('stale/feed');
			await vi.advanceTimersByTimeAsync(0);

			allowed.delete('alice');
			await vi.advanceTimersByTimeAsync(1000);
			expect(loads).toEqual(['alice', 'bob', 'bob']);
			expect(sb.value).toEqual({ n: 3 });
			expect(errors).toEqual([]);
		});

		it('stops on a non-auth loader failure without retrying every subscriber', async () => {
			const errors = [];
			const loads = [];
			let fail = false;
			env.register('err', {
				feed: live.stream('err:inv', async (ctx) => {
					loads.push(ctx.user?.id);
					if (fail) throw new Error('db unavailable');
					return { n: loads.length };
				}, {
					merge: 'set',
					invalidateOn: 'err:bump',
					onError: (err) => { errors.push(err.message); }
				}),
				bump: live(ctx => ctx.publish('err:bump', 'changed', {}))
			});

			const alice = env.connect({ id: 'alice' });
			const bob = env.connect({ id: 'bob' });
			await alice.subscribe('err/feed').waitFor(v => v?.n === 1);
			await bob.subscribe('err/feed').waitFor(v => v?.n === 2);

			fail = true;
			await env.connect({ id: 'carol' }).call('err/bump');
			await vi.waitFor(() => expect(errors).toEqual(['db unavailable']));
			expect(loads).toEqual(['alice', 'bob', 'alice']);
		});
	});
});
