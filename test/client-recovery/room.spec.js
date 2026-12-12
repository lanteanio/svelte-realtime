import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { openActor, releaseActors, reconnect } from './helpers.js';

async function rosterFaults(browser, projected) {
	const room = randomUUID(), actors = [];
	try {
		const reader = await openActor(browser, 'reader', room, 'room'); actors.push(reader);
		const ann = await openActor(browser, 'ann', room, 'room'); actors.push(ann);
		await expect(reader.page.getByTestId(projected ? 'others' : 'presence')).toHaveText(JSON.stringify(projected ? ['ann'] : ['ann', 'reader']));
		const topic = 'gap-room:' + room + ':presence';
		await reader.page.evaluate(topic => window.__gapWire.arm({ mode: 'duplicate', topic, event: 'join', key: 'bob' }), topic);
		const bob = await openActor(browser, 'bob', room, 'room'); actors.push(bob);
		await reader.page.evaluate(() => window.__gapWire.waitFor('duplicated', 1));
		await expect(reader.page.getByTestId(projected ? 'others' : 'presence')).toHaveText(JSON.stringify(projected ? ['ann', 'bob'] : ['ann', 'bob', 'reader']));
		await ann.page.evaluate(() => window.__gapTest.typing(true));
		await expect(reader.page.getByTestId('typing')).toHaveText('["ann"]');
		await ann.page.evaluate(() => window.__gapTest.typing(false));
		await expect(reader.page.getByTestId('typing')).toHaveText('[]');
		await reader.page.evaluate(topic => window.__gapWire.arm({ mode: 'swap', topic, event: 'update', key: 'ann' }), topic);
		await ann.page.evaluate(() => window.__gapTest.typing(true));
		await reader.page.evaluate(() => window.__gapWire.waitFor('held', 1));
		await ann.page.evaluate(() => window.__gapTest.typing(false));
		await reader.page.evaluate(() => window.__gapWire.waitFor('swapped', 1));
		await expect(reader.page.getByTestId('typing')).toHaveText('[]');
		const fields = await reader.page.evaluate(() => window.__gapTest.read().presence.find(entry => entry.key === 'ann'));
		expect(fields.typing).toBe(false);
		await reader.page.evaluate(topic => window.__gapWire.arm({ mode: 'drop', topic, event: 'leave', key: 'ann' }), topic);
		await ann.page.evaluate(() => window.__gapTest.leave());
		await reader.page.evaluate(() => window.__gapWire.waitFor('dropped', 1, 10000));
		expect((await reader.page.evaluate(() => window.__gapTest.read())).presence.some(entry => entry.key === 'ann')).toBe(true);
		const before = await reader.page.evaluate(() => window.__gapWire.sent().filter(frame => frame.rpc === 'gaps/board/__presence' && frame.stream).length);
		await reconnect(reader.page);
		await expect(reader.page.getByTestId(projected ? 'others' : 'presence')).toHaveText(JSON.stringify(projected ? ['bob'] : ['bob', 'reader']));
		const requests = await reader.page.evaluate(() => window.__gapWire.sent().filter(frame => frame.rpc === 'gaps/board/__presence' && frame.stream));
		expect(requests.length).toBeGreaterThan(before); expect(requests.at(-1).seq).toBeUndefined();
		const evidence = await reader.page.evaluate(() => window.__gapWire.observations());
		expect(evidence).toHaveLength(4);
		const leave = evidence.flatMap(record => record.frames).find(frame => frame.event === 'leave');
		expect(leave.seq).toBeUndefined();
	} finally { await releaseActors(actors); }
}

test('native presence fields reject duplicates and reorder; reconnect repairs a lost leave', async ({ browser }) => {
	await rosterFaults(browser, false);
});

test('generated multiplayer roster projects the actual native recovery without retaining a departed member', async ({ browser }) => {
	await rosterFaults(browser, true);
});

test('native cursor ordering survives repeated and swapped samples; reconnect repairs a lost remove', async ({ browser }) => {
	const room = randomUUID(), actors = [];
	try {
		const reader = await openActor(browser, 'reader', room, 'room'); actors.push(reader);
		const ann = await openActor(browser, 'ann', room, 'room'); actors.push(ann);
		const bob = await openActor(browser, 'bob', room, 'room'); actors.push(bob);
		await ann.page.evaluate(() => window.__gapTest.move(1, 0));
		await expect(reader.page.getByTestId('cursors')).toHaveText(JSON.stringify([{ key: 'ann', x: 1, y: 0 }]));
		const topic = 'gap-room:' + room + ':cursors';
		await reader.page.evaluate(topic => window.__gapWire.arm({ mode: 'duplicate', topic, event: 'update', key: 'ann' }), topic);
		await ann.page.evaluate(() => window.__gapTest.move(5, 0));
		await reader.page.evaluate(() => window.__gapWire.waitFor('duplicated', 1));
		await expect(reader.page.getByTestId('cursors')).toHaveText(JSON.stringify([{ key: 'ann', x: 5, y: 0 }]));
		await reader.page.evaluate(topic => window.__gapWire.arm({ mode: 'swap', topic, event: 'update', key: 'ann' }), topic);
		await ann.page.evaluate(() => window.__gapTest.move(7, 0));
		await reader.page.evaluate(() => window.__gapWire.waitFor('held', 1));
		await ann.page.evaluate(() => window.__gapTest.move(9, 0));
		await reader.page.evaluate(() => window.__gapWire.waitFor('swapped', 1));
		await expect(reader.page.getByTestId('cursors')).toHaveText(JSON.stringify([{ key: 'ann', x: 9, y: 0 }]));
		await bob.page.evaluate(() => window.__gapTest.move(2, 0));
		await expect(reader.page.getByTestId('cursors')).toHaveText(JSON.stringify([{ key: 'ann', x: 9, y: 0 }, { key: 'bob', x: 2, y: 0 }]));
		await reader.page.evaluate(topic => window.__gapWire.arm({ mode: 'drop', topic, event: 'remove', key: 'ann' }), topic);
		await ann.page.evaluate(() => window.__gapTest.leave());
		await reader.page.evaluate(() => window.__gapWire.waitFor('dropped', 1, 10000));
		expect((await reader.page.evaluate(() => window.__gapTest.read())).cursors.some(entry => entry.key === 'ann')).toBe(true);
		const before = await reader.page.evaluate(() => window.__gapWire.sent().filter(frame => frame.rpc === 'gaps/board/__cursors' && frame.stream).length);
		await reconnect(reader.page);
		// Room cursor snapshots are intentionally empty: positions are ephemeral.
		await expect(reader.page.getByTestId('cursors')).toHaveText('[]');
		const requests = await reader.page.evaluate(() => window.__gapWire.sent().filter(frame => frame.rpc === 'gaps/board/__cursors' && frame.stream));
		expect(requests.length).toBeGreaterThan(before); expect(requests.at(-1).seq).toBeUndefined();
		await bob.page.evaluate(() => window.__gapTest.move(3, 0));
		await expect(reader.page.getByTestId('cursors')).toHaveText(JSON.stringify([{ key: 'bob', x: 3, y: 0 }]));
		const updates = (await reader.page.evaluate(() => window.__gapWire.observations())).flatMap(record => record.frames).filter(frame => frame.event === 'update');
		expect(updates).toHaveLength(3);
		expect(updates.every(frame => typeof frame.data._p === 'string' && Number.isSafeInteger(frame.data._n))).toBe(true);
	} finally { await releaseActors(actors); }
});
