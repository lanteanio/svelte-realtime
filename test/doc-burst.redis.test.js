import { once } from 'node:events';
import { expect, it } from 'vitest';
import { call, decode, start } from './helpers/document-servers.js';

// Two processes, each with its own server, client and Redis connections.
const url = process.env.REDIS_URL;

const entries = (prefix, count) => Object.fromEntries(Array.from({ length: count }, (_, i) => [prefix + i, i]));

for (const storage of ['persist', 'store']) for (const binary of [true, false]) {
	it.skipIf(!url)(`keeps every edit of bursts on two workers with ${storage} and ${binary ? 'binary' : 'JSON'} frames`, async () => {
		const options = { storage, binary, document: { maxDocumentBytes: 524288, debounceWait: 50 } };
		const a = await start(options);
		const b = await start(options, a.name);
		const expected = {};
		for (const count of [100, 1000]) {
			const prefixes = ['a', 'b'].map(id => id + count + ':');
			const before = storage === 'store' ? (await call(a.worker, 'state')).traffic : null;
			await Promise.all([a, b].map(({ worker }, i) => call(worker, 'burst', { prefix: prefixes[i], count })));
			for (const prefix of prefixes) Object.assign(expected, entries(prefix, count));
			const size = Object.keys(expected).length;
			for (const { worker } of [a, b]) {
				const state = await call(worker, 'settled', { count: size });
				// The first mount is still the only one: no replica was replaced.
				expect(state).toMatchObject({ keys: size, lastRefusal: null, mounts: 1 });
				// The coordinator postpones a snapshot while edits are still being relayed.
				expect(state.errors.filter(code => code !== 'CRDT_RELAY_PENDING')).toEqual([]);
				expect(decode(state.server)).toEqual(expected);
			}
			if (before) {
				// One commit carries the edits that waited for the one before it.
				const { commits, conflicts } = (await call(a.worker, 'state')).traffic;
				expect(commits + conflicts - before.commits - before.conflicts).toBeLessThan(count);
			}
		}
		await call(a.worker, 'set', { key: 'late', value: true });
		expected.late = true;
		expect(decode((await call(b.worker, 'settled', { count: Object.keys(expected).length })).server)).toEqual(expected);
		await expect.poll(async () => decode(...await call(b.worker, 'stored')), { timeout: 10000, interval: 100 }).toEqual(expected);
	}, 120000);

	if (binary) it.skipIf(!url)(`keeps edits whose last mount leaves at once and serves them to a restarted worker with ${storage}`, async () => {
		const options = { storage, document: { maxDocumentBytes: 524288, debounceWait: 60000 } };
		const a = await start(options);
		await call(a.worker, 'burst', { prefix: 'a', count: 1000 });
		await call(a.worker, 'unmount');
		await expect.poll(async () => Object.keys(decode(...await call(a.worker, 'stored'))).length, { timeout: 10000, interval: 100 }).toBe(1000);
		// The process ends without a shutdown, then a new one takes its place.
		const gone = once(a.worker, 'exit');
		a.worker.kill('SIGKILL');
		await gone;
		const b = await start(options, a.name);
		const state = await call(b.worker, 'settled', { count: 1000 });
		expect(decode(state.server)).toEqual(entries('a', 1000));
		expect(state).toMatchObject({ lastRefusal: null, mounts: 1 });
	}, 120000);
}

it.skipIf(!url).each(['persist', 'store'])('brings back edits refused by the call limits behind a slow guard with %s', async storage => {
	const a = await start({ storage, guardMs: 5, document: { maxDocumentBytes: 524288, debounceWait: 50 } });
	await call(a.worker, 'burst', { prefix: 'a', count: 1000 });
	await expect.poll(async () => Object.keys(decode((await call(a.worker, 'settled', { count: 1000 })).server)).length, { timeout: 20000, interval: 100 }).toBe(1000);
	expect(await call(a.worker, 'settled', { count: 1000 })).toMatchObject({ keys: 1000, degraded: false, lastRefusal: null, mounts: 1 });
	await expect.poll(async () => decode(...await call(a.worker, 'stored')), { timeout: 10000, interval: 100 }).toEqual(entries('a', 1000));
}, 120000);

it.skipIf(!url)('refuses one of two edits that only fit separately and lets its writer continue', async () => {
	const options = { storage: 'store', document: { maxDocumentBytes: 160 } };
	const a = await start(options);
	const b = await start(options, a.name);
	await Promise.all([a, b].map(({ worker }, i) => call(worker, 'set', { key: 'ab'[i], value: 'x'.repeat(92) })));
	// Whoever commits second is refused and reads the other's edit.
	const states = await Promise.all([a, b].map(async ({ worker }) => {
		await call(worker, 'settled', { count: 1 });
		await expect.poll(async () => Object.keys(decode(...await call(worker, 'stored'))).length).toBe(1);
		return worker;
	}));
	const read = async () => Promise.all(states.map(worker => call(worker, 'settled', { count: 1 })));
	await expect.poll(async () => (await read()).filter(state => state.lastRefusal === 'DOCUMENT_TOO_LARGE' && state.keys === 1).length, { timeout: 10000 }).toBe(1);
	const settled = await read();
	const winner = settled.findIndex(state => state.lastRefusal === null);
	const kept = { ['ab'[winner]]: 'x'.repeat(92) };
	for (const [i, state] of settled.entries()) {
		expect(decode(state.server)).toEqual(kept);
		expect(state.mounts).toBe(i === winner ? 1 : 2);
	}
	await call(states[1 - winner], 'set', { key: 'n', value: 1 });
	for (const worker of states) {
		expect(decode((await call(worker, 'settled', { count: 2 })).server)).toEqual({ ...kept, n: 1 });
	}
}, 120000);
