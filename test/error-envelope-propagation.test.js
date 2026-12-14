import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { RpcError } from '../src/client/rpc-error.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { toArrayBuffer } from './helpers/encode.js';

let server, ws, platform;

const flush = () => new Promise(resolve => setImmediate(resolve));

function encodeBinaryRpcFrame(header, payloadBytes = new Uint8Array([1, 2, 3])) {
	const headerBytes = new TextEncoder().encode(JSON.stringify(header));
	const frame = new Uint8Array(3 + headerBytes.length + payloadBytes.length);
	frame[0] = 0x00;
	frame[1] = (headerBytes.length >> 8) & 0xff;
	frame[2] = headerBytes.length & 0xff;
	frame.set(headerBytes, 3);
	frame.set(payloadBytes, 3 + headerBytes.length);
	return frame.buffer;
}

function encodeUploadChunk(rpc, seq, size, last = false) {
	const header = seq === 0 ? new TextEncoder().encode(JSON.stringify({ rpc, args: [] })) : null;
	const offset = header ? 12 + header.length : 10;
	const bytes = new Uint8Array(offset + size);
	const view = new DataView(bytes.buffer);
	bytes[0] = 1;
	bytes[1] = (header ? 1 : 0) | (last ? 2 : 0);
	view.setUint32(2, 1);
	view.setUint32(6, seq);
	if (header) {
		view.setUint16(10, header.length);
		bytes.set(header, 12);
	}
	return bytes.buffer;
}

describe('error envelope metadata propagation', () => {
	beforeEach(async () => {
		vi.resetModules();
		server = await import('../src/server.js');
		ws = mockWs({ id: 'member' });
		platform = mockPlatform();
	});

	afterEach(async () => {
		server.close(ws, { platform });
		await flush();
		vi.restoreAllMocks();
	});

	it('preserves LiveError.issues on binary RPC responses and tolerates throwing issues getters', async () => {
		const issues = [{ path: ['payload'], message: 'Invalid image header' }];
		server.__register('media/inspect', server.live.binary(async () => {
			const err = new server.LiveError('VALIDATION', 'Invalid binary input');
			err.issues = issues;
			throw err;
		}));
		server.__register('media/hostile', server.live.binary(async () => {
			const err = new server.LiveError('VALIDATION', 'Hostile error');
			Object.defineProperty(err, 'issues', {
				enumerable: true,
				get() { throw new Error('getter boom'); }
			});
			throw err;
		}));

		server.handleRpc(ws, encodeBinaryRpcFrame({ rpc: 'media/inspect', id: 'bin-1' }), platform);
		await vi.waitFor(() => expect(platform.sent.find(frame => frame.event === 'bin-1')).toBeTruthy());
		expect(platform.sent.find(frame => frame.event === 'bin-1').data).toMatchObject({
			ok: false,
			code: 'VALIDATION',
			error: 'Invalid binary input',
			issues
		});

		server.handleRpc(ws, encodeBinaryRpcFrame({ rpc: 'media/hostile', id: 'bin-2' }), platform);
		await vi.waitFor(() => expect(platform.sent.find(frame => frame.event === 'bin-2')).toBeTruthy());
		const hostileReply = platform.sent.find(frame => frame.event === 'bin-2').data;
		expect(hostileReply).toMatchObject({ ok: false, code: 'VALIDATION', error: 'Hostile error' });
		expect(hostileReply.issues).toBeUndefined();
	});

	it('preserves LiveError.issues on upload handler errors and upload middleware failure envelopes', async () => {
		const issues = [{ path: ['file'], message: 'Unsupported MIME type' }];
		server.__register('media/upload', server.live.upload(async () => {
			const err = new server.LiveError('VALIDATION', 'Upload rejected');
			err.issues = issues;
			throw err;
		}));

		server.handleRpc(ws, encodeUploadChunk('media/upload', 0, 4, true), platform);
		await vi.waitFor(() => {
			expect(platform.sent.find(frame => frame.topic === '__upload' && typeof frame.data?.ok === 'boolean')).toBeTruthy();
		});
		expect(platform.sent.find(frame => frame.topic === '__upload' && typeof frame.data?.ok === 'boolean').data).toMatchObject({
			ok: false,
			code: 'VALIDATION',
			error: 'Upload rejected',
			issues
		});

		platform.sent.length = 0;
		const mwIssues = [{ path: ['quota'], message: 'Plan limit reached' }];
		server.live.middleware(async () => ({
			ok: false,
			code: 'VALIDATION',
			error: 'Middleware refused upload',
			issues: mwIssues
		}));
		server.handleRpc(ws, encodeUploadChunk('media/upload', 0, 4, true), platform);
		await vi.waitFor(() => {
			expect(platform.sent.find(frame => frame.topic === '__upload' && typeof frame.data?.ok === 'boolean')).toBeTruthy();
		});
		expect(platform.sent.find(frame => frame.topic === '__upload' && typeof frame.data?.ok === 'boolean').data).toMatchObject({
			ok: false,
			code: 'VALIDATION',
			error: 'Middleware refused upload',
			issues: mwIssues
		});
	});

	it('preserves LiveError.issues on both wire reply and handler abortSignal when upload reauthEvery fails', async () => {
		const issues = [{ path: ['session'], message: 'Scope expired' }];
		let checks = 0;
		let abortReason = null;
		server.__registerGuard('media', server.guard(async () => {
			if (++checks > 1) {
				const err = new server.LiveError('VALIDATION', 'Reauth rejected');
				err.issues = issues;
				throw err;
			}
		}));
		server.__register('media/reauth', server.live.upload(async (ctx) => {
			ctx.abortSignal.addEventListener('abort', () => {
				abortReason = ctx.abortSignal.reason;
			});
			for await (const _chunk of ctx.stream) {
				// consume until reauth fails
			}
			return 'ok';
		}, { reauthEvery: 1 }));

		server.handleRpc(ws, encodeUploadChunk('media/reauth', 0, 0, false), platform);
		await flush();
		server.handleRpc(ws, encodeUploadChunk('media/reauth', 1, 2, true), platform);

		await vi.waitFor(() => {
			expect(platform.sent.find(frame => frame.topic === '__upload' && typeof frame.data?.ok === 'boolean')).toBeTruthy();
		});

		expect(platform.sent.find(frame => frame.topic === '__upload' && typeof frame.data?.ok === 'boolean').data).toMatchObject({
			ok: false,
			code: 'VALIDATION',
			error: 'Reauth rejected',
			issues
		});
		expect(abortReason).toBeInstanceOf(server.LiveError);
		expect(abortReason.issues).toEqual(issues);
	});

	it('preserves LiveError.issues on oversized batch beforeExecute failure and direct call middleware refusal', async () => {
		const batchIssues = [{ path: ['batch'], message: 'Too many operations' }];
		const oversized = Array.from({ length: 65 }, (_, i) => ({ rpc: 'items/ping', id: `b-${i}`, args: [] }));
		server.handleRpc(ws, toArrayBuffer({ batch: oversized }), platform, {
			beforeExecute() {
				const err = new server.LiveError('VALIDATION', 'Batch denied');
				err.issues = batchIssues;
				throw err;
			}
		});
		await vi.waitFor(() => expect(platform.sent.find(frame => frame.event === '__batch')).toBeTruthy());
		expect(platform.sent.find(frame => frame.event === '__batch').data).toMatchObject({
			ok: false,
			batchRejected: true,
			code: 'VALIDATION',
			error: 'Batch denied',
			issues: batchIssues
		});

		const directIssues = [{ path: ['filter'], message: 'Disallowed filter' }];
		server.live.middleware(async () => ({
			ok: false,
			code: 'VALIDATION',
			error: 'Direct call refused',
			issues: directIssues
		}));
		const stream = server.live.stream('items-direct', async () => []);
		server.__register('items/direct', stream);
		const directErr = await server.__directCall('items/direct', [], platform, { user: { id: 'u1' } }).catch(err => err);
		expect(directErr).toBeInstanceOf(server.LiveError);
		expect(directErr.code).toBe('VALIDATION');
		expect(directErr.issues).toEqual(directIssues);
	});

	it('RpcError validates and freezes protocol metadata and ignores hostile or malformed descriptors', () => {
		const issues = [{ path: ['title'], message: 'Too long' }];
		const valErr = new RpcError('VALIDATION', 'Invalid', {
			issues,
			protocol: {
				code: 'PROTOCOL_MISMATCH',
				reason: 'too-old',
				server: { current: 3, minimum: 2 },
				client: 1,
				action: 'reject'
			}
		});
		expect(valErr.issues).toEqual(issues);
		expect(valErr.protocol).toBeUndefined();

		const clientZero = new RpcError('PROTOCOL_MISMATCH', 'Too old', {
			protocol: {
				code: 'PROTOCOL_MISMATCH',
				reason: 'too-old',
				server: { current: 5, minimum: 1 },
				client: 0,
				action: 'reject',
				extra: 'ignored'
			}
		});
		expect(clientZero.protocol).toEqual({
			code: 'PROTOCOL_MISMATCH',
			reason: 'too-old',
			server: { current: 5, minimum: 1 },
			client: 0,
			action: 'reject'
		});
		expect(Object.isFrozen(clientZero.protocol)).toBe(true);
		expect(Object.isFrozen(clientZero.protocol.server)).toBe(true);

		const clientNull = new RpcError('PROTOCOL_MISMATCH', 'Missing', {
			protocol: {
				reason: 'missing',
				server: { current: 5, minimum: 3 },
				client: null
			}
		});
		expect(clientNull.protocol).toEqual({
			code: 'PROTOCOL_MISMATCH',
			reason: 'missing',
			server: { current: 5, minimum: 3 },
			client: null
		});

		const invertedRange = new RpcError('PROTOCOL_MISMATCH', 'Bad range', {
			protocol: {
				code: 'PROTOCOL_MISMATCH',
				reason: 'too-old',
				server: { current: 1, minimum: 5 },
				client: 0
			}
		});
		expect(invertedRange.protocol).toBeUndefined();

		const wrongCode = new RpcError('PROTOCOL_MISMATCH', 'Wrong code', {
			protocol: {
				code: 'OTHER',
				reason: 'too-old',
				server: { current: 5, minimum: 2 },
				client: 1
			}
		});
		expect(wrongCode.protocol).toBeUndefined();

		const badAction = new RpcError('PROTOCOL_MISMATCH', 'Bad action', {
			protocol: {
				code: 'PROTOCOL_MISMATCH',
				reason: 'too-old',
				server: { current: 5, minimum: 2 },
				client: 1,
				action: 'drop'
			}
		});
		expect(badAction.protocol).toBeUndefined();

		const nonArrayIssues = new RpcError('VALIDATION', 'Bad issues', {
			issues: { path: ['a'], message: 'not an array' }
		});
		expect(nonArrayIssues.issues).toBeUndefined();

		const inherited = Object.create({
			issues: [{ path: ['proto'], message: 'inherited' }],
			protocol: {
				code: 'PROTOCOL_MISMATCH',
				reason: 'too-old',
				server: { current: 5, minimum: 2 },
				client: 1
			}
		});
		const fromInherited = new RpcError('PROTOCOL_MISMATCH', 'Inherited', inherited);
		expect(fromInherited.issues).toBeUndefined();
		expect(fromInherited.protocol).toBeUndefined();

		let getterCalls = 0;
		const throwingMeta = {};
		Object.defineProperty(throwingMeta, 'issues', {
			enumerable: true,
			get() { getterCalls++; throw new Error('boom'); }
		});
		Object.defineProperty(throwingMeta, 'protocol', {
			enumerable: true,
			get() { getterCalls++; throw new Error('boom'); }
		});
		const fromThrowing = new RpcError('PROTOCOL_MISMATCH', 'Throwing', throwingMeta);
		expect(fromThrowing.issues).toBeUndefined();
		expect(fromThrowing.protocol).toBeUndefined();
		expect(getterCalls).toBe(0);

		const mutatingProto = {
			server: { current: 5, minimum: 2 },
			client: 1
		};
		Object.defineProperty(mutatingProto, 'reason', {
			enumerable: true,
			get() { getterCalls++; return 'too-old'; }
		});
		const fromMutating = new RpcError('PROTOCOL_MISMATCH', 'Getter proto', { protocol: mutatingProto });
		expect(fromMutating.protocol).toBeUndefined();
		expect(getterCalls).toBe(0);
	});
});
