import { parentPort } from 'node:worker_threads';
import { live, handleRpc, publish, setBus, _activateDerived, __register, __registerFlag } from '../../src/server.js';
import { setOperationalEventSink } from '../../src/shared/diagnostic.js';
import { mockContractPlatform } from './mock-platform.js';
import { mockWs } from './mock-ws.js';
import { toArrayBuffer } from './encode.js';
import { _topicTransform } from '../../src/server/state.js';
import { _inspectReplayOwners } from '../../src/server/replay-routing.js';

// The rules the installed adapter applies to every publish of a worker.
const policy = await import(new URL('./runtime/handler/cluster-sequence-policy.js', import.meta.resolve('svelte-adapter-uws')));
const frames = [];
function strictPlatform() {
	const platform = mockContractPlatform();
	const record = platform.publish;
	platform.publish = (topic, event, data, options) => {
		policy.assertClusterSequenceAuthority(options);
		return record(topic, event, data, options);
	};
	platform.batch = messages => messages.map(m => platform.publish(m.topic, m.event, m.data, m.options));
	platform.publishBatched = messages => {
		for (const { options } of messages) policy.assertClusterSequenceAuthority(options);
		frames.push(messages.length);
		for (const m of messages) record(m.topic, m.event, m.data, m.options);
		return true;
	};
	return platform;
}
const platform = strictPlatform();
const reports = [];
setOperationalEventSink(({ event }) => { reports.push(event); });
_activateDerived(platform);

const ws = mockWs({ id: 'alice' });
let next = 0;
async function call(rpc, args = [], extra = {}, on = platform) {
	const id = 'c' + ++next;
	return new Promise(resolve => {
		on.send = (socket, topic, event, data) => {
			if (topic === '__rpc' && event === id) resolve(data);
			return 1;
		};
		handleRpc(ws, toArrayBuffer({ rpc, id, args, ...extra }), on);
	});
}
/** Run a handler and return its answer with what reached the adapter. */
async function sent(name, handler, on = platform) {
	__register('forms/' + name, live(handler));
	const from = on.published.length;
	const { ok, code, error } = await call('forms/' + name, [], {}, on);
	await new Promise(resolve => setTimeout(resolve, 5));
	return { ok, code, error, frames: on.published.slice(from).map(({ data, options }) => [data, options]) };
}

const numbers = [undefined, { seq: true }, { seq: 7 }, { seq: 7n, epoch: 3 }, { seq: false }, { seq: 7, relay: false }];
_topicTransform.set('projection', { transform: value => value + 1 });
const forms = {
	plain: await sent('plain', ctx => { ctx.publish('count', 'set', 1); ctx.publish('count', 'set', 2); }),
	transformed: await sent('transformed', ctx => ctx.publish('projection', 'set', 1)),
	list: await sent('list', ctx => ctx.batch([{ topic: 'count', event: 'set', data: 1 }])),
	batched: await sent('batched', ctx => ctx.publishBatched([{ topic: 'count', event: 'set', data: 1 }])),
	collected: await sent('collected', ctx => ctx.batch(async () => { await null; ctx.publish('count', 'set', 1); })),
	shared: await sent('shared', ctx => ctx.shared.publish('count', 'set', 1)),
	platform: await sent('platform', ctx => ctx.platform.publish('count', 'set', 1)),
	topic: await sent('topic', ctx => { ctx.platform.topic('count').set(1); }),
	exported: await sent('exported', () => { publish('count', 'set', 1); })
};
const plainFrames = frames[0];
// A message hook that only calls handleRpc: nothing has activated the platform.
const bare = strictPlatform();
const connection = Object.create(bare);
const unwrapped = {
	first: await sent('bareFirst', ctx => ctx.publish('count', 'set', 1), connection),
	list: await sent('bareList', ctx => ctx.batch([{ topic: 'count', event: 'set', data: 1 }]), connection),
	batched: await sent('bareBatched', ctx => ctx.publishBatched([{ topic: 'count', event: 'set', data: 1 }]), connection),
	platform: await sent('barePlatform', ctx => ctx.platform.publish('count', 'set', 1), connection),
	nextConnection: await sent('bareNext', ctx => ctx.publish('count', 'set', 1), Object.create(bare))
};
_activateDerived(bare);
unwrapped.activatedLater = await sent('bareLater', ctx => ctx.publish('count', 'set', 1), connection);
const reportsOfPlain = reports.slice();
const explicit = [];
const reportsOfCounter = [];
for (const [i, options] of numbers.entries()) {
	explicit.push((await sent('explicit' + i, ctx => ctx.publish('count', 'set', 1, options))).frames[0][1]);
	if (i === 1) reportsOfCounter.push(...reports);
}
const oversized = await sent('oversized', ctx => ctx.publish('count', 'set', 1, { seq: 2n ** 60n }));

const orderReports = () => reports.filter(event => event === 'publish.order.unrelayed').length;
live.stream('versions', () => [], { merge: 'crud', key: 'id', rowVersion: 'n' });
live.stream('newest', () => [], { merge: 'latest' });
// The list of rooms and the owner come from the framework, in order.
live.room({ topic: (ctx, id) => 'game:' + id, topicArgs: 1, init: async () => [], merge: 'latest', owner: true, enumerable: true });
const ofOrdered = orderReports();
live.flag('late', false);
const ofFlag = orderReports();
live.stream('value', () => 0, { merge: 'set' });
live.stream('rows', () => [], { merge: 'crud', key: 'id' });
const ordering = { ofOrdered, ofFlag, ofUnordered: orderReports() };

// A store all workers share: it numbers each event and broadcasts it itself.
const stored = [];
platform.replay = {
	shared: true,
	async publish(target, topic, event, data) {
		stored.push({ seq: stored.length + 1, event, data });
		return { outcome: 'committed', persisted: true, broadcasted: target.publish(topic, event, data, { seq: stored.length, epoch: 9 }) };
	},
	async read(topic, since) { return { seq: stored.length, epoch: 9, complete: true, events: stored.filter(e => e.seq > since) }; }
};
_inspectReplayOwners(platform);
__register('replay/list', live.stream('list', async () => ['loaded'], { merge: 'latest', replay: true }));
const flag = live.flag('beta', false, { replay: true });
__register('replay/beta', flag);
__registerFlag('beta', false);
async function withStore() {
	stored.length = 0;
	const added = await sent('added', ctx => ctx.publish('list', 'created', 'new'));
	const opened = await call('replay/list', [], { stream: true });
	const resumed = await call('replay/list', [], { stream: true, seq: 0, epoch: 9 });
	stored.length = 0;
	stored.push({ seq: 1, event: 'set', data: true });
	const beta = await call('replay/beta', [], { stream: true });
	return { added, opened, resumed, beta };
}
const alone = await withStore();
// A bus that reaches every worker itself, and numbers what declines no number.
const toBus = [];
let numbered = 0;
const viaBus = options => {
	toBus.push(options);
	return options?.seq === undefined ? { ...options, seq: ++numbered, relay: false } : { ...options, relay: false };
};
setBus({ wrap: inner => Object.create(inner, {
	publish: { value: (topic, event, data, options) => inner.publish(topic, event, data, viaBus(options)) },
	publishBatched: { value: messages => inner.publishBatched(messages.map(m => ({ ...m, options: viaBus(m.options) }))) }
}) });
const busNumbers = { frames: (await sent('bus', ctx => ctx.publish('count', 'set', 1))).frames, toBus: toBus.slice() };
const withBus = await withStore();

parentPort.postMessage({ forms, unwrapped, plainFrames, explicit, oversized, reportsOfPlain, reportsOfCounter, reports, alone, withBus, busNumbers, ordering });
