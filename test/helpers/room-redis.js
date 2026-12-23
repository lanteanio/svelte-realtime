// An in-memory Redis for room tests that do not need a server. The scripts are
// ported to JavaScript line by line. test/room-membership-script.redis.test.js
// runs both against each other on a real Redis, so they cannot drift apart.
import { ROOM_MEMBERSHIP, ROOM_LEASES } from '../../src/server/room-membership-script.js';
import { _PRESENCE_MERGE_SCRIPT } from '../../src/server/presence.js';
import { _shareField } from '../../src/server/room-instances.js';

const decode = (raw) => raw ? JSON.parse(raw) : {};

/** Apply ROOM_MEMBERSHIP to `h`, a Map of string fields, at the time `now`. Returns the reply and the TTL to set. */
export function applyMembership(h, args, now) {
	args = args.map(String);
	const [kind, mode] = args;
	const owner = kind === 'owner';
	const counts = owner ? 'n:' : 'c:';
	const rows = owner ? 'j:' : kind === 'rooms' ? 'm:' : 'd:';
	let peers, erased, version, host, legacy = false, result = [], ttl = null;
	const store = (field, map) => Object.keys(map).length ? h.set(field, JSON.stringify(map)) : h.delete(field);
	const index = (server, delta) => {
		const n = (peers[server] ?? 0) + delta;
		if (n > 0) peers[server] = n; else delete peers[server];
	};
	const sum = (map) => Object.values(map).reduce((n, share) => n + share, 0);
	const others = (map, id) => Object.entries(map).some(([server]) => server !== id);
	const stamp = () => {
		if (version) return;
		version = Math.max(now, Number(h.get('#') ?? 0) + 1);
		h.set('#', String(version));
	};
	const visible = () => h.set('+', String(Number(h.get('+') ?? 0) + 1));
	const erase = (field, shares) => {
		for (const [server, n] of Object.entries(shares)) index(server, -n);
		h.delete(field);
		erased[field.slice(2)] = now;
	};
	const prune = () => {
		const kept = Object.entries(erased).filter(([, when]) => when >= now - 3_600_000);
		if (kept.length < Object.keys(erased).length) store('x', Object.fromEntries(kept));
	};
	const finish = () => {
		store('@', peers);
		prune();
		ttl = Object.keys(peers).length || Object.keys(erased).length ? 3600 : 60;
	};
	const note = (id, op, reason) => {
		const last = Object.fromEntries(Object.entries(decode(h.get('e'))).filter(([, change]) => change[2] >= now - 3_600_000));
		last[id] = [op, reason, now];
		store('e', last);
	};
	const announce = (id, op, asked, from) => {
		if (!owner) return result;
		const changed = (to, reason) => {
			visible();
			note(id, op, reason);
			return [to, reason, host ?? '', version];
		};
		const again = () => {
			const last = decode(h.get('e'));
			for (const server of [id, from]) if (last[server] && asked.split(',').includes(last[server][0])) return last[server][1];
			return '';
		};
		if (host !== undefined && Number(h.get('n:' + host) ?? 0) > 0 && h.has('j:' + host)) return [host, again(), '', version];
		if (mode === 'set' && Number(args[4]) > 0) {
			h.set('o', args[3]);
			return changed(args[3], 'claimed');
		}
		if (host === undefined) return ['', again() === 'vacated' ? 'vacated' : '', '', version];
		let best, seq;
		for (const [field, value] of h) {
			if (!field.startsWith('j:')) continue;
			const key = field.slice(2), n = Number(value);
			if (!(Number(h.get('n:' + key) ?? 0) > 0)) continue;
			if (best === undefined || n < seq || (n === seq && key < best)) { best = key; seq = n; }
		}
		if (best !== undefined) {
			h.set('o', best);
			return changed(best, 'succeeded');
		}
		h.delete('o');
		h.delete('q');
		return changed('', 'vacated');
	};

	if (mode === 'set' && args[12] !== '' && now >= Number(args[12])) return { reply: [0, 'late', '', 0], ttl };
	if ((mode === 'set' || mode === 'purge') && !h.has('#')) {
		if (mode === 'purge' && h.has(counts + args[3])) legacy = true;
		h.clear();
	}
	if (mode === 'set') {
		const [, , id, key, wanted, data, op, from, since, flag, field, asked, , known] = args;
		const digest = field.slice(2);
		const count = Number(wanted);
		peers = decode(h.get('@'));
		erased = decode(h.get('x'));
		let shares = decode(h.get(field));
		const before = Number(h.get(counts + key) ?? 0);
		let row = h.get(rows + key);
		host = h.get('o');
		if (from !== '' && shares[from] !== undefined) {
			index(from, -shares[from]);
			index(id, shares[from]);
			shares[id] = (shares[id] ?? 0) + shares[from];
			delete shares[from];
		}
		if (before <= 0 && Object.keys(shares).length) {
			const at = erased[digest] ?? 0, fresh = known === 'no' || (known === 'maybe' && !shares[id]);
			stamp();
			erase(field, shares);
			if (count > 0 && since !== '' && fresh) erased[digest] = Math.max(at, Math.min(now, Number(since) - 1));
			store('x', erased);
			shares = {};
		}
		if (count > 0 && since !== '' && erased[digest] >= Number(since) && (erased[digest] <= now || Number(since) > now)) {
			store('@', peers);
			return { reply: [0, 'erased', '', 0], ttl };
		}
		const old = shares[id] ?? 0;
		if (flag !== '1' && ((count > 0 && old === 0 && others(shares, id))
			|| (owner && count === 0 && host === key && before - old <= 0 && others(peers, id)))) {
			store('@', peers);
			store(field, shares);
			return { reply: [0, 'check', '', 0], ttl };
		}
		index(id, count - old);
		if (count > 0) shares[id] = count; else delete shares[id];
		const total = sum(shares), fresh = old === 0 && total === count;
		let status = '';
		stamp();
		if (total === 0) {
			status = 'last';
			h.delete(counts + key);
			h.delete(rows + key);
		} else {
			if (count > 0 && (fresh || row === undefined)) {
				if (owner) { row = String(Number(h.get('q') ?? 0) + 1); h.set('q', row); }
				else row = data;
				h.set(rows + key, row);
			}
			if (fresh || (old === count && total === count)) status = 'first';
			h.set(counts + key, String(total));
		}
		store(field, shares);
		if (total !== before && (kind === 'rooms' || (!owner && (total === 0 || fresh)))) visible();
		result = [total, status, row ?? '', version];
		const reply = announce(id, op, asked, from);
		reply[4] = now;
		finish();
		return { reply, ttl };
	}

	if (mode === 'purge') {
		const [, , id, key, op, flag, field] = args;
		peers = decode(h.get('@'));
		erased = decode(h.get('x'));
		host = h.get('o');
		if (owner && host === key && flag !== '1' && others(peers, id)) return { reply: [0, 'check', '', 0], ttl };
		const known = legacy || h.has(counts + key);
		stamp();
		h.delete(counts + key);
		h.delete(rows + key);
		erase(field, decode(h.get(field)));
		store('x', erased);
		if (known && !owner) visible();
		result = [0, known ? 'last' : '', '', version];
		const reply = announce(id, op, op);
		reply[4] = now;
		finish();
		return { reply, ttl };
	}

	if (mode === 'keep') {
		if (!h.has('#')) return { reply: 0, ttl };
		erased = decode(h.get('x'));
		prune();
		return { reply: h.size ? 1 : 0, ttl: 3600 };
	}

	if (mode === 'transfer') {
		const [, , from, to, id, op, ask] = args;
		const o = h.get('o'), last = decode(h.get('e'))[id];
		if (last?.[0] === op && last[1] === 'transferred' && o === to) return { reply: [to, 'transferred', from, Number(h.get('#'))], ttl };
		if (ask === '1' || !h.has('#') || o !== from || !h.has('j:' + to) || !(Number(h.get('n:' + to) ?? 0) > 0)) return { reply: [o ?? '', '', '', 0], ttl };
		stamp();
		note(id, op, 'transferred');
		visible();
		h.set('o', to);
		return { reply: [to, 'transferred', from, version], ttl: 3600 };
	}

	const [, , id, op, deadMap, final] = args;
	const dead = JSON.parse(deadMap);
	peers = decode(h.get('@'));
	erased = decode(h.get('x'));
	stamp();
	for (const entry of args.slice(6)) {
		const field = entry.slice(0, 42), key = entry.slice(42);
		const shares = decode(h.get(field));
		const before = Number(h.get(counts + key) ?? 0);
		const row = h.get(rows + key);
		if (key === '' || before <= 0) {
			if (Object.keys(shares).length) { erase(field, shares); store('x', erased); }
			continue;
		}
		let found = false;
		for (const [server, n] of Object.entries(shares)) {
			if (!dead[server]) continue;
			index(server, -n);
			delete shares[server];
			found = true;
		}
		if (!found) continue;
		const total = sum(shares);
		store(field, shares);
		if (total > 0) h.set(counts + key, String(total));
		else { h.delete(counts + key); h.delete(rows + key); }
		if (!owner && (total === 0 || kind === 'rooms')) {
			visible();
			result.push([key, total, row ?? '', version]);
		}
	}
	if (final !== '1') {
		store('@', peers);
		return { reply: result, ttl };
	}
	if (owner) store('e', Object.fromEntries(Object.entries(decode(h.get('e'))).filter(([server]) => !dead[server])));
	host = owner ? h.get('o') : undefined;
	const reply = announce(id, op, op);
	finish();
	return { reply, ttl };
}

/** Apply ROOM_LEASES to `z`, a Map of server id to the end of its lease. */
export function applyLeases(z, [mode, id, ttl], now) {
	if (mode === 'drop') {
		z.delete(id);
		return [1, now, [], []];
	}
	let ends = z.get(id) ?? 0;
	if (mode === 'open' || (mode === 'renew' && ends > now)) {
		ends = now + Number(ttl);
		z.set(id, ends);
		for (const [server, end] of z) if (end <= now - 3_600_000) z.delete(server);
	}
	const alive = [], dead = [];
	for (const [server, end] of [...z].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))) (end > now ? alive : dead).push(server);
	return [ends > now ? 1 : 0, now, alive, dead];
}

/** What a room hash shows, without what the servers keep in it for themselves. */
export async function roomFields(redis, hash) {
	return Object.fromEntries(Object.entries(await redis.hgetall(hash)).filter(([field]) => /^(?:[cdnjm]:|[oq]$)/.test(field)));
}

const KEYS = { presence: '__live-presence:', owner: '__live-room-owner:', rooms: '__live-rooms:' };

/** Write what another server holds: a member of a room, or with count 0 its end. */
export async function otherServer(redis, kind, topic, key, count = 1, { id = 'other-server', data = '{}', leaseMs = 45_000 } = {}) {
	await redis.eval(ROOM_LEASES, 1, '__live-inst:leases', 'open', id, leaseMs);
	return redis.eval(ROOM_MEMBERSHIP, 1, KEYS[kind] + topic, kind, 'set', id, key, count, data, Date.now(), '', '', 1, _shareField(key), '', '');
}

/** @param {{ keyPrefix?: string }} [options] with a prefix, the shape of the extensions client */
export function createRoomRedis({ keyPrefix = '' } = {}) {
	/** @type {Map<string, { value: any, ends: number | null }>} */
	const data = new Map();
	const state = {
		down: false,
		/** Commands that ran, by name. */
		calls: /** @type {string[]} */ ([]),
		/** Called before each command: throw to fail it, return a promise to hold it. */
		before: /** @type {((name: string, args: any[]) => any) | null} */ (null),
		/**
		 * Runs around each room command. Call `run` for the reply, throw before
		 * it for a command that failed and after it for a lost answer.
		 * @type {((op: { hash: string, kind: string, mode: string, server: string, key: string, count: number }, run: () => any) => any) | null}
		 */
		onRoom: null
	};
	const live = (key) => {
		const entry = data.get(key);
		if (entry && entry.ends !== null && Date.now() >= entry.ends) { data.delete(key); return undefined; }
		return entry;
	};
	const hash = (key, create = false) => {
		let entry = live(key);
		if (!entry && create) data.set(key, entry = { value: new Map(), ends: null });
		return entry?.value ?? new Map();
	};
	const expire = (key, ms) => {
		const entry = live(key);
		if (!entry) return 0;
		entry.ends = Date.now() + ms;
		return 1;
	};
	const tidy = (key) => { if (data.get(key)?.value.size === 0) data.delete(key); };
	const commands = {
		ping: () => 'PONG',
		exists: (...keys) => keys.filter(live).length,
		del: (...keys) => keys.filter((key) => live(key) && data.delete(key)).length,
		expire: (key, seconds) => expire(key, Number(seconds) * 1000),
		pexpire: (key, ms) => expire(key, Number(ms)),
		pttl(key) { const entry = live(key); return !entry ? -2 : entry.ends === null ? -1 : entry.ends - Date.now(); },
		hget: (key, field) => hash(key).get(field) ?? null,
		hmget: (key, ...fields) => fields.map((field) => hash(key).get(field) ?? null),
		hexists: (key, field) => hash(key).has(field) ? 1 : 0,
		hgetall: (key) => Object.fromEntries(hash(key)),
		hkeys: (key) => [...hash(key).keys()],
		hlen: (key) => hash(key).size,
		hset(key, ...pairs) {
			const h = hash(key, true);
			let added = 0;
			for (let i = 0; i < pairs.length; i += 2) { if (!h.has(pairs[i])) added++; h.set(String(pairs[i]), String(pairs[i + 1])); }
			return added;
		},
		hdel(key, ...fields) {
			const removed = fields.filter((field) => hash(key).delete(field)).length;
			tidy(key);
			return removed;
		},
		hincrby(key, field, delta) {
			const next = Number(hash(key).get(field) ?? 0) + Number(delta);
			hash(key, true).set(field, String(next));
			return next;
		},
		zscore(key, member) { const score = hash(key).get(member); return score === undefined ? null : String(score); },
		zrem: (key, member) => { const had = hash(key).delete(member) ? 1 : 0; tidy(key); return had; },
		scan(_cursor, ...options) {
			const at = options.findIndex((option) => String(option).toUpperCase() === 'MATCH');
			const pattern = at < 0 ? '*' : String(options[at + 1]);
			const match = new RegExp('^' + pattern.replace(/\\(.)|[.+?^${}()|[\]\\]/g, (all, escaped) => '\\' + (escaped ?? all)).replace(/\*/g, '.*') + '$', 's');
			return ['0', [...data.keys()].filter((key) => live(key) && match.test(key))];
		},
		eval(script, _count, key, ...args) {
			if (script === ROOM_LEASES) {
				const reply = applyLeases(hash(key, true), args.map(String), Date.now());
				tidy(key);
				return reply;
			}
			if (script === ROOM_MEMBERSHIP) {
				const h = hash(key, true);
				const { reply, ttl } = applyMembership(h, args, Date.now());
				tidy(key);
				if (ttl !== null) expire(key, ttl * 1000);
				return reply;
			}
			if (script === _PRESENCE_MERGE_SCRIPT) {
				const h = hash(key);
				const [count, field, expected, next, ttl, counted] = args.map(String);
				if (!h.has(count)) return 0;
				if (h.get(field) !== expected) return h.has(field) ? [2, h.get(field)] : [2];
				h.set(field, next);
				expire(key, Number(ttl) * 1000);
				if (counted === undefined) return 1;
				const version = Math.max(Date.now(), Number(h.get('#') ?? 0) + 1);
				h.set('#', String(version));
				h.set('+', String(Number(h.get('+') ?? 0) + 1));
				return [1, version];
			}
			throw new Error('ERR unknown script');
		}
	};
	const run = async (name, args) => {
		state.calls.push(name);
		if (state.down) throw new Error('ECONNREFUSED: Redis is down');
		if (state.before) await state.before(name, args);
		if (state.down) throw new Error('ECONNREFUSED: Redis is down');
		const apply = () => commands[name](...args);
		if (!state.onRoom || args[0] !== ROOM_MEMBERSHIP) return apply();
		const [, , hash, kind, mode, server, key, count] = args;
		return state.onRoom({ hash, kind, mode, server, key: String(key), count: mode === 'set' ? Number(count) : 0 }, apply);
	};
	const redis = { state, data };
	for (const name of Object.keys(commands)) redis[name] = (...args) => run(name, args);
	redis.pipeline = () => {
		const queue = [];
		const chain = { exec: async () => {
			const replies = [];
			for (const [name, args] of queue) {
				try { replies.push([null, await run(name, args)]); } catch (error) { replies.push([error, undefined]); }
			}
			return replies;
		} };
		for (const name of Object.keys(commands)) chain[name] = (...args) => { queue.push([name, args]); return chain; };
		return chain;
	};
	redis.flushall = () => data.clear();
	redis.quit = async () => {};
	if (!keyPrefix) return redis;
	return { redis, state, data, key: (name) => keyPrefix + name, flushall: redis.flushall, quit: redis.quit };
}
