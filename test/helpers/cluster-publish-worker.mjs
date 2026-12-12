import { parentPort } from 'node:worker_threads';
import { live, handleRpc, __register } from '../../src/server.js';
import { mockPlatform } from './mock-platform.js';
import { mockWs } from './mock-ws.js';
import { toArrayBuffer } from './encode.js';
import { _topicTransform } from '../../src/server/state.js';

__register('counter/add', live((ctx, topic, explicit) => {
	try {
		ctx.publish(topic, 'set', 1, explicit ? { seq: false } : undefined);
		return 'accepted';
	} catch (error) {
		return error.message;
	}
}));
__register('counter/uncaught', live(ctx => {
	ctx.publish('count', 'set', 1);
	return 'accepted';
}));
// The adapter test server accepts unsequenced application frames on its
// local path. Use the same check as the production batched publisher.
const policy = await import(new URL('./runtime/handler/cluster-sequence-policy.js', import.meta.resolve('svelte-adapter-uws')));
const platform = mockPlatform();
platform.publishBatched = messages => {
	for (const { options } of messages) policy.assertClusterSequenceAuthority(options);
	for (const m of messages) platform.publish(m.topic, m.event, m.data, m.options);
};
const ws = mockWs({ id: 'alice' });
let next = 0;
async function call(rpc, ...args) {
	const id = 'c' + ++next;
	return new Promise(resolve => {
		platform.send = (socket, topic, event, data) => {
			if (topic === '__rpc' && event === id) resolve(data);
			return 1;
		};
		handleRpc(ws, toArrayBuffer({ rpc, id, args }), platform);
	});
}
const plain = await call('counter/add', 'count', false);
const uncaught = await call('counter/uncaught');
_topicTransform.set('projection', { transform: value => value + 1 });
const transformed = await call('counter/add', 'projection', false);
const nextCall = await call('counter/add', 'count', true);
parentPort.postMessage({ plain, uncaught, transformed, nextCall, delivered: platform.published.length });
