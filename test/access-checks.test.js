import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { live, guard, LiveError, message, close, unsubscribe, onError, __register, __registerGuard, __directCall } from '../server.js';
import { createTestEnv } from '../test.js';
import { connect } from './helpers/ws-client.js';

const open = [];
let seq = 0;

/** A real server and one client on it. `upgrade` is left out when undefined. */
async function serve(upgrade) {
	const server = await createTestServer({ handler: { message, close, unsubscribe, ...(upgrade && { upgrade }) } });
	open.push(server);
	const client = await connect(server.url);
	open.unshift(client);
	return client;
}

/** Register a module with one call and one stream behind `_guard`; returns its name. */
function guarded(_guard) {
	const name = 'guarded' + (++seq);
	__registerGuard(name, _guard);
	__register(name + '/call', live(() => 'secret'));
	__register(name + '/rows', live.stream(name, () => ['secret'], { merge: 'latest' }));
	return name;
}

async function codes(client, name) {
	const answers = [await client.call(name + '/call'), await client.subscribe(name + '/rows')];
	return answers.map((a) => (a.ok ? 'ok' : a.code));
}

afterEach(async () => {
	for (const item of open.splice(0)) await item.close();
});

describe('guard({ authenticated: true }) on a real server', () => {
	const refused = {
		'no upgrade hook': undefined,
		'a hook that returns nothing': () => {},
		'a hook that returns null': () => null,
		'a hook that returns {}': () => ({}),
		'an empty id': () => ({ id: '' }),
		'a null id': () => ({ id: null }),
		'user: null': () => ({ user: null, loggedIn: false })
	};
	for (const [name, upgrade] of Object.entries(refused)) {
		it('refuses a visitor behind ' + name, async () => {
			const client = await serve(upgrade);
			expect(await codes(client, guarded(guard({ authenticated: true })))).toEqual(['UNAUTHENTICATED', 'UNAUTHENTICATED']);
		});
	}

	const admitted = {
		'an id': { id: 'u1' },
		'the id 0': { id: 0 },
		'a name and an email': { name: 'Ada', email: 'ada@example.com' },
		'a sub claim': { sub: 'auth0|1' },
		'a guest account of the app': { guest: 'g-17' },
		'a nested user': { user: { id: 'u1' } }
	};
	for (const [name, user] of Object.entries(admitted)) {
		it('admits a session that carries ' + name, async () => {
			const client = await serve(() => ({ ...user }));
			expect(await codes(client, guarded(guard({ authenticated: true })))).toEqual(['ok', 'ok']);
		});
	}

	it('refuses .load() for a user without data and admits one with data', async () => {
		const name = guarded(guard({ authenticated: true }));
		const platform = { publish() {}, topic() {} };
		await expect(__directCall(name + '/rows', [], platform, { user: {} })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
		await expect(__directCall(name + '/rows', [], platform, { user: { email: 'a@b.c' } })).resolves.toEqual(['secret']);
	});
});

describe('a guard that answers false', () => {
	const adminOnly = () => guard({ authenticated: true }, (ctx) => ctx.user.role === 'admin');

	it('refuses a member and admits an admin', async () => {
		const member = await serve(() => ({ id: 'u1', role: 'member' }));
		expect(await codes(member, guarded(adminOnly()))).toEqual(['FORBIDDEN', 'FORBIDDEN']);
		const admin = await serve(() => ({ id: 'u2', role: 'admin' }));
		expect(await codes(admin, guarded(adminOnly()))).toEqual(['ok', 'ok']);
	});

	it('is told apart from every other answer', async () => {
		const client = await serve(() => ({ id: 'u1' }));
		const answers = [false, null, undefined, true, 0, '', {}];
		const seen = [];
		for (const answer of answers) seen.push((await codes(client, guarded(async () => answer)))[0]);
		expect(seen).toEqual(['FORBIDDEN', 'FORBIDDEN', 'ok', 'ok', 'ok', 'ok', 'ok']);
	});

	it('stops the functions after it', async () => {
		let ran = false;
		const both = guard(() => false, () => { ran = true; });
		await expect(both({ user: { id: 'u1' } })).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await expect(both({ user: null })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
		expect(ran).toBe(false);
	});

	it('refuses every stream and action of a room', async () => {
		let actions = 0;
		const room = live.room({
			topic: (ctx, id) => 'room:' + id,
			topicArgs: 1,
			init: () => ['secret'],
			presence: (ctx) => ({ name: ctx.user.id }),
			cursors: true,
			guard: (ctx) => ctx.user.role === 'admin',
			actions: { rename: () => ++actions }
		});
		const streams = { __data: room.__dataStream, __presence: room.__presenceStream, __cursors: room.__cursorStream };
		for (const [name, stream] of Object.entries(streams)) __register('falseroom/r/' + name, stream, 'falseroom');
		__register('falseroom/r/__action/rename', room.__actions.rename, 'falseroom');

		async function answers(client) {
			const out = [];
			for (const name of Object.keys(streams)) out.push(await client.subscribe('falseroom/r/' + name, ['1']));
			out.push(await client.call('falseroom/r/__action/rename', ['1']));
			return out.map((a) => (a.ok ? 'ok' : a.code));
		}
		const member = await serve(() => ({ id: 'u1', role: 'member' }));
		expect(await answers(member)).toEqual(['FORBIDDEN', 'FORBIDDEN', 'FORBIDDEN', 'FORBIDDEN']);
		expect(actions).toBe(0);
		const admin = await serve(() => ({ id: 'u2', role: 'admin' }));
		expect(await answers(admin)).toEqual(['ok', 'ok', 'ok', 'ok']);
	});
});

describe('a _guard that guard() did not make', () => {
	it('runs when it is a plain function', async () => {
		const client = await serve(() => ({ id: 'u1' }));
		const name = guarded(Object.assign(async () => () => { throw new LiveError('FORBIDDEN', 'no'); }, { __lazy: true }));
		expect(await codes(client, name)).toEqual(['FORBIDDEN', 'FORBIDDEN']);
	});

	it('leaves a module without a _guard open', async () => {
		const client = await serve(() => ({ id: 'u1' }));
		const name = guarded(Object.assign(async () => undefined, { __lazy: true }));
		expect(await codes(client, name)).toEqual(['ok', 'ok']);
	});

	it('refuses every call and says why when it is no function', async () => {
		const errors = [];
		onError((path, err) => errors.push(err.message));
		try {
			const client = await serve(() => ({ id: 'u1' }));
			const settings = { authenticated: true };
			for (const entry of [settings, Object.assign(async () => settings, { __lazy: true })]) {
				expect(await codes(client, guarded(entry))).toEqual(['FORBIDDEN', 'FORBIDDEN']);
			}
			expect(errors.length).toBe(2);
			expect(errors[0]).toContain('is not a function');
		} finally {
			onError(null);
		}
	});

	it('runs in createTestEnv', async () => {
		const env = createTestEnv();
		try {
			env.register('plain', { _guard: () => { throw new LiveError('FORBIDDEN', 'no'); }, call: live(() => 'secret') });
			await expect(env.connect({ id: 'u1' }).call('plain/call')).rejects.toMatchObject({ code: 'FORBIDDEN' });
		} finally {
			env.cleanup();
		}
	});
});

describe('live.webhook() on a real server', () => {
	/** Post one request to a webhook with this verify; returns the answer and what a subscribed client got. */
	async function deliver(verify) {
		const topic = 'hook' + (++seq);
		__register(topic + '/rows', live.stream(topic, () => [], { merge: 'latest' }));
		const client = await serve(() => ({ id: 'u1' }));
		await client.subscribe(topic + '/rows');
		const seen = [];
		const hook = live.webhook(topic, { verify, transform: (event) => { seen.push(event); return { event: 'created', data: { event } }; } });
		const answer = await hook.handle({ body: '{"id":1}', headers: {}, platform: open.findLast((o) => o.platform).platform });
		// The next frame on the same socket shows that nothing else is on its way.
		await client.call(topic + '/none');
		return { status: answer.status, seen, received: client.events.filter((e) => e.topic === topic).length };
	}

	const signed = (ok) => ({ body }) => ok && JSON.parse(body);

	it('refuses when verify answers false or null, or throws', async () => {
		for (const verify of [signed(false), async () => false, () => null, () => { throw new Error('bad signature'); }]) {
			expect(await deliver(verify)).toEqual({ status: 400, seen: [], received: 0 });
		}
	});

	it('hands every other answer to transform', async () => {
		expect(await deliver(signed(true))).toEqual({ status: 200, seen: [{ id: 1 }], received: 1 });
		for (const event of [undefined, true, 0, '']) {
			expect(await deliver(() => event)).toEqual({ status: 200, seen: [event], received: 1 });
		}
	});
});

describe('the upgrade hooks of the README', () => {
	const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
	const hooks = [...readme.matchAll(/^export ((?:async )?function upgrade\([^)]*\) \{[\s\S]*?(?:\n\}|\}$))/gm)].map((match) => match[1]);
	const requests = [{ cookies: {}, url: '/ws' }, { cookies: { session_id: 'made-up' }, url: '/ws' }, { cookies: {}, url: '/ws?token=made-up' }];
	const run = (code, lookup, request) => new Function('validateSession', 'validateToken', 'return ' + code)(lookup, lookup)(request);

	it('refuse whoever the lookup does not know, and give a session its id', async () => {
		expect(hooks.length).toBe(7);
		for (const code of hooks) {
			for (const nobody of [() => null, () => undefined, async () => null, async () => undefined]) {
				for (const request of requests) expect(await run(code, nobody, request), code).toBe(false);
			}
			expect(await run(code, async () => ({ userId: 'u1', name: 'Ann' }), requests[1])).toEqual({ id: 'u1', name: 'Ann' });
		}
	});
});
