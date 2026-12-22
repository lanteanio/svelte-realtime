// Error reporters of the application that are async: one that rejects must not
// end the process, one that never settles must not hold anything up.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { __registerEffect, _activateDerived, _resetInvalidationWatch, _resetStaleWatch, live, onError, publish } from '../src/server.js';
import { _report } from '../src/server/reporter.js';
import { createTestEnv } from '../src/testing.js';
import { startChildServer } from './helpers/child-server.js';

const text = new TextEncoder();
/** A binary call: a zero byte, the length of the header and the header. */
function binaryCall(rpc) {
	const header = text.encode(JSON.stringify({ rpc, id: 'b1' }));
	return new Uint8Array([0, header.length >> 8, header.length & 255, ...header]);
}
/** The first and last chunk of an upload. */
function uploadChunk(rpc) {
	const header = text.encode(JSON.stringify({ rpc, args: [] }));
	return new Uint8Array([1, 3, 0, 0, 0, 7, 0, 0, 0, 0, header.length >> 8, header.length & 255, ...header]);
}

const failing = `() => { throw new Error('the failure to report'); }`;
const messageHook = `handler.message = rt.createMessage({ onError: report });`;
const run = (connection) => connection({ rpc: 't/run', id: 'run' });
const subscribe = (connection) => connection({ rpc: 't/run', id: 'run', stream: true });
const register = (source) => `__register('t/run', ${source});`;
/** A stream whose publishes fail in the given option, and a call that publishes to it. */
const projected = (option, publish) => `
	__register('t/feed', live.stream('feed', () => null, { merge: 'set', ${option}: ${failing}, onError: report }));
	__register('t/run', live(async (ctx) => { ${publish} }));`;
const publishing = async (connection) => {
	await connection({ rpc: 't/feed', id: 'feed', stream: true });
	connection({ rpc: 't/run', id: 'run' });
};
const smooth = (options) => `
	rt._setSmoothRuntime(await import('svelte-adapter-uws/plugins/smooth'));
	const room = live.smooth({ topic: 'room', tickMs: 20, initial: { x: 0 }, apply: ${failing}, ${options} });
	__register('t/run', room.__smoothSync); __register('t/command', room.__smoothCommand); __register('t/leave', room.__smoothLeave ?? live(() => 1));`;
const doc = (persist) => `
	const board = live.doc({ topic: 'board', guard: () => true, onError: report, persist: ${persist}, debounceWait: 1 });
	__register('t/run', board.__docSync); __register('t/update', board.__docUpdate);`;

describe('a reporter that rejects leaves the server running', () => {
	it.each([
		['createMessage, a call', messageHook + register(`live(${failing})`), run],
		['createMessage, an answer without a JSON form', messageHook + register('live(() => 1n)'), run],
		['createMessage, a module that does not load', messageHook + `const lazy = async () => { throw new Error('syntax'); }; lazy.__lazy = true;` + register('lazy'), run],
		['createMessage, a context that cannot be created', `handler = { ...rt.realtime({ message: rt.createMessage({ onError: report }), tenant: ${failing} }), upgrade: handler.upgrade };` + register('live(() => 1)'), run],
		['createMessage, a refused batch', `handler.message = rt.createMessage({ onError: report, beforeExecute: ${failing} });` + register('live(() => 1)'),
			(connection) => connection.send(JSON.stringify({ batch: Array.from({ length: 51 }, (_, i) => ({ rpc: 't/run', id: String(i), args: [] })) }))],
		['createMessage, a binary call', messageHook + register(`live.binary(${failing})`), (connection) => connection.send(binaryCall('t/run'))],
		['createMessage, a binary call to a module that does not load', messageHook + `const lazy = async () => { throw new Error('syntax'); }; lazy.__lazy = true;` + register('lazy'), (connection) => connection.send(binaryCall('t/run'))],
		['createMessage, an upload', messageHook + register(`live.upload(${failing})`), (connection) => connection.send(uploadChunk('t/run'))],
		['handleRpc', `handler.message = (ws, { data, platform }) => rt.handleRpc(ws, data, platform, { onError: report });` + register(`live(${failing})`), run],
		['onError, an effect', `rt.onError(report); rt.__registerEffect('t/effect', live.effect(['source'], ${failing}));` + register(`live(ctx => { ctx.publish('source', 'x', 1); })`), run],
		['onError, a derived stream', `rt.onError(report); const sum = live.derived(['source'], ${failing}); __register('t/sum', sum); rt.__registerDerived('t/sum', sum);` + register(`live(ctx => { ctx.publish('source', 'x', 1); })`),
			async (connection) => { connection({ rpc: 't/sum', id: 'sum', stream: true }); await run(connection); }],
		['onError, a cron job', `rt.onError(report); rt.__registerCron('t/cron', live.cron('* * * * *', 'clock', ${failing}));` + register('live(async (ctx) => { rt.setCronPlatform(ctx.platform); await rt._tickCron(); })'), run],
		['onError, an alarm', `rt.onError(report);` + register(`live.stream('room', async (ctx) => { rt.setCronPlatform(ctx.platform); await ctx.setAlarm(Date.now() + 5); return []; }, { alarm: { onAlarm: ${failing} } })`), subscribe],
		['onError, an outbound webhook', `rt.onError(report); rt.__registerWebhookOut('t/hook', live.webhooks.outbound(['source'], { url: 'http://127.0.0.1:1', urlMode: 'off', retry: { attempts: 1 } }));` + register(`live(ctx => { ctx.publish('source', 'x', 1); })`), run],
		['onFailure of an outbound webhook', `rt.__registerWebhookOut('t/hook', live.webhooks.outbound(['source'], { url: 'http://127.0.0.1:1', urlMode: 'off', retry: { attempts: 1 }, onFailure: report }));` + register(`live(ctx => { ctx.publish('source', 'x', 1); })`), run],
		['onError, an outbound webhook over its limit', `rt.onError(report);` + `rt.__registerWebhookOut('t/hook', live.webhooks.outbound(['source'], { url: 'http://127.0.0.1:1', urlMode: 'off', retry: { attempts: 1 }, maxConcurrent: 1, maxQueued: 1 }));` + register(`live(ctx => { for (let i = 0; i < 9; i++) ctx.publish('source', 'x', i); })`), run],
		['onFailure of an outbound webhook over its limit', `rt.__registerWebhookOut('t/hook', live.webhooks.outbound(['source'], { url: 'http://127.0.0.1:1', urlMode: 'off', retry: { attempts: 1 }, maxConcurrent: 1, maxQueued: 1, onFailure: report }));` + register(`live(ctx => { for (let i = 0; i < 9; i++) ctx.publish('source', 'x', i); })`), run],
		['onError, a smooth room', `rt.onError(report);` + smooth(''), async (connection) => { await run(connection); connection({ rpc: 't/command', id: 'c', args: [[{ id: 1, cmd: {} }]] }); }],
		['a stream, its loader', register(`live.stream('feed', ${failing}, { onError: report })`), subscribe],
		['a stream, its loader in .load()', `__register('t/feed', live.stream('feed', ${failing}, { onError: report }));` + register(`live(async (ctx) => { await rt.__directCall('t/feed', [], ctx.platform).catch(() => {}); })`), run],
		['a stream, piiRedact of the first load', register(`live.stream('feed', () => [1], { piiRedact: ${failing}, onError: report })`), subscribe],
		['a stream, piiRedact in .load()', `__register('t/feed', live.stream('feed', () => [1], { piiRedact: ${failing}, onError: report }));` + register(`live(async (ctx) => { await rt.__directCall('t/feed', [], ctx.platform); })`), run],
		['a stream, a background reload', `let loads = 0; __register('t/feed', live.stream('feed', () => { if (loads++) throw new Error('reload'); return []; }, { invalidateOn: 'source', onError: report }));` + register(`live(ctx => { ctx.publish('source', 'x', 1); })`), publishing],
		...['transform', 'piiRedact'].map(option => [`a stream, ${option} of a background reload`, `let calls = 0; __register('t/feed', live.stream('feed', () => ({ a: 1 }), { merge: 'set', invalidateOn: 'source', ${option}: (data) => { if (calls++) throw new Error('reload'); return data; }, onError: report }));` + register(`live(ctx => { ctx.publish('source', 'x', 1); })`), publishing]),
		['a stream, its loader behind a breaker', register(`live.stream('feed', live.breaker({ breaker: { open: false, isOpen() { return this.open; }, success() {}, failure() { this.open = true; } }, fallback: [] }, ${failing}), { onError: report })`), subscribe],
		...['transform', 'coalesceBy', 'piiRedact'].flatMap(option => [
			[`a stream, ${option} of ctx.publish`, projected(option, `ctx.publish('feed', 'set', { a: 1 });`), publishing],
			[`a stream, ${option} of ctx.batch`, projected(option, `ctx.batch([{ topic: 'feed', event: 'set', data: { a: 1 } }]);`), publishing],
			[`a stream, ${option} of publishBatched`, projected(option, `ctx.publishBatched([{ topic: 'feed', event: 'set', data: { a: 1 } }]);`), publishing]
		]),
		['a stream, transform of the standalone publish', projected('transform', `rt.publish('feed', 'set', { a: 1 });`), publishing],
		['a document, load', doc(`{ load: ${failing}, store: () => {} }`), (connection) => connection({ rpc: 't/run', id: 'run', args: ['r1', [0]] })],
		['a document, its admission store', `const board = live.doc({ topic: 'board', guard: () => true, onError: report, validate: () => true, admissionStore: { load: ${failing}, commit: () => true } }); __register('t/run', board.__docSync);`, (connection) => connection({ rpc: 't/run', id: 'run', args: ['r1', [0]] })],
		['a direct call with a fallback', `__register('t/feed', live.stream('feed', ${failing}));` + register(`live(ctx => rt.__directCall('t/feed', [], ctx.platform, { fallback: [], onError: report }))`), run],
		['control: beforeExecute', `handler.message = rt.createMessage({ beforeExecute: report });` + register('live(() => 1)'), run],
		['control: setOperationalEventSink', `rt.setOperationalEventSink(report);` + register(`live(${failing})`), run]
	])('%s', async (_, source, drive) => {
		const server = await startChildServer(`
			const { live, __register } = rt;
			const report = async () => { console.log('REPORTED'); throw new Error('reporter offline'); };
			${source}
			__register('t/ping', live(() => 'pong'));
		`);
		try {
			await drive(await server.connect());
			await vi.waitFor(() => expect(server.output()).toContain('REPORTED'), 5000);
			await new Promise(resolve => setTimeout(resolve, 50));
			expect(server.output()).not.toContain('ERR_UNHANDLED_REJECTION');
			expect(server.alive()).toBe(true);
			// A reporter that runs before every call refuses this one, and an answer is an answer.
			expect((await (await server.connect())({ rpc: 't/ping', id: 'ping' })).ok).toEqual(expect.any(Boolean));
		} finally {
			await server.stop();
		}
	}, 40_000);

	it.each([
		['onTick', 'smooth.tick.failed', smooth(`onTick: report`), run],
		['onEmpty', 'smooth.empty.failed', smooth(`onEmpty: report`), null]
	])('and %s is reported as %s', async (_, event, source, drive) => {
		const server = await startChildServer(`
			const { live, __register } = rt;
			const report = async () => { throw new Error('hook offline'); };
			rt.setOperationalEventSink(({ event }) => console.log('EVENT ' + event));
			${source}
		`);
		try {
			const connection = await server.connect();
			await run(connection);
			if (!drive) connection.close();
			await vi.waitFor(() => expect(server.output()).toContain('EVENT ' + event), 8000);
			expect(server.alive()).toBe(true);
			expect(server.output().split('EVENT ' + event)).toHaveLength(2);
		} finally {
			await server.stop();
		}
	}, 40_000);
});

describe('a reporter that never settles', () => {
	let env;
	let reports;
	const never = () => { reports++; return new Promise(() => {}); };
	beforeEach(() => { reports = 0; env = createTestEnv(); });
	afterEach(() => { env.cleanup(); onError(null); _resetInvalidationWatch(); _resetStaleWatch(); vi.useRealTimers(); });

	it('holds back neither a failed subscribe nor a failed .load()', async () => {
		const feed = live.stream('feed', () => { throw new Error('loader'); }, { onError: never });
		env.register('m', { feed });
		const stream = env.connect({ id: 'a' }).subscribe('m/feed');
		await vi.waitFor(() => expect(stream.error?.code).toBe('INTERNAL_ERROR'));
		const { __directCall } = await import('../src/server.js');
		await expect(__directCall('m/feed', [], env.platform, { user: { id: 'a' } })).rejects.toThrow('loader');
		expect(reports).toBe(2);
	});

	it('lets a topic with invalidateOn reload again', async () => {
		let loads = 0;
		env.register('m', {
			feed: live.stream('feed', () => { loads++; if (loads === 2) throw new Error('reload'); return [loads]; }, { merge: 'set', invalidateOn: 'source', onError: never }),
			bump: live((ctx) => { ctx.publish('source', 'x', {}); })
		});
		const user = env.connect({ id: 'a' });
		const stream = user.subscribe('m/feed');
		await vi.waitFor(() => expect(stream.value).toEqual([1]));
		await user.call('m/bump');
		await vi.waitFor(() => expect(reports).toBe(1));
		await user.call('m/bump');
		await vi.waitFor(() => expect(stream.value).toEqual([3]));
	});

	it('lets a topic with staleAfterMs reload again', async () => {
		let loads = 0;
		env.register('m', {
			feed: live.stream('feed', () => { loads++; if (loads === 2) throw new Error('reload'); return [loads]; }, { merge: 'set', staleAfterMs: 30, onError: never })
		});
		const stream = env.connect({ id: 'a' }).subscribe('m/feed');
		await vi.waitFor(() => expect(stream.value?.[0]).toBeGreaterThan(2));
		expect(reports).toBe(1);
	});
});

describe('an async reporter that publishes', () => {
	let env;
	beforeEach(() => { env = createTestEnv(); });
	afterEach(() => { env.cleanup(); _resetInvalidationWatch(); });
	const quiet = () => new Promise(resolve => setTimeout(resolve, 150));

	it('does not start the reload that failed again', async () => {
		let loads = 0;
		let published = 0;
		env.register('m', {
			feed: live.stream('feed', () => { if (++loads > 1) throw new Error('reload'); return []; }, {
				invalidateOn: 'source:*',
				onError: async (_error, ctx) => {
					await new Promise(resolve => setTimeout(resolve, 10));
					ctx.publish('source:own', 'degraded', {});
					published++;
				}
			}),
			bump: live((ctx) => { ctx.publish('source:app', 'x', {}); })
		});
		const user = env.connect({ id: 'a' });
		const stream = user.subscribe('m/feed');
		await vi.waitFor(() => expect(stream.value).toEqual([]));
		await user.call('m/bump');
		await vi.waitFor(() => expect(published).toBe(1));
		await quiet();
		expect([loads, published]).toEqual([2, 1]);
		await user.call('m/bump');
		await vi.waitFor(() => expect(published).toBe(2));
		await quiet();
		expect([loads, published]).toEqual([3, 2]);
	});

	it.each([
		['directly', (ctx) => { ctx.publish('source:own', 'x', {}); }],
		['in a microtask', (ctx) => { queueMicrotask(() => ctx.publish('source:own', 'x', {})); }],
		['in an async function it does not return', (ctx) => { (async () => { await null; ctx.publish('source:own', 'x', {}); })(); }],
		['through an effect', (ctx) => { ctx.publish('alert', 'sync', {}); }],
		['through an async effect', (ctx) => { ctx.publish('alert', 'async', {}); }],
		['through an async effect after an await', async (ctx) => { await null; ctx.publish('alert', 'async', {}); }]
	])('does not start it %s either', async (_, reporter) => {
		let loads = 0;
		__registerEffect('m/alert', live.effect(['alert'], (event) => {
			if (event === 'sync') publish('source:own', 'x', {});
			else return (async () => { await null; publish('source:own', 'x', {}); })();
		}));
		env.register('m', {
			// The end of the failures ends the loop that the test would find.
			feed: live.stream('feed', () => { if (++loads > 1 && loads < 50) throw new Error('reload'); return []; }, { invalidateOn: 'source:*', onError: (_error, ctx) => reporter(ctx) }),
			bump: live((ctx) => { ctx.publish('source:app', 'x', {}); })
		});
		_activateDerived(env.platform);
		const user = env.connect({ id: 'a' });
		const stream = user.subscribe('m/feed');
		await vi.waitFor(() => expect(stream.value).toEqual([]));
		await user.call('m/bump');
		await quiet();
		expect(loads).toBe(2);
	});

	it.each(['plain', 'async'])('can start it from a timer once a reporter that is %s has settled', async (kind) => {
		let loads = 0;
		env.register('m', {
			feed: live.stream('feed', () => { if (++loads === 2) throw new Error('reload'); return [loads]; }, {
				merge: 'set', invalidateOn: 'source:*',
				onError: (_error, ctx) => {
					setTimeout(() => ctx.publish('source:own', 'x', {}), 20);
					if (kind === 'async') return Promise.resolve();
				}
			}),
			bump: live((ctx) => { ctx.publish('source:app', 'x', {}); })
		});
		const user = env.connect({ id: 'a' });
		const stream = user.subscribe('m/feed');
		await vi.waitFor(() => expect(stream.value).toEqual([1]));
		await user.call('m/bump');
		await vi.waitFor(() => expect(stream.value).toEqual([3]));
	});

	it('reaches the subscribers of the topic after the call has ended', async () => {
		env.register('m', {
			feed: live.stream('feed', () => { throw new Error('loader'); }, {
				onError: async (_error, ctx, topic) => {
					await new Promise(resolve => setTimeout(resolve, 10));
					ctx.publish('status', 'created', { id: topic });
				}
			}),
			status: live.stream('status', () => [], { key: 'id' })
		});
		const user = env.connect({ id: 'a' });
		const status = user.subscribe('m/status');
		await vi.waitFor(() => expect(status.value).toEqual([]));
		user.subscribe('m/feed');
		await vi.waitFor(() => expect(status.value).toEqual([{ id: 'feed' }]));
	});
});

describe('_report', () => {
	it('keeps the owner as this and passes all arguments', () => {
		const owner = { seen: null, onError(...args) { this.seen = args; } };
		expect(_report(owner, 'onError', 1, 2, 3)).toBeUndefined();
		expect(owner.seen).toEqual([1, 2, 3]);
	});

	it.each([
		['no owner', undefined], ['no reporter', {}], ['a throw', { onError() { throw new Error('x'); } }],
		['a then that throws', { onError: () => ({ then() { throw new Error('x'); } }) }],
		['a then getter that throws', { onError: () => Object.defineProperty({}, 'then', { get() { throw new Error('x'); } }) }],
		['a rejection', { onError: async () => { throw new Error('x'); } }]
	])('survives %s', async (_, owner) => {
		await expect(Promise.resolve(_report(owner, 'onError', 1))).resolves.toBeUndefined();
	});
});

it.each([
	['options.onError(1)', 'onError'], ['options?.onError?.(1)', 'onError'], ['const tell = options.onError ?? null; tell(1)', 'tell'],
	['const { onError: tell } = options; tell(1)', 'tell'], ['const { onError: tell = null } = options; tell(1)', 'tell'], ['let tell; tell = options.onError; tell(1)', 'tell'], ['state.serverErrorHandler.call(null, 1)', 'serverErrorHandler']
])('the source check refuses %s', (source, name) => {
	const root = mkdtempSync(join(process.cwd(), '.reporters-'));
	const check = () => execFileSync(process.execPath, ['scripts/check-reporters.js', root], { encoding: 'utf8', stdio: 'pipe' });
	try {
		mkdirSync(join(root, 'src/server'), { recursive: true });
		writeFileSync(join(root, 'src/server.js'), `_report(options, 'onError', 1);\n`);
		expect(check()).toContain('OK (1 calls');
		writeFileSync(join(root, 'src/server/a.js'), source);
		expect(check).toThrow(`src/server/a.js:1 calls ${name}() directly`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
