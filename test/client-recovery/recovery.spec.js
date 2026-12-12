import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { openActor, releaseActors } from './helpers.js';

test('a checked live stream recovers a lost deletion and reordered edits on the open socket', async ({ browser }) => {
	const room = randomUUID();
	const actors = [];
	try {
		const reader = await openActor(browser, 'reader', room); actors.push(reader);
		const writer = await openActor(browser, 'writer', room); actors.push(writer);
		const a = await writer.page.evaluate(() => window.__gapTest.write('a', 'old'));
		await reader.page.evaluate(row => window.__gapTest.waitRows([row]), a);
		const before = await writer.page.evaluate(() => window.__gapTest.inspect());
		const subscriptions = () => reader.page.evaluate(() => window.__gapWire.sent().filter(frame => frame.rpc === 'gaps/items' && frame.stream));
		const subscribeCount = (await subscriptions()).length;
		await reader.page.evaluate(topic => window.__gapWire.arm({ mode: 'drop', topic, event: 'deleted' }), 'gap:' + room);
		await writer.page.evaluate(() => window.__gapTest.remove('a'));
		await reader.page.evaluate(() => window.__gapWire.waitFor('dropped', 1));
		expect(await reader.page.evaluate(() => window.__gapTest.read())).toEqual([a]);
		await reader.page.evaluate(topic => window.__gapWire.arm({ mode: 'duplicate', topic, event: 'created' }), 'gap:' + room);
		const b = await writer.page.evaluate(() => window.__gapTest.write('b', 'first'));
		await reader.page.evaluate(() => window.__gapWire.waitFor('duplicated', 1));
		await reader.page.evaluate(row => window.__gapTest.waitRows([row]), b);
		const requests = await subscriptions();
		expect(requests.length).toBeGreaterThan(subscribeCount);
		expect(requests.at(-1).seq).toBeUndefined();
		expect(requests.at(-1).epoch).toBeUndefined();
		expect((await writer.page.evaluate(() => window.__gapTest.inspect())).loads).toBeGreaterThan(before.loads);
		await reader.page.evaluate(topic => window.__gapWire.arm({ mode: 'swap', topic, event: 'updated', key: 'b' }), 'gap:' + room);
		await writer.page.evaluate(() => window.__gapTest.write('b', 'middle'));
		await reader.page.evaluate(() => window.__gapWire.waitFor('held', 1));
		const newest = await writer.page.evaluate(() => window.__gapTest.write('b', 'newest'));
		await reader.page.evaluate(() => window.__gapWire.waitFor('swapped', 1));
		await reader.page.evaluate(row => window.__gapTest.waitRows([row]), newest);
		const after = await subscriptions();
		expect(after.length).toBeGreaterThan(requests.length);
		expect(after.at(-1).seq).toBeUndefined();
		await expect(reader.page.getByTestId('rows')).toHaveText(JSON.stringify([newest]));
		const evidence = await reader.page.evaluate(() => window.__gapWire.observations());
		expect(evidence.length).toBe(4);
		expect(evidence.every(record => typeof record.text === 'string')).toBe(true);
	} finally { await releaseActors(actors); }
});
