// Runs in a worker thread whose workerData says how many I/O workers the
// server has. Two members join a room with a host, each tries the owner-only
// action, and the parent reads who was host and what the server reported.
import { randomUUID } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import Redis from 'ioredis';
import { live } from '../../src/server.js';
import { _ownerGet } from '../../src/server/room-owner.js';
import { setOperationalEventSink } from '../../src/shared/diagnostic.js';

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

const redis = workerData?.store ? new Redis(workerData.store, { keyPrefix: randomUUID() + ':' }) : null;
const platform = redis ? { redis } : {};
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
