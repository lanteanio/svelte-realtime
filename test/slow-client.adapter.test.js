// A page that stops reading for a while keeps its connection, and the server
// skips what no longer fits into the send buffer. The page has to end with the
// rows of the server, although nothing more is published.

import net from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { __register, live, publish } from '../src/server.js';
import { adapterNewerThan } from './helpers/adapter-features.js';
import { cleanups, openTab, start, stopAll } from './helpers/example-app.js';

afterEach(stopAll);

/** A line to the server that can stop to deliver, as a phone in a tunnel does. */
async function openLine(target) {
	const { port } = new URL(target);
	const ends = [];
	const relay = net.createServer((page) => {
		const server = net.connect(Number(port), '127.0.0.1');
		ends.push({ page, server });
		page.pipe(server).pipe(page);
		for (const [end, other] of [[page, server], [server, page]]) {
			end.on('error', () => {});
			end.on('close', () => other.destroy());
		}
	});
	await new Promise((resolve) => { relay.listen(0, '127.0.0.1', resolve); });
	cleanups.push(() => {
		for (const { page, server } of ends) { page.destroy(); server.destroy(); }
		relay.close();
	});
	return {
		wsUrl: target.replace(port, String(relay.address().port)),
		stop() { for (const { page, server } of ends) server.unpipe(page).pause(); },
		go() { for (const { page, server } of ends) server.pipe(page); }
	};
}

const pad = 'x'.repeat(60_000);
const plain = (rows) => rows?.map(({ id, n }) => ({ id, n }));

// Through this version the server tells nobody that it has skipped events.
it.runIf(adapterNewerThan('0.6.0-next.99'))('brings a page up to date that was too slow for its streams', async () => {
	const rows = new Map(Array.from({ length: 20 }, (_, id) => [id, { id, n: 0 }]));
	const all = () => [...rows.values()];
	const loads = {};
	const load = (name, read) => async () => { loads[name] = (loads[name] ?? 0) + 1; return read(); };
	const newest = () => all().slice(-3).reverse();
	const total = () => all().reduce((sum, { n }) => sum + n, 0);
	const declare = (name, options, read) => __register('slow/' + name, live.public(live.stream('slow-' + name, load(name, read), options)));
	declare('rows', { merge: 'crud', key: 'id' }, all);
	declare('replayed', { merge: 'crud', key: 'id', replay: true }, all);
	declare('total', { merge: 'set' }, total);
	declare('newest', { merge: 'latest', max: 3 }, newest);
	const board = live.room({ topic: (ctx, id) => 'slow-board:' + id, topicArgs: 1, init: load('board', all), merge: 'crud', key: 'id' });
	__register('slow/board/__data', live.public(board.__dataStream), 'slow');

	const server = await start();
	server.platform.replay = createReplay({ size: 1000 });
	const line = await openLine(server.wsUrl);
	const open = async (target, user) => {
		const tab = await openTab(target, user);
		const page = {
			rows: tab.watch(tab.__stream('slow/rows', { merge: 'crud', key: 'id' })),
			replayed: tab.watch(tab.__stream('slow/replayed', { merge: 'crud', key: 'id', replay: true })),
			total: tab.watch(tab.__stream('slow/total', { merge: 'set' })),
			newest: tab.watch(tab.__stream('slow/newest', { merge: 'latest', max: 3 })),
			board: tab.watch(tab.__stream('slow/board/__data', { merge: 'crud', key: 'id' }, true)('b1'))
		};
		const shown = () => ({
			rows: plain(page.rows.value), replayed: plain(page.replayed.value), total: page.total.value,
			board: plain(page.board.value), newest: page.newest.value?.length
		});
		return shown;
	};
	const right = () => ({ rows: all(), replayed: all(), total: total(), board: all(), newest: 3 });
	const quick = await open(server, 'quick');
	const slow = await open(line, 'slow');
	await expect.poll(quick).toEqual(right());
	await expect.poll(slow).toEqual(right());
	const before = { ...loads };

	/** @type {any} */
	let socket;
	server.platform.forEachSubscriber('slow-rows', (ws) => { if (ws.getUserData().id === 'slow') socket = ws; });
	const change = (id, size) => {
		const row = { id, n: rows.get(id).n + 1 };
		rows.set(id, row);
		const data = { ...row, pad: size };
		publish('slow-rows', 'updated', data);
		publish('slow-replayed', 'updated', data);
		publish('slow-board:b1', 'updated', data);
		publish('slow-newest', 'created', data);
		publish('slow-total', 'set', total());
	};
	line.stop();
	for (let i = 0, skipped = 0; skipped < 40; i++) {
		if (i === 2000) throw new Error('The send buffer never got full');
		if (server.platform.bufferedAmount(socket) > 1024 * 1024) skipped++;
		change(i % 20, pad);
		// The quick page runs in this process too and has to keep up.
		if (i % 5 === 4) await expect.poll(() => quick().total).toBe(total());
	}
	// Small events of one turn, of which uWebSockets reports the first one only.
	for (let id = 0; id < 20; id++) change(id, '');
	rows.delete(7);
	for (const topic of ['slow-rows', 'slow-replayed', 'slow-board:b1']) publish(topic, 'deleted', { id: 7 });
	publish('slow-total', 'set', total());
	await expect.poll(quick).toEqual(right());
	expect(loads).toEqual(before);

	line.go();
	await expect.poll(slow, { timeout: 20_000 }).toEqual(right());
	// Only the slow page has loaded its streams again.
	expect(quick()).toEqual(right());
	for (const name of ['rows', 'total', 'newest', 'board']) expect(loads[name] - before[name], name).toBeGreaterThanOrEqual(1);
}, 90_000);
