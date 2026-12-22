import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { live, pipe } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';
import { startChildServer } from './helpers/child-server.js';

const rows = [
	{ id: 1, ownerId: 'a' }, { id: 2, ownerId: 'b' }, { id: 3, ownerId: 'a' }, { id: 4, ownerId: 'c' }, { id: 5, ownerId: 'a' }
];
const own = (ctx, item) => item.ownerId === ctx.user.id;
const later = (value) => new Promise(resolve => setTimeout(resolve, Math.random() * 10, value));

describe('pipe.filter with an async predicate', () => {
	let env;
	beforeEach(() => { env = createTestEnv(); });
	afterEach(() => env.cleanup());

	async function firstLoad(user, predicate, data = rows, ...steps) {
		env.register('tasks', { feed: pipe(live.stream('tasks', () => data, { key: 'id' }), pipe.filter(predicate), ...steps) });
		const stream = env.connect(user).subscribe('tasks/feed');
		await vi.waitFor(() => expect(stream.value !== undefined || stream.error).toBeTruthy());
		if (stream.error) throw stream.error;
		return stream.value;
	}
	const ids = (list) => list.map(row => row.id);

	it.each([
		['a plain predicate', own],
		['an async function', async (ctx, item) => own(ctx, item)],
		['answers out of order', (ctx, item) => later(own(ctx, item))],
		['plain and async answers mixed', (ctx, item) => item.id % 2 ? later(own(ctx, item)) : own(ctx, item)],
		['a last answer that is plain', (ctx, item) => item.id === 1 ? later(own(ctx, item)) : own(ctx, item)],
		['a first answer that is plain', (ctx, item) => item.id < 3 ? own(ctx, item) : later(own(ctx, item))],
		['any()', live.access.any(() => false, live.access.user({ userField: 'id', from: (_ctx, item) => item.ownerId }))],
		['all()', live.access.all(() => true, live.access.user({ userField: 'id', from: (_ctx, item) => item.ownerId }))]
	])('%s keeps the own rows in the order of the loader', async (_, predicate) => {
		expect(ids(await firstLoad({ id: 'a' }, predicate))).toEqual([1, 3, 5]);
		expect(ids(await firstLoad({ id: 'b' }, predicate))).toEqual([2]);
		expect(await firstLoad({ id: 'x' }, predicate)).toEqual([]);
	});

	it('hands the kept rows of a page to the next step', async () => {
		const page = { data: rows, hasMore: true, cursor: 5 };
		expect(await firstLoad({ id: 'a' }, async (ctx, item) => own(ctx, item), page, pipe.limit(2))).toEqual([rows[0], rows[2]]);
	});

	it('keeps the plain path free of promises', () => {
		const step = pipe.filter(own);
		expect(step.transformInit(rows, { user: { id: 'a' } })).toEqual([rows[0], rows[2], rows[4]]);
	});

	it('fails the load when the predicate rejects', async () => {
		await expect(firstLoad({ id: 'a' }, async (_ctx, item) => { throw new Error('row ' + item.id); })).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
	});
});

it('sends each subscriber of a real server the own rows', async () => {
	const server = await startChildServer(`
		const { live, pipe, __register } = rt;
		let connections = 0;
		handler.upgrade = () => ({ id: connections++ ? 'b' : 'a' });
		const rows = [1, 2, 3, 4].map(id => ({ id, ownerId: id % 2 ? 'a' : 'b' }));
		__register('tasks/feed', pipe(live.stream('tasks', () => rows), pipe.filter(async (ctx, item) => item.ownerId === ctx.user.id)));
	`);
	try {
		const [a, b] = [await server.connect(), await server.connect()];
		const load = async (connection, id) => (await connection({ rpc: 'tasks/feed', id, stream: true })).data.map(row => row.id);
		expect(await load(a, 's1')).toEqual([1, 3]);
		expect(await load(b, 's2')).toEqual([2, 4]);
	} finally {
		await server.stop();
	}
}, 40_000);

it.each([
	['rejects', `async (ctx, item) => item.ownerId === ctx.user.profile.id`],
	['rejects for one row and throws for another', `(ctx, item) => { if (item.id > 1) throw new Error('plain'); return Promise.reject(new Error('late')); }`]
])('a predicate that %s answers its subscriber and leaves the server running', async (_, predicate) => {
	const server = await startChildServer(`
		const { live, pipe, __register } = rt;
		__register('tasks/feed', pipe(live.stream('tasks', () => [{ id: 1, ownerId: 'a' }, { id: 2, ownerId: 'b' }]), pipe.filter(${predicate})));
		__register('tasks/ping', live(() => 'pong'));
	`);
	try {
		const [first, second] = [await server.connect(), await server.connect()];
		expect(await first({ rpc: 'tasks/feed', id: 's1', stream: true })).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(await second({ rpc: 'tasks/ping', id: 'c1' })).toMatchObject({ ok: true, data: 'pong' });
		expect(server.alive()).toBe(true);
	} finally {
		await server.stop();
	}
}, 40_000);
