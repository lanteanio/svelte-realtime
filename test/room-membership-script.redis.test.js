import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ROOM_MEMBERSHIP, ROOM_LEASES } from '../src/server/room-membership-script.js';
import { _shareField } from '../src/server/room-instances.js';
import { applyLeases, applyMembership } from './helpers/room-redis.js';

const url = process.env.REDIS_URL;

// A small generator with a seed, so a failure can be run again.
function random(seed) {
	return (n) => {
		seed = (Math.imul(seed ^ (seed >>> 15), 2246822519) + 0x9e3779b9) >>> 0;
		return seed % n;
	};
}

describe.skipIf(!url)('the in-memory room scripts against real Redis', () => {
	let client, prefix;
	beforeAll(async () => {
		const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
		prefix = 'rt-script:' + randomUUID() + ':';
		client = createRedisClient({ url, autoShutdown: false });
		await client.redis.ping();
	});
	afterAll(async () => {
		const keys = await client.redis.keys(prefix + '*');
		if (keys.length) await client.redis.del(...keys);
		await client.quit();
	});

	it.each(['presence', 'owner', 'rooms'])('gives the same replies and leaves the same %s hash', async (kind) => {
		for (let seed = 1; seed <= 25; seed++) {
			const next = random(seed * 7919);
			const pick = (list) => list[next(list.length)];
			const key = prefix + kind + seed;
			const copy = new Map();
			const servers = ['s1', 's2', 's3'];
			const names = ['ann', 'bob', 'c:d', 'zoe\u00fc', '__proto__x'];
			const log = [];
			let lastErasure = 1;
			if (seed % 5 === 0) {
				// What an older version leaves behind.
				for (const [field, value] of kind === 'owner' ? [['o', 'bob'], ['q', '2'], ['n:bob', '1'], ['j:bob', '1'], ['n:ann', '1'], ['j:ann', '2']] : [['c:bob', '2'], [(kind === 'rooms' ? 'm:' : 'd:') + 'bob', '{}'], ['c:ann', '1']]) {
					copy.set(field, value);
					await client.redis.hset(key, field, value);
				}
			}
			for (let step = 0; step < 120; step++) {
				const roll = next(20);
				let args;
				if (roll < 13) {
					const name = pick(names);
					const id = pick(servers), former = pick(['', '', '', pick(servers)]);
					args = [kind, 'set', id, name, pick(kind === 'rooms' ? [0, 1, 1, 2, 3] : [0, 1, 1]), '{"n":' + step + '}',
						pick([step, step, Math.max(0, step - 1)]), former === id ? '' : former, pick(['', '', 1, lastErasure, lastErasure + 1, 9e15]), pick([1, 1, 0]), _shareField(name), pick([step, step + ',' + (step - 1) + ',' + (step - 2)]), pick(['', 9e15, 9e15, 9e15, 1]), pick(['no', 'maybe', 'yes'])];
				} else if (roll < 14) {
					const name = pick(names);
					args = [kind, 'purge', pick(servers), name, step, pick([1, 1, 0]), _shareField(name)];
				} else if (roll === 15 && kind === 'owner') args = [kind, 'transfer', pick(names), pick(names), pick(servers), pick([step, step - 1, step - 2]), pick([0, 0, 1])];
				else if (roll === 14) args = [kind, 'keep'];
				else if (roll === 16) {
					// What a forget store of another package deletes.
					const name = pick(names);
					const fields = kind === 'owner' ? ['n:' + name, 'j:' + name] : ['c:' + name, 'd:' + name];
					for (const field of fields) copy.delete(field);
					await client.redis.hdel(key, ...fields);
					log.push(['hdel', ...fields]);
					continue;
				} else {
					const dead = Object.fromEntries([pick(servers), pick([...servers, 'gone'])].map((id) => [id, 1]));
					const fields = [...copy.keys()];
					const counts = kind === 'owner' ? 'n:' : 'c:';
					args = [kind, 'reap', pick(servers), step, JSON.stringify(dead), pick([1, 1, 0]),
						...fields.filter((field) => field.startsWith(counts)).map((field) => _shareField(field.slice(2)) + field.slice(2)),
						...fields.filter((field) => field.startsWith('v:')).slice(0, 1)];
				}
				log.push(args);
				const real = await client.redis.eval(ROOM_MEMBERSHIP, 1, key, ...args);
				const [seconds, micros] = await client.redis.time();
				const now = Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
				if (real.length === 5) { const at = real.pop(); if (args[1] === 'purge') lastErasure = at; }
				const port = applyMembership(copy, args, now);
				if (port.reply.length === 5) port.reply.pop();
				const where = kind + ' seed ' + seed + ' step ' + step + ' ' + JSON.stringify(log.slice(-4));
				const stored = await client.redis.hgetall(key);
				// Both read a clock of their own, a moment apart.
				const near = (a, b) => { expect(Math.abs(a - b), where).toBeLessThan(5_000); };
				const versionOf = (reply) => Array.isArray(reply[0]) ? reply.map((row) => row.splice(3, 1, 0)[0]) : reply.splice(3, 1, reply[3] && 1);
				const [ours, theirs] = [port.reply, real].map((reply) => reply.length ? versionOf(reply) : []);
				ours.forEach((version, i) => near(version, theirs[i]));
				expect(port.reply, where).toEqual(real);
				const plain = (hash) => Object.fromEntries(Object.entries(hash).map(([field, value]) => [field, /^(?:@|x|e|v:.*)$/.test(field) ? JSON.parse(value) : field === '#' ? '#' : value]));
				const [mine, its] = [plain(Object.fromEntries(copy)), plain(stored)];
				for (const [digest, at] of Object.entries(mine.x ?? {})) { near(at, its.x?.[digest]); mine.x[digest] = its.x[digest]; }
				for (const [server, change] of Object.entries(mine.e ?? {})) { near(change[2], its.e?.[server]?.[2]); change[2] = its.e[server][2]; }
				expect(mine, where).toEqual(its);
				for (const field of ['#', 'x', 'e']) if (field in stored) copy.set(field, stored[field]);
				if (port.ttl !== null && copy.size) {
					const ttl = await client.redis.ttl(key);
					expect(Math.abs(ttl - port.ttl), where).toBeLessThanOrEqual(1);
				}
			}
		}
	}, 60_000);

	it('keeps leases the same way', async () => {
		const key = prefix + 'leases', copy = new Map();
		const step = async (mode, id, ttl) => {
			const real = await client.redis.eval(ROOM_LEASES, 1, key, mode, id, ttl);
			const [seconds, micros] = await client.redis.time();
			const now = Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
			const port = applyLeases(copy, [mode, id, String(ttl)], now);
			expect(port[0]).toBe(real[0]);
			expect(Math.abs(port[1] - real[1])).toBeLessThan(200);
			expect([...port[2]].sort()).toEqual([...real[2]].sort());
			expect([...port[3]].sort()).toEqual([...real[3]].sort());
			return real;
		};
		await step('open', 'a', 60_000);
		await step('open', 'b', 60_000);
		expect((await step('read', 'c', 1))[0]).toBe(0);
		await step('renew', 'b', 300);
		await new Promise((resolve) => setTimeout(resolve, 600));
		expect((await step('renew', 'b', 60_000))[0]).toBe(0);
		expect((await step('read', 'a', 1))[3]).toEqual(['b']);
		await step('drop', 'b', 1);
		expect((await step('read', 'a', 1))[3]).toEqual([]);
	});
});
