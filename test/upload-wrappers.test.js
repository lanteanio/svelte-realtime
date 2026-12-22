import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { writable } from 'svelte/store';

const bridge = vi.hoisted(() => ({ connection: /** @type {any} */ (null) }));
vi.mock('svelte-adapter-uws/client', () => ({
	connect: () => bridge.connection,
	status: { subscribe: (fn) => bridge.connection.status.subscribe(fn) },
	setTopicManaged: () => {}
}));

let env, peer;
beforeAll(() => Promise.all([import('../src/testing.js'), import('../src/client.js')]), 60_000);
afterEach(() => {
	peer?.disconnect();
	env?.cleanup();
	env = peer = undefined;
});

async function setup(user = { id: 'u1', orgId: 'org-1', role: 'member' }) {
	vi.resetModules();
	const topics = new Map();
	const status = writable('open');
	const deliver = (topic, event, data) => {
		for (const cb of [...(topics.get(topic) || [])]) cb({ event, data });
	};
	const connection = {
		status,
		failure: writable(null),
		denials: writable(null),
		bufferedAmount: 0,
		onRequest: () => () => {},
		on(topic) {
			return {
				subscribe(fn) {
					if (!topics.has(topic)) topics.set(topic, new Set());
					topics.get(topic).add(fn);
					return () => topics.get(topic).delete(fn);
				}
			};
		},
		sendQueued(frame) {
			if (frame instanceof ArrayBuffer) return peer.sendRaw(frame);
			return peer.sendRaw(new TextEncoder().encode(JSON.stringify(frame)).buffer);
		}
	};
	connection.send = connection.sendQueued;
	bridge.connection = connection;
	const { createTestEnv } = await import('../src/testing.js');
	const server = await import('../src/server.js');
	const client = await import('../src/client.js');
	env = createTestEnv();
	env.platform.maxPayloadLength = 256 * 1024;
	peer = env.connect(user);
	peer.onMessage(({ topic, event, data }) => deliver(topic, event, data));
	return { ...server, ...client };
}

async function drainBytes(ctx) {
	let bytes = 0;
	for await (const chunk of ctx.stream) bytes += chunk.byteLength;
	return bytes;
}

describe('server wrappers around live.upload()', () => {
	it('preserves upload dispatch and metadata through live.public()', async () => {
		const { live, __upload } = await setup();
		const handler = live.public(live.upload(async (ctx, label) => ({
			label,
			bytes: await drainBytes(ctx),
			id: ctx.upload.id
		}), { maxSize: 1024 }));
		expect(handler.__isUpload).toBe(true);
		expect(handler.__uploadOptions.maxSize).toBe(1024);
		env.register('files', { pub: handler });
		const upload = __upload('files/pub');
		const result = await upload(new Uint8Array([1, 2, 3, 4]), 'avatar');
		expect(result.label).toBe('avatar');
		expect(result.bytes).toBe(4);
		expect(result.id).toMatch(/^[0-9a-f]{8}$/);
	});

	it('enforces live.rateLimit() around live.upload() and bypasses registry default limits', async () => {
		const { live, __upload, _resetRateLimits } = await setup();
		try {
			live.rateLimits({ default: { points: 100, window: 60_000 } });
			const handler = live.rateLimit(
				{ points: 1, window: 60_000 },
				live.upload(async (ctx, name) => ({ name, bytes: await drainBytes(ctx) }), { maxSize: 1024 })
			);
			expect(handler.__isUpload).toBe(true);
			expect(handler.__uploadOptions.maxSize).toBe(1024);
			env.register('files', { limited: handler });

			const upload = __upload('files/limited');
			await expect(upload(new Uint8Array([10, 20]), 'first')).resolves.toEqual({ name: 'first', bytes: 2 });
			await expect(upload(new Uint8Array([30]), 'second')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		} finally {
			_resetRateLimits();
		}
	});

	it('enforces live.scoped() around live.upload() for authorized, forbidden, and anonymous callers', async () => {
		const { live, __upload } = await setup({ id: 'u1', orgId: 'org-1' });
		const handler = live.scoped(
			(ctx, targetOrg) => ctx.user?.orgId === targetOrg,
			live.upload(async (ctx, targetOrg) => ({
				org: targetOrg,
				bytes: await drainBytes(ctx),
				aborted: ctx.abortSignal.aborted
			}), { maxConcurrentPerSession: 1 })
		);
		expect(handler.__isUpload).toBe(true);
		env.register('files', { scoped: handler });

		const upload = __upload('files/scoped');
		await expect(upload(new Uint8Array([1, 2]), 'org-2')).rejects.toMatchObject({ code: 'FORBIDDEN' });
		// Rejected call released its session slot so an authorized upload succeeds immediately.
		await expect(upload(new Uint8Array([1, 2, 3]), 'org-1')).resolves.toEqual({
			org: 'org-1',
			bytes: 3,
			aborted: false
		});

		const anon = await setup({});
		const anonHandler = anon.live.scoped(
			(ctx) => !!ctx.user?.id,
			anon.live.upload(async (ctx) => drainBytes(ctx))
		);
		env.register('files', { auth: anonHandler });
		const anonUpload = anon.__upload('files/auth');
		await expect(anonUpload(new Uint8Array([9]))).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
	});

	it('serializes live.lock() around live.upload() with ctx.lockSignal and maxWaitMs', async () => {
		const { live, __upload } = await setup();
		let releaseFirst;
		const firstStarted = new Promise((r) => { releaseFirst = r; });
		let unblockFirst;
		const gate = new Promise((r) => { unblockFirst = r; });
		const order = [];

		const handler = live.lock(
			{ key: (_ctx, docId) => 'upload:' + docId, maxWaitMs: 40 },
			live.upload(async (ctx, docId) => {
				expect(ctx.lockSignal).toBeInstanceOf(AbortSignal);
				expect(ctx.abortSignal).toBeInstanceOf(AbortSignal);
				order.push('start:' + docId);
				const bytes = await drainBytes(ctx);
				if (order.length === 1) {
					releaseFirst();
					await gate;
				}
				order.push('end:' + docId);
				return bytes;
			})
		);
		expect(handler.__isUpload).toBe(true);
		env.register('files', { locked: handler });

		const upload = __upload('files/locked');
		const first = upload(new Uint8Array([1, 2, 3]), 'doc-1');
		await firstStarted;
		await expect(upload(new Uint8Array([4]), 'doc-1')).rejects.toMatchObject({ code: 'LOCK_TIMEOUT' });
		unblockFirst();
		await expect(first).resolves.toBe(3);
		expect(order).toEqual(['start:doc-1', 'end:doc-1']);
	});

	it('replays cached results for live.idempotent() around live.upload() without re-running the handler', async () => {
		const { live, __upload } = await setup();
		let runs = 0;
		const handler = live.idempotent(
			{ keyFrom: (_ctx, uploadKey) => uploadKey },
			live.upload(async (ctx, uploadKey) => {
				runs++;
				const bytes = await drainBytes(ctx);
				return { uploadKey, bytes, runs };
			}, { maxConcurrentPerSession: 1 })
		);
		expect(handler.__isUpload).toBe(true);
		env.register('files', { idem: handler });

		const upload = __upload('files/idem');
		const first = await upload(new Uint8Array([5, 6, 7]), 'k-1');
		const second = await upload(new Uint8Array([5, 6, 7]), 'k-1');
		expect(first).toEqual({ uploadKey: 'k-1', bytes: 3, runs: 1 });
		expect(second).toEqual(first);
		expect(runs).toBe(1);
		// A distinct key still runs cleanly (slot was released on replay).
		const third = await upload(new Uint8Array([8]), 'k-2');
		expect(third).toEqual({ uploadKey: 'k-2', bytes: 1, runs: 2 });
	});

	it('preserves upload options, introspection, and stream-loader rejection through nested wrappers', async () => {
		const { live, __upload, introspect } = await setup({ id: 'u1', orgId: 'org-1' });
		const stacked = live.public(
			live.scoped(
				(ctx, orgId) => ctx.user?.orgId === orgId,
				live.rateLimit(
					{ points: 2, window: 60_000 },
					live.lock(
						(_ctx, orgId) => 'stack:' + orgId,
						live.idempotent(
							{ keyFrom: (_ctx, _orgId, key) => key },
							live.upload(async (ctx, orgId, key) => ({
								orgId,
								key,
								bytes: await drainBytes(ctx)
							}), { maxSize: 4 })
						)
					)
				)
			)
		);
		expect(stacked.__isUpload).toBe(true);
		expect(stacked.__uploadOptions.maxSize).toBe(4);
		expect(() => live.stream('bad', stacked)).toThrow('[REALTIME-ERR-STREAM-RPC-WRAPPER-ORDER]');

		env.register('files', { stacked });
		expect(introspect().handlers.byKind.upload).toBe(1);

		const upload = __upload('files/stacked');
		await expect(upload(new Uint8Array([1, 2, 3, 4]), 'org-1', 'ok-1')).resolves.toEqual({
			orgId: 'org-1',
			key: 'ok-1',
			bytes: 4
		});
		await expect(upload(new Uint8Array([1, 2, 3, 4, 5]), 'org-1', 'too-big')).rejects.toMatchObject({
			code: 'PAYLOAD_TOO_LARGE',
			message: expect.stringContaining('REALTIME-ERR-UPLOAD-MAX-SIZE')
		});
	});

	it('rejects marking an upload as volatile, even through a wrapper', async () => {
		const { live } = await setup();
		const base = live.upload(async (ctx) => drainBytes(ctx));
		expect(() => live.volatile(base)).toThrow(/live\.volatile\(\) cannot wrap live\.upload\(\)/);
		expect(() => live.volatile(live.rateLimit({ points: 1, window: 1000 }, base))).toThrow(/live\.volatile\(\) cannot wrap live\.upload\(\)/);
	});

	it('rejects an upload inside live.binary() and pipe(), even through a wrapper', async () => {
		const { live, pipe } = await setup();
		const base = live.lock('files', live.upload(async (ctx) => drainBytes(ctx)));
		expect(() => live.binary(base)).toThrow('live.binary() cannot wrap live.upload()');
		expect(() => pipe(base)).toThrow('pipe() cannot wrap live.upload()');
		expect(live.upload(live.binary(async () => 1)).__isUpload).toBe(true);
	});
});
