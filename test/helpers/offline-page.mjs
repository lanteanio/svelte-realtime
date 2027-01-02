// A page with an offline queue in a process of its own, so that a test can kill
// it the way a crash does. Its store is a folder with one file per row, which
// is there for the next page. The real client and the installed adapter client.
//
// argv: <server url> <store folder> <ms that the clock is ahead> <replay strategy>

import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { frameTopic, installLossyWebSocket } from './lossy-websocket.js';
import { setRuntimeEnv } from '../../src/client-runtime.js';

const [url, folder, ahead, replay] = process.argv.slice(2);
const { link } = installLossyWebSocket();
setRuntimeEnv({ clock: {
	now: () => Date.now() + Number(ahead),
	wallEpoch: () => Date.now() + Number(ahead),
	monotonic: () => performance.now()
} });
const { connect } = await import('svelte-adapter-uws/client');
const client = await import('../../src/client.js');

const PATH = 'crash/edit';
const fileOf = (key) => join(folder, encodeURIComponent(key) + '.json');
const keysOf = (prefix) => readdirSync(folder).filter((name) => name.endsWith('.json')).map((name) => decodeURIComponent(name.slice(0, -5))).filter((key) => key.startsWith(prefix)).sort();
const store = {
	async getAll(prefix) { return keysOf(prefix).map((key) => ({ key, value: JSON.parse(readFileSync(fileOf(key), 'utf8')) })); },
	async put(key, value) {
		// A row is there in full or not at all.
		writeFileSync(fileOf(key) + '.new', JSON.stringify(value));
		renameSync(fileOf(key) + '.new', fileOf(key));
	},
	async delete(key) { rmSync(fileOf(key), { force: true }); },
	async clear(prefix) { for (const key of keysOf(prefix)) rmSync(fileOf(key), { force: true }); }
};

const reports = [];
connect({ url });
client.configure({ offline: {
	queue: true, persist: store, persistKey: 'ann', replay,
	onReplayError: (call, error) => { reports.push({ edit: call.args[0], code: error.code }); }
} });

process.on('message', async (/** @type {{ type: string, count?: number }} */ message) => {
	if (message.type === 'queue') {
		client.simulateOffline();
		for (let n = 1; n <= message.count; n++) client.__rpc(PATH)(n).catch(() => {});
		while (keysOf('q:').length < message.count) await new Promise((resolve) => setTimeout(resolve, 1));
		// The answers arrive at the machine, but this page never hears of them.
		const ids = new Set();
		let held = 0;
		link.inbound = (event, deliver) => {
			for (const frame of link.sent) if (frame.rpc === PATH) ids.add(frame.id);
			if (frameTopic(event) !== '__rpc' || !ids.has(JSON.parse(event.data).event)) return deliver();
			process.send({ type: 'held', count: ++held });
		};
		client.resumeOnline();
	} else if (message.type === 'drain') {
		while (keysOf('q:').length) await new Promise((resolve) => setTimeout(resolve, 1));
		process.send({ type: 'drained', reports });
	}
});
process.send({ type: 'ready' });
