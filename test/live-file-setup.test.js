import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import {
	live, LiveError, message, close, unsubscribe,
	__register, __registerSetup, __directCall, _prepareHmr, _restoreHmr, _resetMiddleware
} from '../server.js';
import { connect } from './helpers/ws-client.js';

// Live files load with their first call. One that sets something up for every
// call has to be there before that.

let server;
let client;
let log;

const lazy = (load) => Object.assign(load, { __lazy: true });

function registerRoutes() {
	__register('orders/list', live(async () => 'orders'));
	__register('orders/feed', live.stream('orders', async () => ['orders'], { merge: 'latest' }));
}

/** The answers of a call, a stream, a batch and a page that loads the stream. */
async function answers(user = { id: 'u1' }) {
	const code = (answer) => (answer.ok ? 'ok' : answer.code);
	const batch = new Promise((resolve) => client.ws.addEventListener('message', function on(event) {
		const frame = JSON.parse(String(event.data));
		if (frame.event !== '__batch') return;
		client.ws.removeEventListener('message', on);
		resolve(code(frame.data.batch[0]));
	}));
	client.ws.send(JSON.stringify({ batch: [{ rpc: 'orders/list', id: 'b1', args: [] }] }));
	return [
		code(await client.call('orders/list')), code(await client.subscribe('orders/feed')), await batch,
		await __directCall('orders/feed', [], server.platform, { user }).then(() => 'ok', (err) => err.code)
	];
}
const all = (code) => [code, code, code, code];

beforeEach(async () => {
	_prepareHmr();
	_resetMiddleware();
	log = vi.spyOn(console, 'error').mockImplementation(() => {});
	server = await createTestServer({ handler: { upgrade: () => ({ id: 'u1' }), message, close, unsubscribe } });
	client = await connect(server.url);
	registerRoutes();
});
afterEach(async () => {
	log.mockRestore();
	await client.close();
	await server.close();
	_prepareHmr();
	_resetMiddleware();
});

describe('a live file with middleware', () => {
	it('is there for the first call, also when it loads slowly', async () => {
		let loads = 0;
		__registerSetup('account', lazy(async () => {
			loads++;
			await new Promise((resolve) => setTimeout(resolve, 30));
			live.middleware(async () => { throw new LiveError('UNAUTHENTICATED', 'Sign in'); });
			return null;
		}), true);
		expect(await answers()).toEqual(all('UNAUTHENTICATED'));
		expect(loads).toBe(1);
	});

	it('refuses every call when it does not load, and names the file once', async () => {
		__registerSetup('account', lazy(async () => { throw new Error('no DATABASE_URL'); }), true);
		expect(await answers()).toEqual(all('UNAVAILABLE'));
		const lines = log.mock.calls.filter(([text]) => String(text).includes("'account'"));
		expect(lines).toHaveLength(1);
		expect(lines[0][0]).toContain('live.middleware()');
		expect(lines[0][1].message).toBe('no DATABASE_URL');
	});

	it('is tried again with the next calls and lets them in once it loads', async () => {
		let mended = false;
		__registerSetup('account', lazy(async () => {
			if (!mended) throw new Error('typo');
			live.middleware((ctx, next) => {
				if (ctx.user.id !== 'u1') throw new LiveError('FORBIDDEN', 'no');
				return next();
			});
			return null;
		}), true);
		expect(await answers()).toEqual(all('UNAVAILABLE'));
		mended = true;
		expect(await answers()).toEqual(all('ok'));
		await expect(__directCall('orders/feed', [], server.platform, { user: { id: 'u2' } })).rejects.toMatchObject({ code: 'FORBIDDEN' });
		expect(log.mock.calls.filter(([text]) => String(text).includes("'account'"))).toHaveLength(1);
	});

	it('answers to the last reload, not to a slow load from before it', async () => {
		const slow = (ms, end) => lazy(() => new Promise((resolve) => setTimeout(resolve, ms)).then(end));
		const fail = () => { throw new Error('typo'); };
		for (const [before, after, code] of [[() => null, fail, 'UNAVAILABLE'], [fail, () => null, undefined]]) {
			__registerSetup('account', slow(40, before), true);
			const early = client.call('orders/list');
			await new Promise((resolve) => setTimeout(resolve, 10));
			_prepareHmr();
			registerRoutes();
			__registerSetup('account', slow(0, after), true);
			expect((await client.call('orders/list')).code).toBe(code);
			await early;
			expect((await client.call('orders/list')).code).toBe(code);
			_prepareHmr();
			registerRoutes();
		}
	});

	it('is loaded again by a reload, which lifts the refusal or puts it back', async () => {
		__registerSetup('account', lazy(async () => { throw new Error('typo'); }), true);
		expect((await client.call('orders/list')).code).toBe('UNAVAILABLE');

		const before = _prepareHmr();
		_restoreHmr(before);
		expect((await client.call('orders/list')).code).toBe('UNAVAILABLE');

		_prepareHmr();
		registerRoutes();
		__registerSetup('account', lazy(async () => { live.middleware((ctx, next) => next()); return null; }), true);
		expect(await answers()).toEqual(all('ok'));
	});
});

describe('a live file with rate limits only', () => {
	it('does not close the server when it does not load', async () => {
		__registerSetup('limits', lazy(async () => { throw new Error('no config'); }), false);
		expect(await answers()).toEqual(all('ok'));
	});
});
