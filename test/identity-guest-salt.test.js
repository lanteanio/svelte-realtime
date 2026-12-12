// Anonymous connections get a guest identity minted from a per-process counter.
// Two replicas of one cluster both start that counter at 1, so without a
// per-process salt the first anonymous socket on each replica shares one
// presence key: the shared roster holds a single entry, each side filters it
// out as itself, and neither viewer ever sees the other. The salt is drawn from
// the runtime seam so a simulation with a pinned generator stays reproducible.

import { describe, it, expect, afterEach, vi } from 'vitest';

async function freshProcess(u32) {
	vi.resetModules();
	const runtime = await import('../src/shared/runtime.js');
	runtime.setRuntimeEnv({ rng: { u32: () => u32 } });
	const identity = await import('../src/server/identity.js');
	return { identity, runtime };
}

describe('guest identity salt', () => {
	afterEach(async () => {
		const runtime = await import('../src/shared/runtime.js');
		runtime.resetRuntimeEnv();
		vi.resetModules();
	});

	it('two processes mint different keys for their first anonymous socket', async () => {
		const a = await freshProcess(0x1234abcd);
		const keyA = a.identity._getIdentityKey({ ws: {} });
		const b = await freshProcess(0x7777ffff);
		const keyB = b.identity._getIdentityKey({ ws: {} });
		expect(keyA).toMatch(/^__guest_[0-9a-z]+_1$/);
		expect(keyB).toMatch(/^__guest_[0-9a-z]+_1$/);
		expect(keyA).not.toBe(keyB);
	});

	it('the same seed reproduces the same keys (simulation determinism)', async () => {
		const a = await freshProcess(42);
		const first = a.identity._getIdentityKey({ ws: {} });
		const second = a.identity._getIdentityKey({ ws: {} });
		const b = await freshProcess(42);
		expect(b.identity._getIdentityKey({ ws: {} })).toBe(first);
		expect(b.identity._getIdentityKey({ ws: {} })).toBe(second);
		expect(first).not.toBe(second);
	});

	it('a socket keeps its key for its lifetime and an authenticated id wins over the guest key', async () => {
		const { identity } = await freshProcess(7);
		const ws = {};
		const key = identity._getIdentityKey({ ws });
		expect(identity._getIdentityKey({ ws })).toBe(key);
		expect(identity._getIdentityKey({ ws, user: { id: 'alice' } })).toBe('alice');
	});

	it('keeps normalized authenticated keys, socket guests, and socketless anonymous keys distinct', async () => {
		const { identity } = await freshProcess(7);
		const anonymous = identity._getIdentityKey({ ws: null });
		const guest = identity._getIdentityKey({ ws: {} });
		const ids = [anonymous, guest, '__auth_' + anonymous, '__auth_' + guest, 'alice'];
		const keys = ids.map(id => identity.getIdentityKey({ user: { id }, ws: {} }));
		expect(new Set([anonymous, guest, ...keys]).size).toBe(ids.length + 2);
		expect(identity._getIdentityKey({ ws: null, user: null })).toBe(anonymous);
		for (const [index, id] of ids.entries()) {
			expect(identity.getIdentityKey({ getUserData: () => ({ id }) })).toBe(keys[index]);
		}
	});

	it('throws a package-attributed TypeError when getIdentityKey receives null, undefined, or a primitive', async () => {
		const { identity } = await freshProcess(7);
		for (const bad of [null, undefined, 'alice', 42]) {
			expect(() => identity.getIdentityKey(bad)).toThrow(TypeError);
			expect(() => identity.getIdentityKey(bad)).toThrow('[svelte-realtime] getIdentityKey() requires a context or WebSocket');
		}
	});

	it('matches across stream access/scoped filters, live.binary, and live.upload for the same socket', async () => {
		vi.resetModules();
		const server = await import('../src/server.js');
		const { mockPlatform } = await import('./helpers/mock-platform.js');
		const { mockWs } = await import('./helpers/mock-ws.js');
		const { toArrayBuffer } = await import('./helpers/encode.js');

		const seen = {};
		server.__register('idkey/stream', server.live.scoped(
			(ctx) => { seen.scoped = server.getIdentityKey(ctx); return true; },
			server.live.stream('idkey:topic', async () => [], {
				access: (ctx) => { seen.access = server.getIdentityKey(ctx); return true; }
			})
		));
		server.__register('idkey/bin', server.live.binary(async (ctx, buf) => {
			seen.binary = server.getIdentityKey(ctx);
			return buf.byteLength;
		}));
		server.__register('idkey/up', server.live.upload(async (ctx) => {
			seen.upload = server.getIdentityKey(ctx);
			for await (const _chunk of ctx.stream) { /* drain */ }
			return 'ok';
		}));

		const platform = mockPlatform();
		const ws = mockWs({});
		const expected = server.getIdentityKey(ws);

		server.handleRpc(ws, toArrayBuffer({ rpc: 'idkey/stream', id: 's1', args: [], stream: true }), platform);
		const enc = new TextEncoder();
		const binHdr = enc.encode(JSON.stringify({ rpc: 'idkey/bin', id: 'b1' }));
		const binFrame = new Uint8Array(3 + binHdr.length + 2);
		binFrame[0] = 0x00;
		binFrame[1] = (binHdr.length >> 8) & 0xff;
		binFrame[2] = binHdr.length & 0xff;
		binFrame.set(binHdr, 3);
		binFrame.set([1, 2], 3 + binHdr.length);
		server.handleRpc(ws, binFrame.buffer, platform);

		const upHdr = enc.encode(JSON.stringify({ rpc: 'idkey/up', args: [] }));
		const upFrame = new Uint8Array(12 + upHdr.length + 2);
		const view = new DataView(upFrame.buffer);
		upFrame[0] = 0x01;
		upFrame[1] = 3; // hasHeader | isLast
		view.setUint32(2, 1);
		view.setUint32(6, 0);
		view.setUint16(10, upHdr.length);
		upFrame.set(upHdr, 12);
		upFrame.set([3, 4], 12 + upHdr.length);
		server.handleRpc(ws, upFrame.buffer, platform);

		await vi.waitFor(() => {
			expect(seen.access).toBe(expected);
			expect(seen.scoped).toBe(expected);
			expect(seen.binary).toBe(expected);
			expect(seen.upload).toBe(expected);
		});
		server.close(ws, { platform });
	});
});
