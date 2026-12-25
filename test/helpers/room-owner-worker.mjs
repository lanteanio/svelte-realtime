// Runs in a worker thread whose workerData says how many I/O workers the
// server has. Two members join a room with a host, each tries the owner-only
// action, and the parent reads who was host and what the server reported.
import { parentPort, workerData } from 'node:worker_threads';
import { live } from '../../src/server.js';
import { _ownerGet } from '../../src/server/room-owner.js';
import { setOperationalEventSink } from '../../src/shared/diagnostic.js';

/** The hash commands of a store that all workers share; no scripting, so the plain commands run. */
function sharedStore() {
	const hashes = new Map();
	const hash = (key) => hashes.get(key) ?? hashes.set(key, new Map()).get(key);
	return {
		async hget(key, field) { return hashes.get(key)?.get(field) ?? null; },
		async hset(key, field, value) { hash(key).set(field, String(value)); return 1; },
		async hgetall(key) { return Object.fromEntries(hashes.get(key) ?? []); },
		async hincrby(key, field, by) {
			const next = parseInt(hash(key).get(field) ?? '0', 10) + by;
			hash(key).set(field, String(next));
			return next;
		},
		async hdel(key, ...fields) { return fields.filter((field) => hashes.get(key)?.delete(field)).length; },
		async expire() { return 1; }
	};
}

const records = [];
setOperationalEventSink((record) => { records.push(record); });
const changes = [];
const game = live.room({
	topic: (ctx, id) => 'game:' + id,
	topicArgs: 1,
	init: async () => [],
	owner: true,
	actions: {
		kick: async () => 'kicked',
		whoami: async (ctx) => ({ owner: await ctx.owner(), isOwner: await ctx.isOwner() }),
		handoff: async (ctx, id, to) => ctx.transferOwner(to)
	},
	ownerOnly: ['kick'],
	onOwnerChange: (change) => { changes.push(change.reason); }
});

const platform = workerData?.store ? { redis: sharedStore() } : {};
const member = (id) => ({ user: { id }, platform, publish() {}, _publishWire() {} });
const answer = (call) => call.then((value) => value, (error) => error.code);

for (const room of [7, 8]) {
	for (const id of ['alice', 'bob']) await game.__dataStream.__onSubscribe(member(id), 'game:' + room, [room]);
}
parentPort.postMessage({
	owner: await _ownerGet(platform, 'game:7'),
	kick: { alice: await answer(game.__actions.kick(member('alice'), 7)), bob: await answer(game.__actions.kick(member('bob'), 7)) },
	whoami: await game.__actions.whoami(member('alice'), 7),
	handoff: await game.__actions.handoff(member('alice'), 7, 'bob'),
	changes,
	faults: records.filter((record) => record.event === 'deployment.capability.missing').map((record) => ({ reason: record.attributes.reason, message: record.message }))
});
