// Which user and session ids a connection may carry, with a real adapter
// server and the real client: it opens, a push reaches it and a revoke closes
// it by the text of the id.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import {
	live, realtime, setOperationalEventSink, _prepareHmr, _resetForget, _resetLifecycle, _resetPushRegistry, _resetRevocationRegistry
} from '../src/server.js';

const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	_resetPushRegistry();
	_resetRevocationRegistry();
	_resetForget();
	_resetLifecycle();
	_prepareHmr();
});

/** A server whose connections all carry `userData`, and one browser client on it. */
async function connect(userData) {
	const opened = [];
	const admitted = [];
	const reports = [];
	cleanups.push(setOperationalEventSink(record => {
		if (record.event === 'push.identity.refused') reports.push(record);
	}));
	const hooks = realtime();
	const server = await createTestServer({ handler: {
		...hooks,
		upgrade: () => userData,
		open(ws, ctx) { opened.push(ws); hooks.open(ws, ctx); admitted.push(ws); }
	} });
	cleanups.push(() => server.close());
	vi.resetModules();
	const adapter = await import('svelte-adapter-uws/client');
	const client = await import('../src/client.js');
	const connection = adapter.connect({ url: server.wsUrl, reconnectInterval: 10 });
	cleanups.push(() => connection.close());
	let status, failure;
	cleanups.push(client.status.subscribe(value => { status = value; }));
	cleanups.push(client.failure.subscribe(value => { failure = value; }));
	cleanups.push(client.onPush('whoami', data => ({ got: data })));
	return { opened, admitted, reports, get status() { return status; }, get failure() { return failure; } };
}

const usable = [
	['0', 0, '0'],
	['a number', 42, '42'],
	['a bigint', 9007199254740993n, '9007199254740993'],
	['a Buffer', Buffer.from([0, 10, 255]), '000aff'],
	['an object id', { toHexString() {}, toString: () => '65f0c0ffee' }, '65f0c0ffee'],
	['a string', 'CORP/alice', 'CORP/alice']
];

describe.each([['user_id', 'userId'], ['userId', 'userId'], ['session_id', 'sessionId'], ['sessionId', 'sessionId']])('a connection with %s', (field, target) => {
	it.each(usable)('is reached and closed by the text of %s', async (_label, id, text) => {
		const page = await connect({ [field]: id });
		await vi.waitFor(() => expect(page.status).toBe('open'));
		expect(await live.push({ [target]: text }, 'whoami', 1)).toEqual({ got: 1 });
		expect(await live.revoke({ [target]: text })).toMatchObject({ closed: 1 });
		await vi.waitFor(() => expect(page.failure).toMatchObject({ code: 4403, class: 'TERMINAL' }));
		expect(page.reports).toEqual([]);
	});

	it.each([
		['a backslash', 'CORP\\alice', /contains invalid character/],
		['a double quote', 'al"ice', /contains invalid character/],
		['300 characters', 'x'.repeat(300), /exceeds maximum length 256/],
		['true', true, /must be a string, a finite number, .* \(got boolean\)/],
		['a promise', Promise.resolve(7), /dentify returned a promise/],
		['NaN', NaN, /\(got number\)/],
		['65 bytes', new Uint8Array(65), /up to 64 bytes/]
	])('is closed for good because of %s, and the server says why', async (_label, id, rule) => {
		const page = await connect({ [field]: id });
		await vi.waitFor(() => expect(page.failure).toMatchObject({ code: 1008, class: 'TERMINAL' }));
		await new Promise(resolve => setTimeout(resolve, 60));
		expect(page.opened).toHaveLength(1);
		// The rest of the app's own open hook does not run for it.
		expect(page.admitted).toEqual([]);
		expect(page.reports).toHaveLength(1);
		expect(page.reports[0].attributes).toEqual({ field: target, rule: expect.stringMatching(rule), closeCode: 1008 });
		if (typeof id === 'string') expect(JSON.stringify(page.reports[0])).not.toContain(id.slice(0, 5));
	});

	it.each([null, undefined, '', false])('counts as anonymous with %j', async id => {
		const page = await connect({ [field]: id });
		await vi.waitFor(() => expect(page.status).toBe('open'));
		expect(page.reports).toEqual([]);
	});
});

it.each([null, '', false])('is tracked under the second spelling when the first holds %j', async none => {
	const page = await connect({ user_id: none, userId: 'ada', session_id: none, sessionId: 's-1' });
	await vi.waitFor(() => expect(page.status).toBe('open'));
	expect(await live.push({ sessionId: 's-1' }, 'whoami', 1)).toEqual({ got: 1 });
	expect(await live.revoke({ userId: 'ada' })).toMatchObject({ closed: 1 });
});

it('is still found by revoke after its numeric id was erased', async () => {
	const page = await connect({ user_id: 0, session_id: 7 });
	await vi.waitFor(() => expect(page.status).toBe('open'));
	expect((await live.forget('0')).surfaces.push).toBe(2);
	expect(await live.revoke({ userId: '0' }, { excludeSessionId: '7' })).toMatchObject({ closed: 0 });
	expect(await live.revoke({ userId: '0' }, { excludeSessionId: '8' })).toMatchObject({ closed: 1 });
	await vi.waitFor(() => expect(page.failure).toMatchObject({ code: 4403 }));
});
