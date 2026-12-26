// What a subscribe gate passed to realtime() may answer, asked of a real
// adapter server over a WebSocket and of createTestEnv with the same hooks.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { live, realtime, __register, _prepareHmr, _resetLifecycle } from '../src/server.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { setOperationalEventSink } from '../src/shared/diagnostic.js';
import { createTestEnv } from '../src/testing.js';

const until = async (check, what) => {
	for (const end = Date.now() + 5000; !check(); await new Promise(resolve => setTimeout(resolve, 5))) {
		if (Date.now() > end) throw new Error('Timed out waiting for ' + what);
	}
};

const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	_resetTenantResolver();
	_prepareHmr();
	_resetLifecycle();
});

/** Collect the reports of unreadable answers. */
function reports() {
	const records = [];
	cleanups.push(setOperationalEventSink(record => {
		if (record.event === 'subscribe.answer.unreadable') records.push(record);
	}));
	return records;
}

const board = () => live.stream('board', () => 'snapshot', { merge: 'set' });

const surfaces = {
	async server(hooks) {
		__register('gate/board', board());
		const server = await createTestServer({ handler: { ...hooks, upgrade: () => ({ id: 'ada', organization: 'acme' }) } });
		cleanups.push(() => server.close());
		const socket = new WebSocket(server.wsUrl);
		cleanups.push(() => socket.close());
		const frames = [];
		socket.addEventListener('message', ({ data }) => {
			if (typeof data !== 'string') return;
			const frame = JSON.parse(data);
			frames.push(...(frame.type === 'batch' ? frame.events : [frame]));
		});
		await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
		let next = 0;
		const call = async (path, stream) => {
			const id = 'r' + ++next;
			socket.send(JSON.stringify({ rpc: path, id, args: [], stream }));
			await until(() => frames.some(f => f.event === id && typeof f.data?.ok === 'boolean'), 'the reply to ' + path);
			return frames.find(f => f.event === id && typeof f.data?.ok === 'boolean').data;
		};
		__register('gate/ping', live(async () => 'pong'));
		return {
			async join() { const reply = await call('gate/board', true); return reply.ok ? 'joined' : reply.code; },
			async hears(topic) {
				server.platform.publish(topic, 'set', 'later');
				expect(await call('gate/ping')).toMatchObject({ ok: true, data: 'pong' });
				return frames.some(f => f.topic === topic && f.data === 'later');
			}
		};
	},
	async createTestEnv(hooks) {
		const env = createTestEnv({ hooks });
		cleanups.push(() => env.cleanup());
		env.register('gate', { board: board() });
		const client = env.connect({ id: 'ada', organization: 'acme' });
		const stream = client.subscribe('gate/board');
		return {
			async join() {
				await until(() => stream.error !== null || stream.value !== undefined, 'the stream');
				return stream.error ? stream.error.code : 'joined';
			},
			async hears(topic) {
				env.platform.publish(topic, 'set', 'later');
				await new Promise(resolve => setTimeout(resolve, 10));
				return stream.events.some(event => event.data === 'later');
			}
		};
	}
};

const answers = [
	['true', () => true, 'joined'],
	['null', () => null, 'joined'],
	['undefined', () => {}, 'joined'],
	['a promise of true', async () => true, 'joined'],
	['false', () => false, 'FORBIDDEN'],
	['a reason', () => 'PLAN_REQUIRED', 'PLAN_REQUIRED'],
	['403', () => 403, 'UNAVAILABLE', 'number'],
	['0', () => 0, 'UNAVAILABLE', 'number'],
	['an empty object', () => ({}), 'UNAVAILABLE', 'object'],
	['{ allowed: false }', async () => ({ allowed: false }), 'UNAVAILABLE', 'object'],
	['an array', () => [], 'UNAVAILABLE', 'array'],
	['an Error', () => new Error('no entry'), 'UNAVAILABLE', 'object'],
	['a Response', () => new Response(null, { status: 403 }), 'UNAVAILABLE', 'object']
];
const wholeBatches = [
	['nothing', () => {}, 'joined'],
	['null', () => null, 'joined'],
	['an empty object', () => ({}), 'joined'],
	['an object without a prototype', () => Object.create(null), 'joined'],
	['false', () => false, 'UNAVAILABLE', 'boolean'],
	['true', () => true, 'UNAVAILABLE', 'boolean'],
	['a reason', () => 'FORBIDDEN', 'UNAVAILABLE', 'string'],
	['an array', () => ['board'], 'UNAVAILABLE', 'array'],
	['a Map', () => new Map([['board', false]]), 'UNAVAILABLE', 'object'],
	['an object with inherited entries', () => Object.create({ board: false }), 'UNAVAILABLE', 'object']
];

describe.each(Object.keys(surfaces))('a subscribe gate on %s', surface => {
	describe.each([[null, 'board'], [user => user.organization, '@t/acme/board']])('with tenant resolver %s', (tenant, topic) => {
		/** @param {any} gate @param {string} expected @param {string} [type] */
		async function check(gate, expected, type) {
			const seen = reports();
			const client = await surfaces[surface](realtime({ tenant, ...gate }));
			expect(await client.join()).toBe(expected);
			expect(await client.hears(topic)).toBe(expected === 'joined');
			expect(seen.map(record => record.attributes)).toEqual(type ? [{ hook: Object.keys(gate)[0], type }] : []);
			for (const record of seen) {
				expect(record.message).toContain('of type ' + type);
				// The code that the caller got.
				expect(record.message).toContain('smooth view ' + expected);
				expect(JSON.stringify(record)).not.toContain('board');
			}
		}
		it.each(answers)('reads %s from subscribe', (_label, answer, expected, type) => check({ subscribe: () => answer() }, expected, type));
		it.each(answers)('reads %s for one topic of subscribeBatch', (label, answer, expected, type) =>
			// The batch map holds the answer itself, so a promise in it is a forgotten await.
			label === 'a promise of true' || type === 'object' && label !== 'an empty object'
				? check({ subscribeBatch: () => ({ board: answer() }) }, 'UNAVAILABLE', 'object')
				: check({ subscribeBatch: () => ({ board: answer() }) }, expected, type));
		it.each(wholeBatches)('reads %s as the whole answer of subscribeBatch', (_label, answer, expected, type) =>
			check({ subscribeBatch: () => answer() }, expected, type));
	});
});

it('refuses only the call whose answer it cannot read and reports a hook once a minute', async () => {
	const seen = reports();
	let answer = ({ scope }) => scope === 'shared' ? false : {};
	const hooks = realtime({ tenant: user => user.organization, subscribeBatch: (_ws, _topics, ctx) => answer(ctx) });
	const env = createTestEnv();
	cleanups.push(() => env.cleanup());
	const ws = { getUserData: () => ({ organization: 'acme' }) };
	const ask = topics => hooks.subscribeBatch(ws, topics, { platform: env.platform });
	expect({ ...await ask(['@t/acme/board', '@s/news', '@s/offers']) }).toEqual({ '@s/news': 'INTERNAL_ERROR', '@s/offers': 'INTERNAL_ERROR' });
	answer = () => ({ board: 0, other: false });
	expect({ ...await ask(['@t/acme/board', '@t/acme/other', '@t/acme/third']) }).toEqual({ '@t/acme/board': 'INTERNAL_ERROR', '@t/acme/other': false });
	expect(seen).toHaveLength(1);
	const later = performance.now() + 60_000;
	const clock = vi.spyOn(performance, 'now').mockImplementation(() => later);
	cleanups.push(() => clock.mockRestore());
	await ask(['@t/acme/board']);
	expect(seen).toHaveLength(2);
});
