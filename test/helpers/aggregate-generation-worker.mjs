import { once } from 'node:events';
import { Worker, parentPort } from 'node:worker_threads';
import { realtime, live, setBus, __registerAggregate, _activateDerived, _resetAggregates, configureForget } from '../../src/server.js';

function serve(run) {
	if (!process.connected) { _resetAggregates(); return; }
	process.once('disconnect', () => _resetAggregates());
	process.on('message', async message => {
		if (message.storeResult) return;
		const { id, operation, token } = message;
		try { send({ id, value: await run(operation, token) }); }
		catch (error) { send({ id, error: error.message }); }
	});
	send({ ready: true });
}

function send(message) {
	if (process.connected) process.send(message, () => {});
}

async function topologyWorker() {
	const worker = new Worker(new URL(import.meta.url), { workerData: { totalWorkers: 2 } });
	let result;
	worker.once('message', value => { result = value; });
	const [code] = await once(worker, 'exit');
	if (code !== 0) throw new Error('Topology worker exited with code ' + code);
	if (result === undefined) throw new Error('Topology worker exited before reporting topology');
	return result;
}

const reducers = () => ({ count: { init: () => 0, reduce: value => value + 1 } });
const standaloneStore = { namespace: 'aggregate-test', readGeneration: async () => ({ namespace: 'aggregate-test', sequence: '0' }) };

async function inspectTopology() {
	const aggregate = live.aggregate('source', reducers(), { topic: 'output', forget: 'reset' });
	__registerAggregate('worker/aggregate', aggregate);
	const platform = { publish() { return true; } };
	let error, eagerBusError;
	try { setBus({ wrap: value => value }); } catch (reason) { eagerBusError = reason.message; }
	setBus(null);
	try { _activateDerived(platform); } catch (reason) { error = reason.message; }
	realtime({ aggregateGenerationStore: {
		...standaloneStore,
		issueErasure: async () => { throw new Error('Unexpected erasure'); },
		advanceGeneration: async () => { throw new Error('Unexpected generation change'); }
	} });
	_activateDerived(platform);
	parentPort.postMessage({ error, eagerBusError, value: await aggregate() });
	parentPort.close();
}

function createGenerationWorker() {
	let nextId = 0;
	const pending = new Map();
	function storeCall(method, args) {
		const id = ++nextId;
		return new Promise((resolve, reject) => {
			pending.set(id, { resolve, reject });
			send({ store: { id, method, args } });
		});
	}
	const store = {
		namespace: 'aggregate-test',
		issueErasure: () => storeCall('issueErasure', []),
		readGeneration: topic => storeCall('readGeneration', [topic]),
		advanceGeneration: (topic, token) => storeCall('advanceGeneration', [topic, token])
	};
	realtime({ privacySecret: 'generation-test-secret', aggregateGenerationStore: store });
	const aggregate = live.aggregate('source', reducers(), {
		topic: 'output', forget: 'reset', privacy: { strategy: 'perturb', epsilon: 1, sensitivity: 1 }
	});
	__registerAggregate('worker/aggregate', aggregate);
	let last;
	const platform = { publish(topic, _event, value) { if (topic === 'output') last = value; return true; } };
	_activateDerived(platform);
	configureForget({ platform });
	process.on('message', message => {
		if (!message.storeResult) return;
		const { id, value, error } = message.storeResult, waiter = pending.get(id);
		if (!waiter) return;
		pending.delete(id);
		if (error) waiter.reject(new Error(error)); else waiter.resolve(value);
	});
	return (operation, token) => {
		if (operation === 'ready') return aggregate();
		if (operation === 'add') { platform.publish('source', 'add', {}); return last; }
		if (operation === 'erase') return live.forget('person', { aggregateErasure: token });
		throw new Error('Unknown operation');
	};
}

if (parentPort) await inspectTopology();
else if (process.argv[2] === 'topology') serve(topologyWorker);
else serve(createGenerationWorker());
