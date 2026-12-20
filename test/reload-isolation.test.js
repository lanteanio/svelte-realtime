import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { live, pipe, LiveError, getIdentityKey, _resetInvalidationWatch, _resetStaleWatch } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';

const loadNative = createRequire(import.meta.url)('./helpers/native-import.cjs');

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

	it.each([
		[{ merge: 'latest', max: 2 }, [4, 5]],
		[{ merge: 'crud', max: 2, prepend: true }, [3, 4]],
		[{ merge: 'crud', rowVersion: 'v' }, [3, 4, 5]]
	])('normalizes the rows of a refreshed page with %j', async (options, expected) => {
		env.register('feed', {
			list: live.stream('feed', ctx => ({
				data: ctx.rerun ? [{ id: 3, v: 2 }, { id: 3, v: 1 }, { id: 4 }, { id: 5 }] : [{ id: 1 }],
				hasMore: true, cursor: 5
			}), { ...options, invalidateOn: 'source' }),
			bump: live(ctx => ctx.publish('source', 'changed', {}))
		});
		const client = env.connect({ id: 'alice' });
		const feed = client.subscribe('feed/list');
		await feed.waitFor(value => value?.[0]?.id === 1);
		await client.call('feed/bump');
		await expect.poll(() => feed.events.length).toBe(1);
		expect(feed.value.map(row => row.id)).toEqual(expected);
		if (options.rowVersion) expect(feed.value[0].v).toBe(2);
		expect(feed.hasMore).toBe(true);
	});

	it.each(['crud', 'set'])('replaces a paginated %s value and its position together', async merge => {
		env.register('feed', {
			list: live.stream('feed', ctx => ctx.rerun
				? { data: [{ id: 2 }], hasMore: false }
				: { data: [{ id: 1 }], hasMore: true, cursor: 1 }, { merge, invalidateOn: 'source' }),
			bump: live(ctx => ctx.publish('source', 'changed', {}))
		});
		const client = env.connect({ id: 'alice' });
		const feed = client.subscribe('feed/list');
		await feed.waitFor(value => value?.[0]?.id === 1);
		expect(feed.hasMore).toBe(true);
		await client.call('feed/bump');
		await expect.poll(() => feed.events.length).toBe(1);
		expect(feed.events[0].data).toEqual({ data: [{ id: 2 }], hasMore: false });
		expect(feed.value).toEqual([{ id: 2 }]);
		expect(feed.hasMore).toBe(false);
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

		it('refuses a custom ctx-taking transformInit on staleAfterMs and invalidateOn streams, including defaulted, rest, and arguments forms', () => {
			const variants = [
				{ transformInit: (data, ctx) => data.filter(row => row.owner === ctx.user?.id) },
				{ transformInit(data, ctx = {}) { return data.filter(row => row.owner === ctx.user?.id); } },
				{ transformInit(data, { user } = {}) { return data.filter(row => row.owner === user?.id); } },
				{ transformInit(data = [], ctx) { return data.filter(row => row.owner === ctx.user?.id); } },
				{ transformInit(data, ...rest) { return data.filter(row => row.owner === rest[0]?.user?.id); } },
				{ transformInit(...args) { return args[0]; } },
				{ transformInit(data) { const c = arguments[1]; return c ? data : []; } },
				{ transformInit(data) { return `${arguments[1]?.user?.id}` ? data : []; } },
				{ 'transformInit'(data, ctx = {}) { return data.filter(row => row.owner === ctx.user?.id); } },
				{ ['transformInit'](data, ctx = {}) { return data.filter(row => row.owner === ctx.user?.id); } }
			];
			for (const custom of variants) {
				expect(() => pipe(
					live.stream('items', async () => [], { staleAfterMs: 1000 }),
					custom
				)).toThrow(LiveError);
				expect(() => pipe(
					live.stream('items', async () => [], { invalidateOn: 'items:*' }),
					custom
				)).toThrow(LiveError);
				expect(() => live.stream('items-inner', pipe(async () => [], custom), { staleAfterMs: 1000 })).toThrow(LiveError);
			}
			// A 1-arg transformInit with a default value does not accept ctx and stays allowed.
			expect(() => pipe(
				live.stream('items-ok', async () => [], { staleAfterMs: 1000 }),
				{ transformInit(data = []) { return data; } }
			)).not.toThrow();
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

			live.stream('shared-nested-body', async (ctx) => { const { user: { id } } = ctx; return id; }, { staleAfterMs: 1000 });
			expect(warn).toHaveBeenCalledTimes(6);

			live.stream('shared-default-body', async (ctx) => { const { user = {} } = ctx; return user.id; }, { staleAfterMs: 1000 });
			expect(warn).toHaveBeenCalledTimes(7);

			live.stream('shared-nested-param', async ({ meta: { a }, user }) => ({ a, id: user.id }), { staleAfterMs: 1000 });
			expect(warn).toHaveBeenCalledTimes(8);

			live.stream('shared-multiline-member', async (ctx) => ctx
				.user.id, { staleAfterMs: 1000 });
			expect(warn).toHaveBeenCalledTimes(9);

			live.stream('shared-template-key', async (ctx) => ctx[`user`].id, { staleAfterMs: 1000 });
			expect(warn).toHaveBeenCalledTimes(10);

			live.stream('shared-paren-default', async (ctx, x = '(') => ({ x, id: ctx.user.id }), { staleAfterMs: 1000 });
			expect(warn).toHaveBeenCalledTimes(11);

			live.stream('shared-template-expr', async (ctx) => `hi ${ctx.user.id}`, { staleAfterMs: 1000 });
			expect(warn).toHaveBeenCalledTimes(12);

			live.stream('shared-id-key', async (ctx) => getIdentityKey(ctx), { staleAfterMs: 1000 });
			expect(warn).toHaveBeenCalledTimes(13);

			live.stream('shared-alias', async (ctx) => { const c = ctx; return c.user.id; }, { staleAfterMs: 1000 });
			expect(warn).toHaveBeenCalledTimes(14);

			live.stream('shared-rest', async (...args) => args[0].user.id, { staleAfterMs: 1000 });
			expect(warn).toHaveBeenCalledTimes(15);

			live.stream('shared-arguments', async function () { return arguments[0].ws; }, { staleAfterMs: 1000 });
			expect(warn).toHaveBeenCalledTimes(16);
		});

		it('stays quiet for per-viewer dynamic topics, tenant-only loaders, leading live.scoped predicates, and non-ctx accesses', () => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			const foo = { ctx: { user: { id: 'x' } } };
			live.stream((ctx) => 'inbox:' + ctx.user.id, async (ctx) => ctx.user.id, { staleAfterMs: 1000 });
			live.stream((ctx) => `inbox:${ctx.user.id}`, async (ctx) => ctx.user.id, { staleAfterMs: 1000 });
			live.stream((ctx) => `a:${`${ctx.user.id}`}`, async (ctx) => ctx.user.id, { staleAfterMs: 1000 });
			live.stream(({ user }) => 'inbox:' + user.id, async ({ user }) => user.id, { invalidateOn: 'inbox:*' });
			live.stream(({ meta: { a }, user }) => 'inbox:' + a + ':' + user.id, async ({ user }) => user.id, { staleAfterMs: 1000 });
			live.stream('orders', async (ctx) => ctx.tenantId, { staleAfterMs: 1000 });
			live.stream('audit', async (ctx) => ({ rerun: ctx.rerun }), { invalidateOn: 'audit:*' });
			live.stream((ctx, orgId) => 'audit:' + orgId, async (ctx, orgId) => orgId, { staleAfterMs: 1000 });
			live.stream('scoped-shared', live.scoped((ctx) => ctx.user?.role === 'admin', async () => []), { staleAfterMs: 1000 });
			live.stream('other-obj', async (ctx) => ({ r: ctx.rerun, u: foo.ctx.user.id }), { staleAfterMs: 1000 });
			live.stream('sub-prop', async (ctx) => { const { user } = ctx.meta || {}; return user; }, { staleAfterMs: 1000 });
			live.stream('nested-key-only', async ({ meta: { user } = {} }) => user, { staleAfterMs: 1000 });
			live.stream('comment-and-string', async (ctx) => { /* ctx.user */ return 'ctx.user:' + ctx.rerun; }, { staleAfterMs: 1000 });
			live.stream('tpl-static', async (ctx) => `ctx.user: ${ctx.rerun}`, { staleAfterMs: 1000 });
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

			// Demoted binding: on a subsequent reload, Bob runs first without re-invoking Alice's refused predicate.
			const predCounts = { alice: 0, bob: 0 };
			const allowed2 = new Set(['alice', 'bob']);
			env.register('scoped2', {
				feed: live.scoped(
					(ctx) => { predCounts[ctx.user?.id] = (predCounts[ctx.user?.id] || 0) + 1; return allowed2.has(ctx.user?.id); },
					live.stream('scoped2:inv', async () => ({ ok: Date.now() }), { merge: 'set', invalidateOn: 'scoped2:bump' })
				),
				bump: live(ctx => ctx.publish('scoped2:bump', 'changed', {}))
			});
			await env.connect({ id: 'alice' }).subscribe('scoped2/feed').waitFor(v => v !== undefined);
			await env.connect({ id: 'bob' }).subscribe('scoped2/feed').waitFor(v => v !== undefined);
			allowed2.delete('alice');
			predCounts.alice = 0; predCounts.bob = 0;
			await env.connect({ id: 'carol' }).call('scoped2/bump');
			await vi.waitFor(() => expect(predCounts.bob).toBe(1));
			expect(predCounts.alice).toBe(1);
			// Second bump hits Bob directly (Alice stays demoted at the back of bindings).
			await env.connect({ id: 'carol' }).call('scoped2/bump');
			await vi.waitFor(() => expect(predCounts.bob).toBe(2));
			expect(predCounts.alice).toBe(1);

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

		it('skips UNAUTHENTICATED and cross-realm LIVE_ERROR_BRAND refusals, but stops when a scoped predicate throws a non-LiveError', async () => {
			const { LiveError: OtherLiveError } = await loadNative(new URL('../src/server/live-error.js', import.meta.url).href);
			expect(OtherLiveError).not.toBe(LiveError);
			let mode = 'allow';
			const errors = [];
			const loads = [];
			env.register('brand', {
				feed: live.stream('brand:inv', async (ctx) => {
					loads.push(ctx.user?.id ?? 'anon');
					if (ctx.rerun && !ctx.user?.id && mode === 'unauth') {
						throw new LiveError('UNAUTHENTICATED', 'Authentication required');
					}
					if (ctx.rerun && !ctx.user?.id && mode === 'branded') {
						throw new OtherLiveError('FORBIDDEN', 'denied');
					}
					return { n: loads.length };
				}, { merge: 'set', invalidateOn: 'brand:bump', onError: (err) => { errors.push(err.message); } }),
				scopedErr: live.scoped(
					(ctx) => {
						if (ctx.rerun && ctx.user?.id === 'alice') throw new Error('auth backend down');
						return true;
					},
					live.stream('brand:scoped-err', async (ctx) => ({ by: ctx.user?.id }), {
						merge: 'set',
						invalidateOn: 'brand:scoped-bump',
						onError: (err) => { errors.push(err.message); }
					})
				),
				bump: live((ctx, t) => ctx.publish(t, 'changed', {}))
			});

			const anon = env.connect({});
			const bob = env.connect({ id: 'bob' });
			await anon.subscribe('brand/feed').waitFor(v => v?.n === 1);
			const sb = bob.subscribe('brand/feed');
			await sb.waitFor(v => v?.n === 2);

			mode = 'unauth';
			await bob.call('brand/bump', 'brand:bump');
			await sb.waitFor(v => v?.n === 4);
			expect(loads.at(-1)).toBe('bob');

			// Subscribe a fresh topic where the cross-realm branded refusal sits first.
			const brandLoads = [];
			env.register('brand2', {
				feed: live.stream('brand2:inv', async (ctx) => {
					brandLoads.push(ctx.user?.id ?? 'anon');
					if (ctx.rerun && !ctx.user?.id) throw new OtherLiveError('FORBIDDEN', 'denied');
					return { n: brandLoads.length };
				}, { merge: 'set', invalidateOn: 'brand2:bump', onError: (err) => { errors.push(err.message); } })
			});
			await anon.subscribe('brand2/feed').waitFor(v => v?.n === 1);
			const sb2 = bob.subscribe('brand2/feed');
			await sb2.waitFor(v => v?.n === 2);
			await bob.call('brand/bump', 'brand2:bump');
			await sb2.waitFor(v => v?.n === 4);
			expect(brandLoads).toEqual(['anon', 'bob', 'anon', 'bob']);
			expect(errors).toEqual([]);

			// A non-LiveError thrown by a live.scoped predicate aborts the reload immediately.
			const alice = env.connect({ id: 'alice' });
			await alice.subscribe('brand/scopedErr').waitFor(v => v?.by === 'alice');
			const bobScoped = bob.subscribe('brand/scopedErr');
			await bobScoped.waitFor(v => v?.by === 'bob');
			await bob.call('brand/bump', 'brand:scoped-bump');
			await vi.waitFor(() => expect(errors).toEqual(['auth backend down']));
		});
	});
});
