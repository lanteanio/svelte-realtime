import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { openActor, releaseActors } from './helpers.js';

const subscriptions = page => page.evaluate(() => window.__gapWire.sent().filter(frame => frame.rpc === 'gaps/items' && frame.stream));

async function confirmedCursor(page) {
	const cursor = await page.evaluate(() => {
		const request = window.__gapWire.sent().find(frame => frame.rpc === 'gaps/items' && frame.stream);
		for (const frame of window.__gapWire.received()) {
			if (frame.topic !== '__rpc') continue;
			const answer = frame.event === request?.id ? frame.data : frame.data?.batch?.find(item => item.id === request?.id);
			if (answer?.ok === true) return { seq: answer.seq, epoch: answer.epoch };
		}
		return null;
	});
	expect(cursor?.seq).toBeGreaterThan(0);
	expect(Number.isSafeInteger(cursor?.epoch)).toBe(true);
	return cursor;
}

test('native short outage retains its actual replay cursor and applies the real missed frame', async ({ browser }) => {
	const actors = [], room = randomUUID();
	try {
		const writer = await openActor(browser, 'writer', room); actors.push(writer);
		const a = await writer.page.evaluate(() => window.__gapTest.write('a', 'before'));
		const reader = await openActor(browser, 'reader', room, 'gaps', { age: '60000' }); actors.push(reader);
		await reader.page.evaluate(row => window.__gapTest.waitRows([row]), a);
		const cursor = await confirmedCursor(reader.page);
		const before = await writer.page.evaluate(() => window.__gapTest.inspect());
		await reader.page.evaluate(() => window.__gapTest.pause());
		const b = await writer.page.evaluate(() => window.__gapTest.write('b', 'missed'));
		await reader.page.evaluate(() => window.__gapTest.resume());
		await reader.page.evaluate(rows => window.__gapTest.waitRows(rows), [a, b]);
		expect((await subscriptions(reader.page)).at(-1)).toMatchObject(cursor);
		const replies = await reader.page.evaluate(() => window.__gapWire.received().filter(frame => frame.topic === '__rpc' && frame.data?.replay === true));
		expect(replies.some(frame => frame.data.data.some(event => event.data?.id === 'b'))).toBe(true);
		expect((await writer.page.evaluate(() => window.__gapTest.inspect())).loads).toBe(before.loads);
	} finally { await releaseActors(actors); }
});

for (const grace of [false, true]) test('native cursor trust expiry replaces time-pruned data' + (grace ? ' after grace reacquire' : ' after reconnect'), async ({ browser }) => {
	const actors = [], room = randomUUID();
	try {
		const writer = await openActor(browser, 'writer', room); actors.push(writer);
		const a = await writer.page.evaluate(() => window.__gapTest.write('a', 'expired'));
		const reader = await openActor(browser, 'reader', room, 'gaps', { clock: true, age: '1000', grace: grace ? '60000' : '0' }); actors.push(reader);
		await reader.page.evaluate(row => window.__gapTest.waitRows([row]), a);
		await confirmedCursor(reader.page);
		const beforeRequests = (await subscriptions(reader.page)).length;
		const before = await writer.page.evaluate(() => window.__gapTest.inspect());
		await reader.page.evaluate(grace => grace ? window.__gapTest.pauseView() : window.__gapTest.pause(), grace);
		await writer.page.evaluate(() => window.__gapTest.expire('a'));
		const b = await writer.page.evaluate(() => window.__gapTest.write('b', 'fresh'));
		await reader.page.clock.fastForward(1500);
		await reader.page.evaluate(grace => grace ? window.__gapTest.resumeView() : window.__gapTest.resume(), grace);
		await reader.page.evaluate(row => window.__gapTest.waitRows([row]), b);
		const requests = await subscriptions(reader.page);
		expect(requests.length).toBeGreaterThan(beforeRequests); expect(requests.at(-1).seq).toBeUndefined();
		expect((await writer.page.evaluate(() => window.__gapTest.inspect())).loads).toBeGreaterThan(before.loads);
		await expect(reader.page.getByTestId('rows')).toHaveText(JSON.stringify([b]));
	} finally { await releaseActors(actors); }
});

test('native replay retention miss forces a loader snapshot while a retained cursor is still young', async ({ browser }) => {
	const actors = [], room = randomUUID();
	try {
		const writer = await openActor(browser, 'writer', room); actors.push(writer);
		const a = await writer.page.evaluate(() => window.__gapTest.write('a', 'old'));
		const reader = await openActor(browser, 'reader', room, 'gaps', { age: '60000' }); actors.push(reader);
		await reader.page.evaluate(row => window.__gapTest.waitRows([row]), a);
		const cursor = await confirmedCursor(reader.page);
		const before = await writer.page.evaluate(() => window.__gapTest.inspect());
		await reader.page.evaluate(() => window.__gapTest.pause());
		await writer.page.evaluate(() => window.__gapTest.remove('a'));
		let newest;
		for (let index = 0; index < 6; index++) newest = await writer.page.evaluate(value => window.__gapTest.write('b', value), index);
		await reader.page.evaluate(() => window.__gapTest.resume());
		await reader.page.evaluate(row => window.__gapTest.waitRows([row]), newest);
		expect((await subscriptions(reader.page)).at(-1)).toMatchObject(cursor);
		expect((await writer.page.evaluate(() => window.__gapTest.inspect())).loads).toBeGreaterThan(before.loads);
		await expect(reader.page.getByTestId('rows')).toHaveText(JSON.stringify([newest]));
	} finally { await releaseActors(actors); }
});

test('a live jump cannot move the application cursor past a dropped edit', async ({ browser }) => {
	const actors = [], room = randomUUID();
	try {
		const reader = await openActor(browser, 'reader', room, 'gaps', { kind: 'journal', age: '60000' }); actors.push(reader);
		const writer = await openActor(browser, 'writer', room, 'gaps', { kind: 'journal' }); actors.push(writer);
		const add = id => writer.page.evaluate(id => window.__gapTest.write(id), id);
		const wait = ids => reader.page.evaluate(ids => window.__gapTest.waitRows(ids.map(id => ({ id }))), ids);
		const requests = () => reader.page.evaluate(() => window.__gapWire.sent().filter(m => m.rpc === 'gaps/journal' && m.stream));
		await add(10);
		await wait([10]);
		await reader.page.evaluate(topic => window.__gapWire.arm({ topic, mode: 'drop' }), 'journal:' + room);
		await add(11);
		await reader.page.evaluate(() => window.__gapWire.waitFor('dropped', 1));
		await add(12);
		await expect.poll(() => reader.page.evaluate(() => window.__gapTest.read().some(row => row.id === 12))).toBe(true);
		await reader.page.evaluate(() => { window.__gapTest.pause(); window.__gapTest.resume(); });
		await expect.poll(async () => (await requests()).length).toBeGreaterThan(1);
		expect((await requests()).at(-1).seq).toBeUndefined();
		await wait([10, 11, 12]);
		// Log answers can legitimately have holes. The confirmed terminal
		// sequence remains usable for a second incremental resume.
		await add(13);
		await wait([10, 11, 12, 13]);
		await reader.page.evaluate(() => window.__gapTest.pause());
		await add(21); await add(55);
		await reader.page.evaluate(() => window.__gapTest.resume());
		await wait([10, 11, 12, 13, 21, 55]);
		expect((await requests()).at(-1).seq).toBe(13);
		await reader.page.evaluate(() => window.__gapTest.pause());
		await add(89);
		await reader.page.evaluate(() => window.__gapTest.resume());
		await wait([10, 11, 12, 13, 21, 55, 89]);
		expect((await requests()).at(-1).seq).toBe(55);
	} finally { await releaseActors(actors); }
});
