import { parentPort, workerData } from 'node:worker_threads';
import { createScheduler, createSeededRng } from 'svelte-adapter-uws/sim';
import { setRuntimeEnv } from '../../src/shared/runtime.js';
import {
	live,
	realtime,
	combineSum,
	__registerAggregate,
	_resetAggregates,
	setCronPlatform,
	setBus
} from '../../src/server.js';

const { replicaId, slideMs, durationMs, tumblingAnchor } = workerData;
const localFrames = [];
const scheduler = createScheduler({ startEpoch: tumblingAnchor });
const runtime = scheduler.buildEnv(createSeededRng('aggregate-replica-' + replicaId));
setRuntimeEnv(runtime);

// Mock local uWS platform for this replica: records every local subscriber
// broadcast (both local-origin and cluster-inbound).
const platform = {
	send() { throw new Error('This aggregate worker has no connected sockets'); },
	publish(topic, event, data, options) {
		localFrames.push({ topic, event, data, options });
		return true;
	}
};

// Bus backed by the parent thread's pub/sub relay (mirrors Redis uws:pubsub):
// activate(platform) captures the wrapped platform for inbound deliveries (which
// carry { relay: false }), while wrap(surrogate) relays outbound publishes and
// respects { relay: false }.
let activePlatform = null;
const bus = {
	activate(plat) {
		activePlatform = plat;
	},
	wrap(surrogate) {
		return {
			publish(topic, event, data, opts) {
				if (opts && opts.relay === false) return surrogate.publish(topic, event, data, opts);
				parentPort.postMessage({ type: 'bus', from: replicaId, topic, event, data });
				return surrogate.publish(topic, event, data, opts);
			}
		};
	}
};

const agg = live.aggregate('events:view', {
	count: {
		init: () => 0,
		reduce: (acc, event, data) => event === 'view' ? acc + (data?.n ?? 1) : acc,
		combine: combineSum
	}
}, {
	topic: 'demos:topk',
	relayOutput: false,
	forget: 'retain',
	windows: {
		lifetime: { type: 'lifetime' },
		tumbling: { type: 'tumbling', durationMs: 3_600_000, anchor: tumblingAnchor },
		sliding: { type: 'sliding', durationMs, slideMs }
	}
});

__registerAggregate('cluster/topk', agg);
const hooks = realtime({
	bus,
	authorizeWireSubscribe: false,
	platformContract: {
		schemaVersion: 1,
		adapter: 'aggregate-test-worker',
		members: {
			publish: { kind: 'function', context: 'worker' },
			send: { kind: 'function', context: 'worker' }
		}
	}
});
hooks.init({ platform });
bus.activate(platform);

parentPort.on('message', async msg => {
	if (msg.type === 'relay') {
		activePlatform?.publish(msg.topic, msg.event, msg.data, { relay: false });
		return;
	}
	if (msg.type === 'publish') {
		platform.publish(msg.topic, msg.event, msg.data);
		parentPort.postMessage({ type: 'ack', id: msg.id });
		return;
	}
	if (msg.type === 'snapshot') {
		parentPort.postMessage({ type: 'snapshot', id: msg.id, frames: localFrames.slice() });
		return;
	}
	if (msg.type === 'advance') {
		// A refed checkpoint drives the otherwise unrefed window timers.
		runtime.timers.set(() => {}, msg.ms);
		await scheduler.run();
		parentPort.postMessage({ type: 'snapshot', id: msg.id, frames: localFrames.slice() });
		return;
	}
	if (msg.type === 'close') {
		_resetAggregates();
		setBus(null);
		setCronPlatform(null);
		parentPort.postMessage({ type: 'closed', id: msg.id });
	}
});

parentPort.postMessage({ type: 'ready', replicaId });
