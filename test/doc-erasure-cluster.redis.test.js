// An erasure of a document on several servers that share Redis: no server
// brings the old content back to another one, also not one that started after
// the erasure, and editing goes on between them.

import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';

const url = process.env.REDIS_URL;
const sleep = ms => new Promise(done => setTimeout(done, ms));
const ERASED = { code: 'UNAVAILABLE', message: 'Reopen the document after erasure' };

describe.skipIf(!url).each(['persist', 'admissionStore'])('an erased document with %s on two servers', (kind) => {
	const topic = kind + ':d';
	let namespace;
	const sockets = [], servers = [];
	beforeEach(() => { namespace = 'docerase_' + randomUUID().replaceAll('-', ''); });

	/** @param {'a' | 'b'} slot */
	async function launch(slot) {
		const child = fork(new URL('./helpers/doc-erasure-worker.mjs', import.meta.url), [slot, namespace, namespace + ':'], { execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
		const waiting = new Map();
		child.on('message', ({ id, error, result }) => waiting.get(id)?.(error ? Promise.reject(new Error(error)) : result));
		const [{ url: address }] = await once(child, 'message', { signal: AbortSignal.timeout(10_000) });
		const ask = (op, arg) => new Promise((resolve) => {
			const id = randomUUID();
			waiting.set(id, resolve);
			child.send({ id, op, arg });
		});
		await ask('join');
		const started = { child, address, ask };
		servers.push(started);
		return started;
	}

	async function stop(server) {
		servers.splice(servers.indexOf(server), 1);
		const gone = once(server.child, 'exit', { signal: AbortSignal.timeout(10_000) });
		await server.ask('stop');
		expect(await gone).toEqual([0, null]);
	}

	afterEach(async () => {
		for (const socket of sockets.splice(0)) socket.close();
		try { for (const server of [...servers]) await stop(server); }
		finally {
			for (const { child } of servers.splice(0)) child.kill();
			const { default: Redis } = await import('ioredis');
			const redis = new Redis(url);
			for (const pattern of ['svelte-realtime:{forget:' + namespace + '}:*', '*' + namespace + '*']) {
				const keys = await redis.keys(pattern);
				if (keys.length) await redis.del(...keys);
			}
			await redis.quit();
		}
	}, 30_000);

	/** Somebody with the document open. `doc` carries over what an earlier connection had. */
	async function visit(server, { doc = new Y.Doc(), syncedAt = null } = {}) {
		const socket = new WebSocket(server.address);
		sockets.push(socket);
		const frames = [];
		let calls = 0;
		socket.onmessage = ({ data }) => { if (typeof data === 'string') frames.push(JSON.parse(data)); };
		await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
		const call = async (method, ...args) => {
			const id = 'c' + ++calls;
			socket.send(JSON.stringify({ rpc: `${kind}/notes/__doc/${method}`, id, args: ['d', ...args] }));
			const reply = () => frames.find(frame => frame.topic === '__rpc' && frame.event === id)?.data;
			await expect.poll(reply, { timeout: 8000, interval: 10 }).toBeDefined();
			return reply();
		};
		const visitor = {
			doc, syncedAt, socket,
			text: () => doc.getText('body').toString(),
			refused: () => frames.filter(frame => frame.event === 'document-refusal').map(({ data }) => ({ code: data.code, message: data.message })),
			async sync() {
				const reply = await call('sync', Array.from(Y.encodeStateVector(doc)), 1, null, visitor.syncedAt);
				if (!reply.ok) return reply.code;
				visitor.syncedAt = reply.data.syncedAt;
				Y.applyUpdate(doc, Buffer.from(reply.data.diff, 'base64'));
				await call('update', Array.from(Y.encodeStateAsUpdate(doc)), 1);
				return 'ok';
			},
			async type(value) {
				doc.getText('body').insert(doc.getText('body').length, value);
				await call('update', Array.from(Y.encodeStateAsUpdate(doc)), 1);
			},
			/** Sync until this text is there. */
			sees: value => expect.poll(async () => { await visitor.sync(); return visitor.text(); }, { timeout: 5000, interval: 25 }).toBe(value)
		};
		expect(await visitor.sync()).toMatch(/^(ok|UNAVAILABLE)$/);
		return visitor;
	}

	async function both() {
		const [a, b] = await Promise.all([launch('a'), launch('b')]);
		const ann = await visit(a), bob = await visit(b);
		await ann.type('secret');
		await bob.sees('secret');
		await expect.poll(() => a.ask('stored', topic)).toBe(1);
		return { a, b, ann, bob };
	}

	it('leaves the pages of both, and a page that was away is refused by the other one', async () => {
		const { a, b, ann, bob } = await both();
		const away = await visit(a);
		away.socket.close();
		expect(await a.ask('forget', topic)).toMatchObject({ ok: true, surfaces: { crdtDocs: 2 } });
		await expect.poll(ann.refused).toEqual([ERASED]);
		await expect.poll(bob.refused).toEqual([ERASED]);
		const back = await visit(b, away);
		expect(back.refused()).toEqual([ERASED]);
		expect(await a.ask('stored', topic)).toBe(0);
		const next = await visit(a);
		expect(next.text()).toBe('');
		await next.type('new');
		await (await visit(b)).sees('new');
	}, 40_000);

	it('takes nothing from a server that has not dropped it yet', async () => {
		const { a, b, ann, bob } = await both();
		await b.ask('leave');
		const erased = a.ask('forget', topic);
		await expect.poll(ann.refused).toEqual([ERASED]);
		// The other server is asked for its copy now, and sends an edit.
		const next = await visit(a);
		await bob.type(' and more');
		await sleep(300);
		expect(await next.sync()).toBe('ok');
		expect(next.text()).toBe('');
		await b.ask('join');
		expect(await erased).toMatchObject({ ok: true });
		await next.type('new');
		await (await visit(b)).sees('new');
	}, 40_000);

	it('stays away when the stored copy could not be deleted at first', async () => {
		const { a, b, ann, bob } = await both();
		await Promise.all([a, b].map(server => server.ask('failPurge', 40)));
		const erased = a.ask('forget', topic).catch(() => {});
		await expect.poll(ann.refused).toEqual([ERASED]);
		await expect.poll(bob.refused).toEqual([ERASED]);
		// The copy is still there, so nobody gets in yet.
		const next = await visit(b);
		await next.sees('');
		await erased;
		await next.type('new');
		await (await visit(a)).sees('new');
	}, 40_000);

	it('stays away and can be edited when one server starts again', async () => {
		const { a, b, ann, bob } = await both();
		ann.socket.close();
		await a.ask('forget', topic);
		bob.socket.close();
		const here = await visit(a);
		await stop(b);
		const again = await launch('b');
		expect((await visit(again, ann)).refused()).toEqual([ERASED]);
		const there = await visit(again);
		await here.type('A');
		await there.sees('A');
		await there.type('B');
		await here.sees('AB');
		// Written offline after the erasure, brought to the other server.
		there.socket.close();
		there.doc.getText('body').insert(2, 'C');
		const moved = await visit(a, there);
		expect(moved.refused()).toEqual([]);
		await here.sees('ABC');
	}, 40_000);
});
