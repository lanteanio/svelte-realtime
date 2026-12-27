import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { guard, live, LiveError } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';

let env, warned;
beforeEach(() => {
	env = createTestEnv();
	warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	env.cleanup();
	warned.mockRestore();
});

const code = (promise) => promise.then(() => 'admitted', error => error.code);
async function streamCode(client, path, ...args) {
	const stream = client.subscribe(path, ...args);
	await vi.waitFor(() => expect(stream.value !== undefined || stream.error).toBeTruthy());
	return stream.error?.code ?? 'admitted';
}
const people = () => ({
	visitor: env.connect({}),
	member: env.connect({ id: 'm', role: 'member' }),
	admin: env.connect({ id: 'a', role: 'admin' })
});
const isAdmin = (ctx) => ctx.user?.role === 'admin';
const explained = (event) => warned.mock.calls.map(([line]) => String(line)).filter(line => line.includes(event));

describe('module guard', () => {
	const module = (_guard) => env.register('m', {
		_guard,
		call: live(() => 'secret'),
		feed: live.stream('m:feed', () => ['secret']),
		bin: live.binary(() => 'secret'),
		up: live.upload(async (ctx) => { for await (const _ of ctx.stream); return 'secret'; })
	});
	const lanes = async (client) => [
		await code(client.call('m/call')),
		await streamCode(client, 'm/feed'),
		await code(client.binary('m/bin', new Uint8Array([1]))),
		await code(client.upload('m/up', new Uint8Array([1])))
	];

	it.each([
		['after the sign-in check', () => guard({ authenticated: true }, (ctx) => ctx.user.role === 'admin')],
		['alone', () => guard(isAdmin)],
		['asynchronous', () => guard(async (ctx) => isAdmin(ctx))],
		['as an access helper', () => guard({ authenticated: true }, live.access.role({ admin: true }))],
		['without guard()', () => isAdmin]
	])('a predicate %s admits only admins', async (_, make) => {
		module(make());
		const { visitor, member, admin } = people();
		expect(await lanes(visitor)).toEqual(Array(4).fill('UNAUTHENTICATED'));
		expect(await lanes(member)).toEqual(Array(4).fill('FORBIDDEN'));
		expect(await lanes(admin)).toEqual(Array(4).fill('admitted'));
	});

	const values = (list) => list.flatMap(([name, value]) => [[name, () => value], [name + ' in a promise', async () => value]]);

	it.each(values([
		['false', false], ['null', null], ['0', 0], ['an empty string', ''], ['NaN', NaN], ['a zero bigint', 0n],
		['an Error', new Error('private detail')]
	]))('%s refuses, and the later functions do not run', async (_, check) => {
		const later = vi.fn();
		module(check);
		const { visitor, member } = people();
		expect(await code(visitor.call('m/call'))).toBe('UNAUTHENTICATED');
		await expect(member.call('m/call')).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Access denied' });
		module(guard(check, later));
		expect(await code(visitor.call('m/call'))).toBe('UNAUTHENTICATED');
		await expect(member.call('m/call')).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Access denied' });
		expect(later).not.toHaveBeenCalled();
	});

	it.each(values([
		['nothing', undefined], ['true', true], ['an object', {}], ['a list', []], ['a string', 'no'], ['a number', 1]
	]))('%s admits, and the later functions run', async (_, check) => {
		const later = vi.fn();
		module(check);
		expect(await code(people().visitor.call('m/call'))).toBe('admitted');
		module(guard(check, later));
		expect(await code(people().visitor.call('m/call'))).toBe('admitted');
		expect(later).toHaveBeenCalledTimes(1);
	});

	it('a returned LiveError keeps its code and message', async () => {
		module(guard(() => new LiveError('SUSPENDED', 'Account suspended'), () => {}));
		await expect(people().member.call('m/call')).rejects.toMatchObject({ code: 'SUSPENDED', message: 'Account suspended' });
	});

	it('ends a running upload when the repeated check returns false', async () => {
		let allowed = true;
		env.register('m', {
			_guard: guard(() => allowed),
			up: live.upload(async (ctx) => { for await (const _ of ctx.stream); return 'done'; }, { reauthEvery: 1 })
		});
		const chunks = async function* () {
			yield new Uint8Array(8);
			allowed = false;
			yield new Uint8Array(8);
		};
		expect(await code(people().member.upload('m/up', chunks()))).toBe('FORBIDDEN');
	});

	it('explains a deciding return value once per guard, without the value', async () => {
		module(function membersOnly(ctx) { return ctx.user?.id ? { plan: 'private plan' } : ''; });
		const { visitor, member } = people();
		for (const client of [visitor, visitor, member, member]) await code(client.call('m/call'));
		const [refused, admitted] = [explained('rpc.guard.value-refused'), explained('rpc.guard.value-admitted')];
		expect(refused).toHaveLength(1);
		expect(refused[0]).toMatch(/"guard":"membersOnly".*"path":"m\/call".*"returned":"string"/);
		expect(admitted).toHaveLength(1);
		expect(admitted[0]).toContain('"returned":"object"');
		expect(admitted[0]).not.toContain('private plan');
	});

	it('says nothing about guards that throw or return true', async () => {
		module(guard((ctx) => { if (!ctx.user?.id) throw new Error('no'); return true; }));
		const { visitor, member } = people();
		await code(visitor.call('m/call'));
		await code(member.call('m/call'));
		expect(explained('rpc.guard.value')).toEqual([]);
	});
});

describe('guard option', () => {
	const refusedBy = async (client, streams, calls) => {
		const seen = [];
		for (const path of streams) seen.push(await streamCode(client, path, 'one'));
		for (const [path, ...args] of calls) seen.push(await code(client.call(path, 'one', ...args)));
		return new Set(seen);
	};
	const guards = [
		['a predicate', (ctx) => ctx.user?.role === 'admin'],
		['an async predicate', async (ctx) => ctx.user?.role === 'admin'],
		['an access helper', live.access.role({ admin: true })]
	];

	it.each(guards)('%s protects every way into a room', async (_, check) => {
		const init = vi.fn(() => ['secret']);
		const act = vi.fn(() => 'secret');
		env.register('m', { board: live.room({
			topic: (_ctx, id) => 'board:' + id, topicArgs: 1, init, guard: check,
			presence: (ctx) => ({ name: ctx.user.id }), cursors: true, owner: true, actions: { act }
		}) });
		const streams = ['__data', '__presence', '__owner', '__cursors'].map(name => 'm/board/' + name);
		const calls = [['m/board/__action/act']];
		const { visitor, member, admin } = people();
		expect(await refusedBy(visitor, streams, calls)).toEqual(new Set(['UNAUTHENTICATED']));
		expect(await refusedBy(member, streams, calls)).toEqual(new Set(['FORBIDDEN']));
		expect(init).not.toHaveBeenCalled();
		expect(act).not.toHaveBeenCalled();
		expect(await refusedBy(admin, streams, calls)).toEqual(new Set(['admitted']));
	});

	it.each(guards)('%s protects every way into a multiplayer room', async (_, check) => {
		const act = vi.fn(() => 'secret');
		env.register('m', { game: live.multiplayer({
			topic: (_ctx, id) => 'game:' + id, topicArgs: 1, init: () => ['secret'], guard: check,
			presence: (ctx) => ({ name: ctx.user.id }), cursors: true, reactions: true, typing: true, actions: { act }
		}) });
		const streams = ['__data', '__presence', '__cursors', '__reactions'].map(name => 'm/game/' + name);
		const calls = [
			['m/game/__action/act'], ['m/game/__cursor/move', { x: 1, y: 1 }], ['m/game/__cursor/reportViewport', { x: 0, y: 0, w: 1, h: 1 }],
			['m/game/__presence/update', { typing: true }], ['m/game/__reaction/emit', 'wave']
		];
		const { visitor, member, admin } = people();
		expect(await refusedBy(visitor, streams, calls)).toEqual(new Set(['UNAUTHENTICATED']));
		expect(await refusedBy(member, streams, calls)).toEqual(new Set(['FORBIDDEN']));
		expect(act).not.toHaveBeenCalled();
		expect(await refusedBy(admin, streams, calls)).toEqual(new Set(['admitted']));
	});

	it.each(guards)('%s protects every way into a smooth room', async (_, check) => {
		const onAction = vi.fn();
		env.register('m', { world: live.smooth({
			topic: (_ctx, id) => 'world:' + id, topicArgs: 1, tickMs: 50, initial: { x: 0 }, guard: check, onAction,
			apply: (state) => state, interest: { radius: 10, position: (state) => state }
		}) });
		const calls = [['sync'], ['command', []], ['action', {}], ['center', { x: 0, y: 0 }], ['shoot', {}]]
			.map(([name, ...args]) => ['m/world/__smooth/' + name, ...args]);
		const { visitor, member, admin } = people();
		expect(await refusedBy(visitor, [], calls)).toEqual(new Set(['UNAUTHENTICATED']));
		expect(await refusedBy(member, [], calls)).toEqual(new Set(['FORBIDDEN']));
		expect(onAction).not.toHaveBeenCalled();
		expect(await refusedBy(admin, [], calls.slice(0, 1))).toEqual(new Set(['admitted']));
	});

	it.each([
		['true', true, 'admitted'], ['false', false, 'FORBIDDEN'], ['nothing', undefined, 'FORBIDDEN'],
		['read access', { read: true, write: false }, 'admitted'], ['no access', { read: false, write: false }, 'FORBIDDEN']
	])('a document guard keeps its own answer for %s', async (name, answer, expected) => {
		env.register('m', { doc: live.map({ topic: 'doc:' + name, guard: () => answer }) });
		expect(await code(people().member.call('m/doc/__doc/sync'))).toBe(expected);
		expect(explained('rpc.guard.value')).toEqual([]);
	});
});

describe('a generator function as a check', () => {
	let ran;
	beforeEach(() => { ran = false; });
	const checks = {
		'a generator': function* () { ran = true; throw new Error('deny'); },
		'an async generator': async function* () { ran = true; throw new Error('deny'); }
	};
	const loader = () => ['secret'];

	it.each(Object.keys(checks))('is refused where it is declared: %s', (name) => {
		const check = checks[name];
		expect(() => guard(check)).toThrow(/guard\(\) must not be a generator function/);
		expect(() => guard({ authenticated: true }, check)).toThrow(/guard\(\) must not be a generator function/);
		expect(() => live.stream('a', loader, { access: check })).toThrow(/live\.stream: access must not be a generator/);
		expect(() => live.stream('a', loader, { filter: check })).toThrow(/live\.stream: filter must not be a generator/);
		expect(() => live.scoped(check, live(loader))).toThrow(/live\.scoped: the predicate must not be a generator/);
		expect(() => live.gate(check, live.stream('a', loader))).toThrow(/live\.gate: the predicate must not be a generator/);
	});

	it.each(Object.keys(checks))('admits nobody when a plain function returns its iterator: %s', async (name) => {
		const check = () => checks[name]();
		env.register('plain', { _guard: guard(check), call: live(() => 'secret'), feed: live.stream('plain:feed', loader) });
		env.register('two', { _guard: guard({ authenticated: false }, check, () => true), call: live(() => 'secret') });
		env.register('raw', { _guard: check, call: live(() => 'secret') });
		env.register('own', {
			access: live.stream('own:access', loader, { access: check }),
			filter: live.stream('own:filter', loader, { filter: check }),
			scoped: live.scoped(check, live(() => 'secret')),
			scopedStream: live.scoped(check, live.stream('own:scoped', loader)),
			both: live.scoped(() => true, live.stream('own:both', loader, { access: check })),
			gated: live.gate(check, live.stream('own:gated', loader))
		});
		for (const [client, refused] of [[env.connect({}), 'UNAUTHENTICATED'], [env.connect({ id: 'm' }), 'FORBIDDEN']]) {
			for (const path of ['plain/call', 'two/call', 'raw/call', 'own/scoped']) expect(await code(client.call(path)), path).toBe(refused);
			for (const path of ['plain/feed', 'own/access', 'own/filter', 'own/scopedStream', 'own/both']) expect(await streamCode(client, path), path).toBe(refused);
			const gated = client.subscribe('own/gated');
			await new Promise(resolve => setTimeout(resolve, 20));
			expect(gated.value ?? null).toBe(null);
		}
		expect(ran).toBe(false);
	});
});
