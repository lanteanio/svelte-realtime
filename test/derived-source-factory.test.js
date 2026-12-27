import { afterEach, describe, expect, it, vi } from 'vitest';
import { live } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';

let env;
afterEach(() => { env?.cleanup(); env = null; vi.restoreAllMocks(); });

describe('dynamic derived source factories', () => {
	it('refuses an async source factory when the stream is declared', () => {
		expect(() => live.derived(async (name) => ['source:' + name], async () => 1))
			.toThrow(/live\.derived: sources must be a synchronous function/);
	});

	it.each([
		['resolves', (name) => Promise.resolve(['source:' + name])],
		['rejects', () => Promise.reject(new Error('source lookup failed'))]
	])('fails only the subscribing visitor when a plain source factory %s a promise', async (_, sourceFactory) => {
		const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
		env = createTestEnv();
		env.register('stats', {
			personal: live.derived((name) => name === 'bad' ? sourceFactory(name) : ['source:' + name],
				async (_ctx, name) => name)
		});
		const bad = env.connect({ id: 'bad' }).subscribe('stats/personal', 'bad');
		const good = env.connect({ id: 'good' }).subscribe('stats/personal', 'good');
		await vi.waitFor(() => expect(bad.error).toMatchObject({ code: 'INTERNAL_ERROR' }));
		await good.waitFor((value) => value === 'good');
		expect(bad.events).toEqual([]);
		expect(good.error).toBeNull();
		env.platform.publish('source:good', 'changed', null);
		await vi.waitFor(() => expect(good.events.map((event) => event.data)).toEqual(['good']));
		expect(reported.mock.calls.flat().map(String).join(' ')).toContain('source factory returned a promise');
	});
});
