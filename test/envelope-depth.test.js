import { describe, expect, it, vi } from 'vitest';
import { __register, handleRpc, live } from '../src/server.js';
import { exceedsEnvelopeDepth } from '../src/server/validate.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';

describe('RPC envelope depth', () => {
	it.each([2, 64, 256, 257, 12000])('counts args at wire depth 2 with a limit of %i', max => {
		let child = 1;
		for (let i = 2; i < max; i++) child = i % 2 ? [child] : { child };
		const args = [null, 'tag', child];
		const message = { rpc: 'tasks/add', args };
		expect(exceedsEnvelopeDepth(message, max)).toBe(false);
		expect(exceedsEnvelopeDepth(args, max, 2)).toBe(false);
		args[2] = { child };
		expect(exceedsEnvelopeDepth(message, max)).toBe(true);
		expect(exceedsEnvelopeDepth(args, max, 2)).toBe(true);
	});

	it('counts only own enumerable string fields and treats decoded bytes as a single container', () => {
		const value = Object.create({ inherited: { child: {} } });
		Object.defineProperty(value, 'hidden', { value: { child: {} } });
		value[Symbol('extra')] = { child: {} };
		value.hasOwnProperty = null;
		value.bytes = Object.assign(new Uint8Array([0, 1, 2]), { extra: {} });
		expect(exceedsEnvelopeDepth(value, 1)).toBe(true);
		expect(exceedsEnvelopeDepth(value, 2)).toBe(false);
		value.own = { child: {} };
		expect(exceedsEnvelopeDepth(value, 2)).toBe(true);
	});

	it('checks a UTF-8 binary header at the same depth as JSON and retains its asynchronous payload', async () => {
		const ws = mockWs({ id: 'alice' });
		const platform = mockPlatform();
		const rpc = 'tasks/attach';
		const title = 'R?sum? ?';
		const header = new TextEncoder().encode(JSON.stringify({ rpc, id: 'attachment', args: [{ title }] }));
		const body = Uint8Array.of(0, 1, 0x80, 0xff);
		const frame = new Uint8Array(3 + header.length + body.length);
		new DataView(frame.buffer).setUint16(1, header.length);
		frame.set(header, 3);
		frame.set(body, 3 + header.length);
		const seen = [];
		__register(rpc, live.binary(async (_ctx, buffer, item) => {
			await Promise.resolve();
			seen.push({ item, buffer });
		}));
		expect(handleRpc(ws, frame.buffer, platform, { maxEnvelopeDepth: 2 })).toBe(false);
		expect(handleRpc(ws, frame.buffer, platform, { maxEnvelopeDepth: 3 })).toBe(true);
		// The adapter can recycle its receive buffer as soon as the callback returns.
		frame.fill(0);
		await vi.waitFor(() => expect(seen).toHaveLength(1));
		expect(seen[0].item).toEqual({ title });
		expect(seen[0].buffer).toBeInstanceOf(ArrayBuffer);
		expect(new Uint8Array(seen[0].buffer)).toEqual(body);
	});
});
