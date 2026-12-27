// A cron job and an effect are not routes. live.deprecate() and live.public()
// return the job itself, so the build registers such an export as an RPC when
// it cannot see what the value is. The server gives it no route.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { __register, _unregisterForTest, live, realtime } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';

let env;
let warn;

beforeEach(() => {
	env = createTestEnv();
	realtime({ maskNotFound: false });
	warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
	env.cleanup();
	realtime({ maskNotFound: true });
	warn.mockRestore();
});

const cron = (run) => live.cron('0 3 * * *', 'cleanup', run);
const effect = (run) => live.effect(['orders'], run);

describe('a job exported a second time', () => {
	it.each([
		['live.deprecate(cron)', cron, (job) => live.deprecate(job, { use: 'nightly' })],
		['live.public(cron)', cron, (job) => live.public(job)],
		['live.deprecate(effect)', effect, (job) => live.deprecate(job)],
		['live.public(effect)', effect, (job) => live.public(job)],
		['live.public(live.deprecate(cron))', cron, (job) => live.public(live.deprecate(job))]
	])('is not a route: %s', async (_, declare, again) => {
		const run = vi.fn(async () => 'swept');
		__register('jobs/old', again(declare(run)));
		try {
			const user = env.connect({ id: 'u' });
			await expect(user.call('jobs/old', 'from the caller')).rejects.toMatchObject({ code: 'NOT_FOUND' });
			expect(run).not.toHaveBeenCalled();
		} finally { _unregisterForTest('jobs/old'); }
	});

	it('names the export once in development', () => {
		const old = live.deprecate(cron(async () => 'swept'));
		try {
			__register('jobs/named', old);
			__register('jobs/named', old);
			expect(warn.mock.calls.map(([text]) => String(text)).filter((text) => text.includes('"jobs/named" exports a cron job'))).toHaveLength(1);
		} finally { _unregisterForTest('jobs/named'); }
	});

	it.each([
		['cron', cron],
		['effect', effect]
	])('is not a route when the first call loads the module: %s', async (_, declare) => {
		const run = vi.fn(async () => 'swept');
		const old = live.deprecate(declare(run));
		const loader = async () => old;
		loader.__lazy = true;
		__register('late/old', loader, 'late');
		try {
			const user = env.connect({ id: 'u' });
			for (let i = 0; i < 2; i++) await expect(user.call('late/old')).rejects.toMatchObject({ code: 'NOT_FOUND' });
			expect(run).not.toHaveBeenCalled();
		} finally { _unregisterForTest('late/old'); }
	});

	it('stays callable through live(job), also when that export is deprecated', async () => {
		const run = vi.fn(async (_ctx, word) => 'swept ' + word);
		const nightly = cron(run);
		env.register('jobs', { now: live(nightly), old: live.deprecate(live(nightly)) });
		const user = env.connect({ id: 'u' });
		expect(await user.call('jobs/now', 'once')).toBe('swept once');
		expect(await user.call('jobs/old', 'twice')).toBe('swept twice');
		expect(run).toHaveBeenCalledTimes(2);
	});

	it.each([
		['cron', cron],
		['effect', effect]
	])('makes only the volatile export callable (%s)', async (_, declare) => {
		const calls = [];
		const job = declare(async (_ctx, word) => { calls.push(word); return word; });
		const now = live.volatile(job);
		expect(now.__volatileRpc).toBe(true);
		__register('jobs/now', now);
		__register('other/open', live.public(job));
		__register('other/old', live.deprecate(job));
		try {
			const user = env.connect({ id: 'u' });
			for (const name of ['open', 'old']) {
				await expect(user.call('other/' + name, name)).rejects.toMatchObject({ code: 'NOT_FOUND' });
			}
			await expect(user.call('jobs/now', 'run')).resolves.toBe('run');
			expect(calls).toEqual(['run']);
			expect(job.__isLive).toBeUndefined();
			expect(job.__volatileRpc).toBeUndefined();
		} finally {
			for (const path of ['jobs/now', 'other/open', 'other/old']) _unregisterForTest(path);
		}
	});

	it('leaves the job itself as it was', () => {
		const nightly = cron(async () => 'swept');
		const old = live.deprecate(nightly, { use: 'nightly' });
		expect(old).toBe(nightly);
		expect(old.__isCron).toBe(true);
		expect(old.__deprecated).toEqual({ use: 'nightly' });
	});
});
