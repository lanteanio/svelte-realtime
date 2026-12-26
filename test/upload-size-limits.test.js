import { afterEach, describe, expect, it } from 'vitest';
import { __register, createDeadLetterStore, live } from '../src/server.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/shared/runtime.js';
import { openTab, start, stopAll } from './helpers/example-app.js';

afterEach(() => { resetRuntimeEnv(); return stopAll(); });

const notSet = Number(undefined) * 1024 * 1024;
const bytesOf = async (ctx) => {
	let bytes = 0;
	for await (const chunk of ctx.stream) bytes += chunk.byteLength;
	return bytes;
};

describe('a size limit that would not limit anything', () => {
	it.each(['10MB', '', ' ', notSet, 0, -1, true, {}, [5], '0', '-1'])('is refused where it is declared: %j', (maxSize) => {
		const message = /maxSize must be a number of bytes above 0, such as 10 \* 1024 \* 1024, or Infinity, got /;
		expect(() => live.upload(async () => {}, { maxSize })).toThrow(message);
		expect(() => live.binary(async () => {}, { maxSize })).toThrow(message);
	});

	it('is named with the declaration and the value', () => {
		expect(() => live.upload(async () => {}, { maxSize: '10MB' })).toThrow('live.upload: maxSize must be a number of bytes above 0, such as 10 * 1024 * 1024, or Infinity, got "10MB"');
		expect(() => live.binary(async () => {}, { maxSize: notSet })).toThrow(/live\.binary: maxSize .* got NaN$/);
	});

	it.each(['4x', '', NaN, 0, -1, 1.5, true, {}])('is refused for the uploads of a connection: %j', (maxConcurrentPerSession) => {
		expect(() => live.upload(async () => {}, { maxConcurrentPerSession })).toThrow(/live\.upload: maxConcurrentPerSession must be a positive integer or Infinity/);
	});
});

it('limits real uploads and binary calls with every value it accepts', async () => {
	const limits = { one: 1, fraction: 0.3 * 1024, text: '1024', none: Infinity, missing: undefined, empty: null };
	for (const [name, maxSize] of Object.entries(limits)) {
		__register('up/' + name, live.public(live.upload(bytesOf, { maxSize, maxConcurrentPerSession: name === 'text' ? '2' : null })));
		__register('bin/' + name, live.public(live.binary(async (ctx, buffer) => buffer.byteLength, { maxSize })));
	}
	const tab = await openTab(await start(), 'u1');
	const both = (name, bytes) => Promise.all([tab.__upload('up/' + name)(new Uint8Array(bytes)), tab.__binaryRpc('bin/' + name)(new ArrayBuffer(bytes))]);
	const refused = async (name, bytes) => {
		await expect(tab.__upload('up/' + name)(new Uint8Array(bytes))).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
		await expect(tab.__binaryRpc('bin/' + name)(new ArrayBuffer(bytes))).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
	};
	expect(await both('one', 1)).toEqual([1, 1]);
	await refused('one', 2);
	expect(await both('fraction', 307)).toEqual([307, 307]);
	await refused('fraction', 308);
	expect(await both('text', 1024)).toEqual([1024, 1024]);
	await refused('text', 1025);
	for (const name of ['none', 'missing', 'empty']) expect(await both(name, 200_000)).toEqual([200_000, 200_000]);
});

it('keeps 100 MB for an upload and 10 MB for a binary call as defaults', () => {
	for (const options of [undefined, {}, { maxSize: null, maxConcurrentPerSession: null }]) {
		expect(live.upload(async () => {}, options).__uploadOptions).toMatchObject({ maxSize: 104857600, maxConcurrentPerSession: 4 });
		expect(live.binary(async () => {}, options).__maxBinarySize).toBeUndefined();
	}
	expect(live.upload(async () => {}, { maxConcurrentPerSession: Infinity }).__uploadOptions.maxConcurrentPerSession).toBe(Infinity);
});

describe('the limits of the dead-letter store', () => {
	const event = { webhookId: 'w', topic: 't', event: 'e', data: 1, attempts: 1, error: 'x' };

	it.each(['3600000', NaN, 0.5, -1, true])('refuse a lifetime that would never apply: %j', (ttlMs) => {
		expect(() => createDeadLetterStore({ ttlMs })).toThrow(/dead-letter: ttlMs must be a whole number of milliseconds/);
	});

	it.each(['10', NaN, 0, -1, 1.5, Infinity])('refuse a count that would never apply: %j', (max) => {
		expect(() => createDeadLetterStore({ max })).toThrow(/dead-letter: max must be a positive integer/);
	});

	it.each([[3600000, 0], [0, 1], [Infinity, 1], [null, 1], [undefined, 1]])('keep an event for a lifetime of %j as before', (ttlMs, left) => {
		let now = 1000;
		setRuntimeEnv({ clock: { now: () => now, wallEpoch: () => now } });
		const store = createDeadLetterStore({ ttlMs, max: null });
		store.add({ ...event, failedAt: now });
		now += 7200000;
		expect(store.count()).toBe(left);
	});
});
