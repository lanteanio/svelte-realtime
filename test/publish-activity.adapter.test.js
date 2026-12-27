import { afterEach, expect, it } from 'vitest';
import { __register, live, publish, _resetStaleWatch } from '../src/server.js';
import { _topicStaleWatch } from '../src/server/state.js';
import { openTab, start, stopAll } from './helpers/example-app.js';

afterEach(async () => {
	await stopAll();
	_resetStaleWatch();
});

it('records each local publish once and still records independent deliveries', async () => {
	const topic = 'stock';
	__register('stock/list', live.public(live.stream(topic, async () => [], { staleAfterMs: 60000 })));
	const server = await start();
	const tab = await openTab(server, 'reader');
	const rows = tab.watch(tab.__stream('stock/list', { merge: 'crud', key: 'id' }));
	await expect.poll(() => rows.value).toEqual([]);

	// Count writes to the live timer without replacing its clock or the publisher.
	const timer = _topicStaleWatch.get(topic);
	let last = timer.lastEventAt;
	let writes = 0;
	Object.defineProperty(timer, 'lastEventAt', {
		get() { return last; },
		set(value) { last = value; writes++; }
	});
	expect(() => publish(topic, 'bad"', {})).toThrow();
	publish('other', 'created', { id: 0 });
	expect(writes).toBe(0);
	publish(topic, 'created', { id: 1 });
	expect(writes).toBe(1);
	server.platform.publish(topic, 'created', { id: 2 });
	server.platform.deliverReceived(topic, 'created', { id: 3 }, { seq: false });
	expect(writes).toBe(3);
	await expect.poll(() => rows.value).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);

	// An application may forward later through a method with copied properties.
	const original = server.platform.publish;
	const queue = [];
	server.platform.publish = Object.assign((...args) => queue.push(args), original);
	try {
		publish(topic, 'created', { id: 4 });
		expect(queue).toEqual([[topic, 'created', { id: 4 }, undefined]]);
		expect(writes).toBe(4);
	} finally {
		server.platform.publish = original;
	}
	server.platform.publish(...queue.shift());
	expect(writes).toBe(5);
	await expect.poll(() => rows.value.at(-1)).toEqual({ id: 4 });
});

