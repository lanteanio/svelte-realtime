import { describe, expect, it, vi } from 'vitest';
import { __register, createMessage, handleRpc, live } from '../src/server.js';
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

	const deep = (levels) => {
		let value = { leaf: true };
		for (let i = 1; i < levels; i++) value = { value };
		return value;
	};
	const bytes = (value) => new TextEncoder().encode(JSON.stringify(value)).buffer;

	it('limits by a number given as text, and by the default when none is given', () => {
		__register('depth/text', live(async () => 'ok'));
		const call = (levels, maxEnvelopeDepth) => handleRpc(mockWs({ id: 'alice' }), bytes({ rpc: 'depth/text', id: '1', args: [deep(levels)] }), mockPlatform(), Object.freeze({ maxEnvelopeDepth }));
		// The envelope and its args are two levels.
		expect([call(8, '10'), call(9, '10'), call(8, 10), call(9, 10)]).toEqual([true, false, true, false]);
		for (const none of [undefined, null, NaN, 0, '', false]) expect([call(62, none), call(63, none)]).toEqual([true, false]);
		expect(call(500, Infinity)).toBe(true);
	});

	it('keeps the other options when the depth is given as text', async () => {
		__register('depth/options', live(async () => 'ok'));
		const seen = [];
		class Options { maxEnvelopeDepth = '10'; beforeExecute(_ws, path) { seen.push(path); } }
		handleRpc(mockWs({ id: 'alice' }), bytes({ rpc: 'depth/options', id: '1', args: [] }), mockPlatform(), new Options());
		await vi.waitFor(() => expect(seen).toEqual(['depth/options']));
	});

	it('limits custom JSON messages by a number given as text', () => {
		const seen = [];
		const hook = createMessage({ maxJsonDepth: '3', onJsonMessage: (_ws, msg) => { seen.push(msg); }, onUnhandled: () => { seen.push('unhandled'); } });
		for (const levels of [3, 4]) hook(mockWs({ id: 'alice' }), { data: bytes(deep(levels)), platform: mockPlatform() });
		expect(seen).toEqual([deep(3), 'unhandled']);
	});

	it.each([undefined, null, NaN, 0, '', false])('limits custom JSON messages to 64 levels with %j', (maxJsonDepth) => {
		const seen = [];
		const hook = createMessage({ maxJsonDepth, onJsonMessage: () => { seen.push('json'); }, onUnhandled: () => { seen.push('unhandled'); } });
		for (const levels of [64, 65]) hook(mockWs({ id: 'alice' }), { data: bytes(deep(levels)), platform: mockPlatform() });
		expect(seen).toEqual(['json', 'unhandled']);
	});

	const form = 'must be a number of levels above 0, such as 64, or Infinity, got ';

	it.each(['deep', '64 levels', {}, [1, 2]])('refuses a depth for handleRpc that limits nothing: %j', (depth) => {
		expect(() => handleRpc(mockWs({ id: 'alice' }), bytes({ rpc: 'a/b', id: '1' }), mockPlatform(), { maxEnvelopeDepth: depth })).toThrow('handleRpc: maxEnvelopeDepth ' + form);
	});

	it('goes on refusing messages for a negative depth, without a throw', () => {
		__register('depth/negative', live(async () => 'ok'));
		expect(handleRpc(mockWs({ id: 'alice' }), bytes({ rpc: 'depth/negative', id: '1', args: [] }), mockPlatform(), { maxEnvelopeDepth: -1 })).toBe(false);
	});

	it.each(['deep', '64 levels', {}, [1, 2]])('refuses a depth for createMessage that limits nothing: %j', (depth) => {
		expect(() => createMessage({ maxJsonDepth: depth })).toThrow('createMessage: maxJsonDepth ' + form);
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
