// The last edit of somebody who leaves while another server has the lease of
// the document store. Every server is a process of its own, Redis connects them.
import { setTimeout as sleep } from 'node:timers/promises';
import Redis from 'ioredis';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { adapterNewerThan } from './helpers/adapter-features.js';
import { call, decode, start, stop } from './helpers/document-servers.js';

const url = process.env.REDIS_URL;
// An adapter up to this one asks for the lease again after debounceMaxWait.
const asksSoon = adapterNewerThan('0.6.0-next.99');
const leaseMs = 1500;
let redis;

beforeEach(() => { if (url) redis = new Redis(url); });
afterEach(() => { redis?.disconnect(); });

const options = (debounceMaxWait, more) => ({ leaseMs, document: { debounceWait: 50, debounceMaxWait }, ...more });
const stored = async name => Object.keys(decode(await redis.getBuffer(name + ':snapshot:board') ?? [0, 0])).sort();
/** What a server leaves behind that was killed while it had the lease. */
const leaveLease = (name, ms) => redis.set(name + ':crdt:persist:board', 'a killed server', 'PX', ms);

/** Somebody opens the document, edits it and leaves again. */
async function visit(worker, key) {
	await call(worker, 'set', { key, value: 1 });
	await call(worker, 'unmount');
}

it.skipIf(!url)('keeps the last edit in memory while the lease is taken and stores it at the pace of the installed adapter', async () => {
	const { name, worker } = await start(options(asksSoon ? 60000 : 2500));
	await leaveLease(name, 2000);
	await visit(worker, 'last');
	await sleep(1000);
	expect(await call(worker, 'state')).toMatchObject({ loaded: true, errors: [], traffic: { stores: 0 } });
	await expect.poll(() => stored(name), { timeout: 4000 }).toEqual(['last']);
	await expect.poll(async () => (await call(worker, 'state')).loaded).toBe(false);
	expect(await call(worker, 'state')).toMatchObject({ errors: [], traffic: { stores: 1 } });
}, 30000);

it.skipIf(!url || !asksSoon)('calls a slow store once and unloads the document after it', async () => {
	const { name, worker } = await start(options(60000, { storeMs: 3500 }));
	await leaveLease(name, 1000);
	await visit(worker, 'last');
	await expect.poll(async () => (await call(worker, 'state')).loaded, { timeout: 10000 }).toBe(false);
	expect(await stored(name)).toEqual(['last']);
	expect(await call(worker, 'state')).toMatchObject({ errors: [], traffic: { stores: 1 } });
}, 30000);

it.skipIf(!url)('gives the waiting edit to a visitor who comes back', async () => {
	const { name, worker } = await start(options(60000));
	await leaveLease(name, 1000);
	await visit(worker, 'last');
	await call(worker, 'remount');
	expect(await call(worker, 'state')).toMatchObject({ keys: 1, errors: [] });
}, 30000);

it.skipIf(!url).each([2, 6])('stores the edits of %i servers that all lose their visitor', async count => {
	const settings = options(asksSoon ? 60000 : 1000);
	const first = await start(settings);
	const servers = [first, ...await Promise.all(Array.from({ length: count - 1 }, () => start(settings, first.name)))];
	const keys = servers.map((_, i) => 'from ' + i);
	await Promise.all(servers.map(async ({ worker }, i) => {
		await sleep(i * 30);
		await visit(worker, keys[i]);
	}));
	await expect.poll(() => stored(first.name), { timeout: 20000 }).toEqual(keys);
	await expect.poll(async () => (await Promise.all(servers.map(({ worker }) => call(worker, 'state')))).filter(state => state.loaded).length, { timeout: 20000 }).toBe(0);
	for (const { worker } of servers) expect((await call(worker, 'state')).errors).toEqual([]);
}, 90000);

it.skipIf(!url)('keeps every last edit while the servers are replaced one after the other', async () => {
	const settings = options(60000, { storeMs: 200 });
	let current = await start(settings);
	const { name } = current;
	const keys = [];
	for (let i = 0; i < 4; i++) {
		keys.push('before stop ' + i);
		await call(current.worker, 'set', { key: keys[i], value: 1 });
		await call(current.worker, 'settled', { count: i + 1 });
		await call(current.worker, 'unmount');
		if (i === 2) await leaveLease(name, 1000);
		// The next server starts before the old one goes, or after a full stop.
		const early = i % 2 ? undefined : start(settings, name);
		const code = await stop(current.worker, 15000);
		expect(code).toBe(0);
		expect(await stored(name)).toEqual(keys);
		current = await (early ?? start(settings, name));
	}
}, 90000);
