import { afterEach, describe, expect, it } from 'vitest';
import { live } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';
import { isStaleRow } from '../src/shared/merge.js';
import { _extractStreamOptions } from '../src/vite/extract-options.js';

// A crud stream's rowVersion names the row field that orders writes to one
// row; rows that are not newer than the one held are dropped.

let env;
afterEach(() => { env?.cleanup(); env = undefined; });

describe('crud rowVersion', () => {
	it('is validated where the stream is declared', () => {
		const load = async () => [];
		expect(() => live.stream('rv-bad', load, { rowVersion: '' })).toThrow(/rowVersion must be the name of a row field/);
		expect(() => live.stream('rv-bad', load, { rowVersion: 3 })).toThrow(/rowVersion must be the name of a row field/);
		expect(() => live.stream('rv-bad', load, { merge: 'set', rowVersion: 'rev' })).toThrow(/merge: 'crud' stream/);
		expect(live.stream('rv-ok', load, { rowVersion: 'rev' }).__streamOptions).toMatchObject({ merge: 'crud', key: 'id', rowVersion: 'rev' });
	});

	it('reaches subscribers, whose rows keep the newest version whatever the arrival order', async () => {
		env = createTestEnv();
		env.register('rv', { counter: live.stream('rv-counter', async () => [{ id: 'alpha', rev: 0, value: 0 }], { rowVersion: 'rev' }) });
		const client = env.connect({ id: 'u1' });
		const stream = client.subscribe('rv/counter');
		await stream.waitFor((value) => Array.isArray(value) && value.length === 1);
		env.platform.publish('rv-counter', 'updated', { id: 'alpha', rev: 2, value: 2 });
		env.platform.publish('rv-counter', 'updated', { id: 'alpha', rev: 1, value: 1 });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(stream.value).toEqual([{ id: 'alpha', rev: 2, value: 2 }]);
	});

	it('orders a BIGINT column that the driver returns as text', async () => {
		env = createTestEnv();
		env.register('rv', { rows: live.stream('rv-text', async () => [{ id: 'a', rev: '250', title: 'old' }], { rowVersion: 'rev' }) });
		const stream = env.connect({ id: 'u1' }).subscribe('rv/rows');
		await stream.waitFor((value) => Array.isArray(value) && value.length === 1);
		env.platform.publish('rv-text', 'updated', { id: 'a', rev: '1235', title: 'new' });
		env.platform.publish('rv-text', 'updated', { id: 'a', rev: '999', title: 'late' });
		env.platform.publish('rv-text', 'deleted', { id: 'a', rev: '999' });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(stream.value).toEqual([{ id: 'a', rev: '1235', title: 'new' }]);
	});

	it.each([
		// incoming, held, whether the incoming row is dropped
		['1235', '250', false], ['10', '9', false], ['10000', '9999', false], ['9', '10', true], ['10', '10', true],
		[43, '42', false], [41, '42', true], ['42', 41, false], ['007', '7', true],
		['9007199254740993', '9007199254740992', false], ['10007199254740993', '9007199254740992', false],
		[2 ** 53, '1', false], [1, '2 ', false], ['0010', '0009', false], ['0009', '0010', true],
		['10.5', '9.5', true], ['-8', '-9', true], ['', '1', true],
		['2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z', false], [NaN, 1, false], [2, 1, false], [1, 2, true], [null, '1', false]
	])('compares %j with the held %j', (rev, held, stale) => {
		expect(isStaleRow('rev', { rev }, { rev: held })).toBe(stale);
	});

	it('keeps the order of texts of one length', () => {
		const signs = '0123456789ABCDEFGHJKMNPQRSTVWXYZ-:.';
		for (let i = 0; i < 20000; i++) {
			const length = 1 + i % 26, base = i % 2 ? 10 : signs.length;
			const text = () => Array.from({ length }, () => signs[Math.floor(Math.random() * base)]).join('');
			const a = text(), b = text();
			if (isStaleRow('rev', { rev: a }, { rev: b }) !== a <= b) throw new Error(`${a} against ${b}`);
		}
	});

	it('is carried into the generated client options', () => {
		const source = "export const counter = live.stream('counter', load, { merge: 'crud', key: 'id', rowVersion: 'rev' });";
		expect(_extractStreamOptions(source, 'counter')).toMatchObject({ merge: 'crud', key: 'id', rowVersion: 'rev' });
	});
});
