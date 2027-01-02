import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { openActor, releaseActors } from './helpers.js';

async function drain(page) {
	// Together: between two attempts nothing uploads, but a call is pending.
	await expect.poll(() => page.evaluate(() => {
		const { pending, uploading } = window.__gapTest.read();
		return { pending, uploading };
	})).toEqual({ pending: 0, uploading: false });
}

test('built offline queue persists across reload and correlates lost, repeated and reordered native replies', async ({ browser }) => {
	const room = randomUUID(), actors = [];
	try {
		const reader = await openActor(browser, 'reader', room, 'queue'); actors.push(reader);
		const authority = await openActor(browser, 'authority-observer', room); actors.push(authority);
		await reader.page.evaluate(() => window.__gapTest.pause());
		await reader.page.evaluate(() => window.__gapTest.queue('persisted'));
		await reader.page.evaluate(() => window.__gapTest.waitPersisted('persisted'));
		const stored = await reader.page.evaluate(() => window.__gapTest.stored());
		expect(stored).toHaveLength(1); expect(stored[0].value.idempotencyKey).toBeTruthy();
		await reader.page.goto(process.env.REALTIME_GAP_BASE_URL + '/queue?' + new URLSearchParams({ room, offline: '1' }));
		await expect(reader.page.getByTestId('ready')).toHaveText('ready');
		await expect(reader.page.getByTestId('pending')).toHaveText('1');
		await reader.page.evaluate(() => window.__gapWire.arm({ topic: '__rpc', rpc: 'gaps/queued', mode: 'drop', key: 'persisted' }));
		await reader.page.evaluate(() => window.__gapTest.resume());
		await reader.page.evaluate(() => window.__gapWire.waitFor('dropped', 1));
		await reader.page.evaluate(() => window.__gapTest.pause());
		await reader.page.evaluate(() => window.__gapTest.resume());
		await drain(reader.page);
		const retried = await reader.page.evaluate(() => window.__gapWire.sent().filter(frame => frame.rpc === 'gaps/queued' && frame.args[1] === 'persisted'));
		expect(retried).toHaveLength(2);
		expect(retried[0].idempotencyKey).toBe(stored[0].value.idempotencyKey);
		expect(retried[1].idempotencyKey).toBe(retried[0].idempotencyKey);
		expect((await authority.page.evaluate(() => window.__gapTest.inspect())).effects).toBe(1);
		await reader.page.evaluate(() => window.__gapTest.pause());
		await reader.page.evaluate(() => window.__gapTest.queue('repeated'));
		await reader.page.evaluate(() => window.__gapTest.waitPersisted('repeated'));
		await reader.page.evaluate(() => window.__gapWire.arm({ topic: '__rpc', rpc: 'gaps/queued', mode: 'duplicate', key: 'repeated' }));
		await reader.page.evaluate(() => window.__gapTest.resume());
		await reader.page.evaluate(() => window.__gapWire.waitFor('duplicated', 1));
		await drain(reader.page);
		await reader.page.evaluate(() => window.__gapTest.pause());
		await reader.page.evaluate(() => { window.__gapTest.queue('first'); window.__gapTest.queue('second'); });
		await reader.page.evaluate(() => Promise.all([window.__gapTest.waitPersisted('first'), window.__gapTest.waitPersisted('second')]));
		await reader.page.evaluate(() => window.__gapWire.arm({ topic: '__rpc', rpc: 'gaps/queued', mode: 'swap' }));
		await reader.page.evaluate(() => window.__gapTest.resume());
		await reader.page.evaluate(() => window.__gapWire.waitFor('swapped', 1));
		await drain(reader.page);
		const result = await reader.page.evaluate(() => window.__gapTest.read());
		expect(result.settled.map(entry => entry.id).sort()).toEqual(['first', 'repeated', 'second']);
		expect(result.settled.every(entry => entry.row.id === entry.id)).toBe(true);
		expect(result.checkpoint).toMatchObject({ gapDetected: false, lastUploadedSeq: 4 });
		const actual = await authority.page.evaluate(() => window.__gapTest.inspect());
		expect(actual.effects).toBe(4);
		await expect(reader.page.getByTestId('rows')).toHaveText(JSON.stringify(actual.rows));
		expect((await reader.page.evaluate(() => window.__gapWire.observations())).length).toBe(4);
	} finally { await releaseActors(actors); }
});

test('a reconnect before the browser has released the lock of the cut upload sends the call again', async ({ browser }) => {
	const room = randomUUID(), owner = await openActor(browser, 'reader', room, 'queue');
	const { page } = owner;
	try {
		await page.evaluate(async () => {
			const request = navigator.locks.request.bind(navigator.locks);
			const released = new Promise(resolve => { window.releaseLock = resolve; });
			navigator.locks.request = async (name, options, run) => {
				await request(name, options, run);
				window.uploadEnded = true;
				await released;
			};
			const q = window.__gapTest;
			await q.pause(); q.queue('cut'); await q.waitPersisted('cut');
			window.__gapWire.arm({ topic: '__rpc', rpc: 'gaps/queued', mode: 'drop', key: 'cut' });
			q.resume(); await window.__gapWire.waitFor('dropped', 1);
			await q.pause();
		});
		await page.waitForFunction(() => window.uploadEnded);
		const requests = await page.evaluate(() => window.__gapWire.sent().length);
		await page.evaluate(() => window.__gapTest.resume());
		await page.waitForFunction(count => window.__gapWire.sent().slice(count).some(frame => frame.rpc === 'gaps/items'), requests);
		await page.evaluate(() => window.releaseLock());
		await drain(page);
		const sent = await page.evaluate(() => window.__gapWire.sent().filter(frame => frame.rpc === 'gaps/queued'));
		expect(sent).toHaveLength(2);
		expect(sent[1].idempotencyKey).toBe(sent[0].idempotencyKey);
	} finally { await releaseActors([owner]); }
});

test('native queue refusal followed by success keeps its upload gap until a clean drain', async ({ browser }) => {
	const actors = [], room = randomUUID();
	try {
		const reader = await openActor(browser, 'reader', room, 'queue'); actors.push(reader);
		const authority = await openActor(browser, 'authority-observer', room); actors.push(authority);
		await reader.page.evaluate(() => window.__gapTest.pause());
		await reader.page.evaluate(() => { window.__gapTest.queue('refused', true); window.__gapTest.queue('accepted'); });
		await reader.page.evaluate(() => Promise.all([window.__gapTest.waitPersisted('refused'), window.__gapTest.waitPersisted('accepted')]));
		await reader.page.evaluate(() => window.__gapTest.resume());
		await drain(reader.page);
		const first = await reader.page.evaluate(() => window.__gapTest.read());
		expect(first.checkpoint).toMatchObject({ gapDetected: true, lastUploadedSeq: 2 });
		expect(first.settled.find(entry => entry.id === 'refused')).toMatchObject({ code: 'TEST_FAIL' });
		expect((await authority.page.evaluate(() => window.__gapTest.inspect())).effects).toBe(1);
		await reader.page.evaluate(() => window.__gapTest.pause());
		await reader.page.evaluate(() => window.__gapTest.queue('clean'));
		await reader.page.evaluate(() => window.__gapTest.waitPersisted('clean'));
		await reader.page.evaluate(() => window.__gapTest.resume());
		await drain(reader.page);
		expect((await reader.page.evaluate(() => window.__gapTest.read())).checkpoint).toMatchObject({ gapDetected: false, lastUploadedSeq: 3 });
		expect((await authority.page.evaluate(() => window.__gapTest.inspect())).effects).toBe(2);
	} finally { await releaseActors(actors); }
});

for (const wrapper of ['spread', 'delegate']) test('two tabs keep both queued writes and replay once with a ' + wrapper + ' wrapper', async ({ browser }) => {
	const actors = [], room = randomUUID();
	try {
		const params = wrapper === 'delegate' ? { delegate: '1' } : {};
		const tab1 = await openActor(browser, 'reader', room, 'queue', params); actors.push(tab1);
		const authority = await openActor(browser, 'authority-observer', room); actors.push(authority);
		const tab2 = await tab1.context.newPage();
		const queueUrl = process.env.REALTIME_GAP_BASE_URL + '/queue?' + new URLSearchParams({ room, ...params });
		await tab2.goto(queueUrl);
		await expect(tab2.getByTestId('ready')).toHaveText('ready');

		await Promise.all([
			tab1.page.evaluate(() => window.__gapTest.pause()),
			tab2.evaluate(() => window.__gapTest.pause())
		]);
		await Promise.all([
			tab1.page.evaluate(() => window.__gapTest.queue('from-tab-1')),
			tab2.evaluate(() => window.__gapTest.queue('from-tab-2'))
		]);
		await Promise.all([
			tab1.page.evaluate(() => window.__gapTest.waitPersisted('from-tab-1')),
			tab2.evaluate(() => window.__gapTest.waitPersisted('from-tab-2'))
		]);

		const stored = await tab1.page.evaluate(() => window.__gapTest.stored());
		expect(stored).toHaveLength(2);
		expect(new Set(stored.map(entry => entry.key)).size).toBe(2);
		expect(stored.map(entry => entry.value.args[1]).sort()).toEqual(['from-tab-1', 'from-tab-2']);

		// Reload tab 1 offline to confirm both rows survive in real IndexedDB.
		await tab1.page.goto(queueUrl + '&offline=1');
		await expect(tab1.page.getByTestId('ready')).toHaveText('ready');
		await expect(tab1.page.getByTestId('pending')).toHaveText('2');

		// Hold the real lock until both pages have requested it. Otherwise a fast
		// reply can mask a missing lock even when counting the outgoing frames.
		const lockName = 'svelte-realtime:offline-flush:' + room;
		await tab1.page.evaluate(name => new Promise((resolve, reject) => {
			navigator.locks.request(name, () => new Promise(release => {
				window.releaseDrain = release;
				resolve();
			})).catch(reject);
		}), lockName);
		await Promise.all([
			tab1.page.evaluate(() => window.__gapTest.resume()),
			tab2.evaluate(() => window.__gapTest.resume())
		]);
		await expect.poll(() => tab1.page.evaluate(async name =>
			(await navigator.locks.query()).pending.filter(lock => lock.name === name).length, lockName
		)).toBe(2);
		await tab1.page.evaluate(() => window.releaseDrain());
		await Promise.all([drain(tab1.page), drain(tab2)]);
		const sent = (await Promise.all([tab1.page, tab2].map(page => page.evaluate(() =>
			window.__gapWire.sent().filter(f => f.rpc === 'gaps/queued').map(f => f.args[1])
		)))).flat();
		expect(sent.sort()).toEqual(['from-tab-1', 'from-tab-2']);
		expect((await tab2.evaluate(() => window.__gapTest.read())).settled).toMatchObject([{ row: { id: 'from-tab-2' } }]);

		const actual = await authority.page.evaluate(() => window.__gapTest.inspect());
		expect(actual.effects).toBe(2);
		expect(actual.rows.map(row => row.id).sort()).toEqual(['from-tab-1', 'from-tab-2']);
		expect(await tab1.page.evaluate(() => window.__gapTest.stored())).toEqual([]);
	} finally { await releaseActors(actors); }
});

test('a failed keys scan drains local writes and leaves restored rows for the next open', async ({ browser }) => {
	const room = randomUUID(), owner = await openActor(browser, 'reader', room, 'queue');
	const { page } = owner;
	try {
		await page.evaluate(async () => {
			await window.__gapTest.pause();
			window.__gapTest.queue('restored');
			await window.__gapTest.waitPersisted('restored');
		});
		await page.goto(page.url() + '&offline=1');
		await expect(page.getByTestId('pending')).toHaveText('1');
		await page.evaluate(async () => {
			const q = window.__gapTest;
			q.queue('fresh');
			await q.waitPersisted('fresh');
			q.failReads(); q.resume();
		});
		await expect(page.getByTestId('settled')).toContainText('"row":{"id":"fresh"');
		await expect(page.getByTestId('pending')).toHaveText('1');
		await expect(page.getByTestId('uploading')).toHaveText('false');
		expect(await page.evaluate(() => window.__gapTest.failedReads())).toBe(1);
		expect(await page.evaluate(() => window.__gapTest.stored())).toMatchObject([{ value: { args: [room, 'restored', false] } }]);
		await page.evaluate(async () => {
			const q = window.__gapTest;
			await q.pause(); q.restoreReads(); q.resume();
		});
		await drain(page);
		expect(await page.evaluate(() => window.__gapWire.sent().filter(f => f.rpc === 'gaps/queued').map(f => f.args[1]))).toEqual(['fresh', 'restored']);
	} finally { await releaseActors([owner]); }
});

test('a peer returns the real reply and refusal to the originating tab', async ({ browser }) => {
	const room = randomUUID(), owner = await openActor(browser, 'reader', room, 'queue');
	try {
		await owner.page.evaluate(async () => {
			const q = window.__gapTest;
			await q.pause();
			q.queue('accepted'); q.queue('refused', true);
			await Promise.all([q.waitPersisted('accepted'), q.waitPersisted('refused')]);
		});
		const peer = await owner.context.newPage();
		await peer.goto(process.env.REALTIME_GAP_BASE_URL + '/queue?' + new URLSearchParams({ room, offline: '1' }));
		await expect(peer.getByTestId('pending')).toHaveText('2');
		await peer.evaluate(() => window.__gapTest.resume());
		await drain(peer);
		await owner.page.evaluate(() => window.__gapTest.resume());
		await drain(owner.page);
		const result = await owner.page.evaluate(() => window.__gapTest.read());
		expect(result.settled).toEqual(expect.arrayContaining([
			expect.objectContaining({ id: 'accepted', row: expect.objectContaining({ id: 'accepted' }) }),
			{ id: 'refused', code: 'TEST_FAIL' }
		]));
		expect(await owner.page.evaluate(() => window.__gapWire.sent().filter(f => f.rpc === 'gaps/queued'))).toHaveLength(0);
		expect(await owner.page.evaluate(() => window.__gapTest.failures())).toEqual([{ code: 'TEST_FAIL', details: { id: 'refused' } }]);
	} finally { await releaseActors([owner]); }
});

test('a waiting owner honors the retry time stored by a peer', async ({ browser }) => {
	const room = randomUUID(), owner = await openActor(browser, 'reader', room, 'queue');
	const { page } = owner;
	try {
		await page.evaluate(async () => {
			const q = window.__gapTest;
			await q.pause(); q.queue('busy', 'busy');
			await q.waitPersisted('busy');
		});
		const peer = await owner.context.newPage();
		await peer.goto(process.env.REALTIME_GAP_BASE_URL + '/queue?' + new URLSearchParams({ room, offline: '1' }));
		await expect(peer.getByTestId('pending')).toHaveText('1');
		await peer.evaluate(() => window.__gapTest.resume());
		await expect.poll(() => peer.evaluate(async () => (await window.__gapTest.stored())[0]?.value.retryAt > Date.now())).toBe(true);
		const lock = 'svelte-realtime:offline-flush:' + room;
		await page.evaluate(name => new Promise(resolve => {
			navigator.locks.request(name, () => new Promise(release => {
				window.releaseDrain = release;
				window.__gapTest.resume(); resolve();
			}));
		}), lock);
		await expect.poll(() => page.evaluate(async name => (await navigator.locks.query()).pending.some(l => l.name === name), lock)).toBe(true);
		await page.evaluate(async name => {
			window.releaseDrain();
			await navigator.locks.request(name, () => {});
		}, lock);
		expect(await page.evaluate(() => window.__gapWire.sent().filter(f => f.rpc === 'gaps/queued'))).toHaveLength(0);
		await expect(page.getByTestId('pending')).toHaveText('1');
	} finally { await releaseActors([owner]); }
});

/** Change the stored calls of a room behind the page's back, as if days had passed. */
function age(page, change) {
	return page.evaluate(async change => {
		const db = await new Promise((resolve, reject) => {
			const request = indexedDB.open('svelte-realtime');
			request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
		});
		const rows = await window.__gapTest.stored();
		await new Promise((resolve, reject) => {
			const tx = db.transaction('offline', 'readwrite');
			tx.oncomplete = resolve; tx.onabort = () => reject(tx.error);
			for (const { key, value } of rows) {
				for (const [field, by] of Object.entries(change)) if (field in value) value[field] = typeof by === 'number' ? value[field] - by : by;
				tx.objectStore('offline').put(value, key);
			}
		});
		db.close();
	}, change);
}
const DAY = 24 * 60 * 60 * 1000;

for (const [what, parameters, tabs] of [['the next page', {}, 1], ['one of two tabs that open at once', {}, 2], ['a page with a store around IndexedDB', { delegate: '1' }, 1]]) {
	test('a call that expired while the page was closed is reported by ' + what, async ({ browser }) => {
		const room = randomUUID(), owner = await openActor(browser, 'reader', room, 'queue'), { page } = owner;
		try {
			await page.evaluate(async () => { const q = window.__gapTest; await q.pause(); q.queue('old'); await q.waitPersisted('old'); });
			await age(page, { queuedAt: 8 * DAY, expiresAt: 8 * DAY });
			const pages = [page];
			while (pages.length < tabs) pages.push(await owner.context.newPage());
			await Promise.all(pages.map(async tab => {
				await tab.goto(process.env.REALTIME_GAP_BASE_URL + '/queue?' + new URLSearchParams({ room, offline: '1', ...parameters }));
				await expect(tab.getByTestId('ready')).toHaveText('ready');
				await expect.poll(() => tab.evaluate(() => window.__gapTest.read().persistence.status)).toBe('ready');
			}));
			const failures = (await Promise.all(pages.map(tab => tab.evaluate(() => window.__gapTest.failures())))).flat();
			expect(failures).toMatchObject([{ code: 'STALE' }]);
			expect(await page.evaluate(() => window.__gapTest.stored())).toEqual([]);
			for (const tab of pages) expect(await tab.evaluate(() => window.__gapWire.sent().filter(f => f.rpc === 'gaps/queued'))).toEqual([]);
		} finally { await releaseActors([owner]); }
	});
}

test('a call whose answer was lost before the page closed is not run again once the server forgot it', async ({ browser }) => {
	const room = randomUUID(), actors = [];
	const sent = page => page.evaluate(() => window.__gapWire.sent().filter(f => f.rpc === 'gaps/queued'));
	try {
		const reader = await openActor(browser, 'reader', room, 'queue'); actors.push(reader);
		const authority = await openActor(browser, 'authority-observer', room); actors.push(authority);
		const { page } = reader;
		await page.evaluate(async () => {
			const q = window.__gapTest;
			await q.pause(); q.queue('sent'); await q.waitPersisted('sent');
			window.__gapWire.arm({ topic: '__rpc', rpc: 'gaps/queued', mode: 'drop', key: 'sent' });
			q.resume(); await window.__gapWire.waitFor('dropped', 1);
			await q.pause();
		});
		const [stored] = await page.evaluate(() => window.__gapTest.stored());
		expect(stored.value.sentAt).toBeGreaterThanOrEqual(stored.value.queuedAt);
		const [time, ...rest] = stored.value.since.split('.');
		const since = [(parseInt(time, 36) - 3 * DAY).toString(36), ...rest].join('.');
		// Another key stands for a result the server no longer has.
		await age(page, { queuedAt: 3 * DAY, since, idempotencyKey: 'forgotten' });
		await page.goto(process.env.REALTIME_GAP_BASE_URL + '/queue?' + new URLSearchParams({ room, offline: '1' }));
		await expect(page.getByTestId('pending')).toHaveText('1');
		await page.evaluate(() => window.__gapTest.resume());
		await drain(page);
		await expect.poll(() => page.evaluate(() => window.__gapTest.failures())).toMatchObject([{ code: 'IDEMPOTENCY_KEY_EXPIRED' }]);
		expect((await sent(page))[0].retry).toMatchObject({ since });
		expect((await authority.page.evaluate(() => window.__gapTest.inspect())).effects).toBe(1);

		// One of the same age that never left the page runs.
		await page.evaluate(async () => { const q = window.__gapTest; await q.pause(); q.queue('unsent'); await q.waitPersisted('unsent'); });
		await age(page, { queuedAt: 3 * DAY, idempotencyKey: 'new' });
		await page.goto(process.env.REALTIME_GAP_BASE_URL + '/queue?' + new URLSearchParams({ room, offline: '1' }));
		await expect(page.getByTestId('pending')).toHaveText('1');
		await page.evaluate(() => window.__gapTest.resume());
		await drain(page);
		expect((await sent(page))[0].retry).not.toHaveProperty('since');
		expect((await authority.page.evaluate(() => window.__gapTest.inspect())).effects).toBe(2);
		expect(await page.evaluate(() => window.__gapTest.failures())).toEqual([]);
	} finally { await releaseActors(actors); }
});

test('two tabs show the same gap, and the same end of it', async ({ browser }) => {
	const room = randomUUID(), owner = await openActor(browser, 'reader', room, 'queue'), { page } = owner;
	const url = process.env.REALTIME_GAP_BASE_URL + '/queue?' + new URLSearchParams({ room });
	const checkpoint = tab => tab.evaluate(() => window.__gapTest.read().checkpoint);
	try {
		await page.evaluate(async () => {
			const q = window.__gapTest;
			await q.pause(); q.queue('refused', true); q.queue('second');
			await Promise.all([q.waitPersisted('refused'), q.waitPersisted('second')]);
		});
		const peer = await owner.context.newPage();
		await peer.goto(url);
		await expect(page.getByTestId('pending')).toHaveText('0');
		await drain(peer);
		for (const tab of [peer, page]) await expect.poll(() => checkpoint(tab)).toEqual({ lastUploadedSeq: 2, gapDetected: true });
		await peer.goto('about:blank');
		await page.evaluate(async () => { const q = window.__gapTest; q.queue('third'); await q.waitPersisted('third'); });
		await peer.goto(url);
		await expect(page.getByTestId('pending')).toHaveText('0');
		await drain(peer);
		for (const tab of [peer, page]) await expect.poll(() => checkpoint(tab)).toEqual({ lastUploadedSeq: 3, gapDetected: false });
	} finally { await releaseActors([owner]); }
});

test('a missing row reports an unknown outcome and leaves a gap before a later success', async ({ browser }) => {
	const room = randomUUID(), owner = await openActor(browser, 'reader', room, 'queue');
	try {
		await owner.page.evaluate(async () => {
			const q = window.__gapTest;
			await q.pause();
			q.queue('missing'); await q.waitPersisted('missing');
			await q.removeRows();
			q.queue('next'); await q.waitPersisted('next');
			q.resume();
		});
		await drain(owner.page);
		const result = await owner.page.evaluate(() => window.__gapTest.read());
		expect(result.settled).toMatchObject([{ id: 'missing', code: 'OFFLINE_OUTCOME_UNKNOWN' }, { row: { id: 'next' } }]);
		expect(result.checkpoint).toMatchObject({ lastUploadedSeq: 2, gapDetected: true });
		expect(await owner.page.evaluate(() => window.__gapTest.failures())).toMatchObject([{ code: 'OFFLINE_OUTCOME_UNKNOWN' }]);
	} finally { await releaseActors([owner]); }
});

for (const action of ['clear', 'removeRows', 'failReads']) test('offline caller sees the outcome after ' + action, async ({ browser }) => {
	const room = randomUUID(), owner = await openActor(browser, 'reader', room, 'queue');
	try {
		await owner.page.evaluate(async () => {
			await window.__gapTest.pause();
			window.__gapTest.queue('local');
			await window.__gapTest.waitPersisted('local');
		});
		if (action === 'clear') {
			const peer = await owner.context.newPage();
			await peer.goto(process.env.REALTIME_GAP_BASE_URL + '/queue?' + new URLSearchParams({ room, offline: '1' }));
			await expect(peer.getByTestId('pending')).toHaveText('1');
			await peer.evaluate(() => window.__gapTest.clear());
		} else await owner.page.evaluate(action => window.__gapTest[action](), action);
		await owner.page.evaluate(() => window.__gapTest.resume());
		await drain(owner.page);
		const result = await owner.page.evaluate(() => window.__gapTest.read());
		if (action === 'failReads') expect(result.settled).toMatchObject([{ id: 'local', row: { id: 'local' } }]);
		else expect(result.settled).toEqual([{ id: 'local', code: action === 'clear' ? 'OFFLINE_CLEARED' : 'OFFLINE_OUTCOME_UNKNOWN' }]);
	} finally { await releaseActors([owner]); }
});
