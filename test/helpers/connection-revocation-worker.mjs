import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { live, realtime } from '../../src/server.js';
import { mockContractPlatform } from './mock-platform.js';

const serverModuleUrl = pathToFileURL(resolve(import.meta.dirname, '../../src/server.js')).href;
const sharedProcessId = 'cluster-proc-shared-1';
const otherProcessId = 'cluster-proc-other-2';

const workerCode = `
	import { parentPort, workerData } from 'node:worker_threads';
	const { pushHooks, _resetRevocationRegistry } = await import(workerData.serverModuleUrl);
	const platform = {
		processId: workerData.processId,
		authorizeWireSubscribe: () => 'strict'
	};
	const closedEvents = [];
	const wsAlice = {
		getUserData: () => ({ userId: 'alice', sessionId: 'worker-sess-a' }),
		end(code, reason) {
			closedEvents.push({ user: 'alice', code, reason });
			parentPort.postMessage({ type: 'closed', user: 'alice', code, reason });
		}
	};
	const wsBob = {
		getUserData: () => ({ userId: 'bob', sessionId: 'worker-sess-b' }),
		end(code, reason) {
			closedEvents.push({ user: 'bob', code, reason });
			parentPort.postMessage({ type: 'closed', user: 'bob', code, reason });
		}
	};
	pushHooks.open(wsAlice, { platform });
	pushHooks.open(wsBob, { platform });
	parentPort.on('message', (msg) => {
		if (msg === 'inspect') {
			parentPort.postMessage({ type: 'state', closedEvents });
		} else if (msg === 'exit') {
			_resetRevocationRegistry();
			process.exit(0);
		}
	});
	parentPort.postMessage({ type: 'ready' });
`;

function spawnWorker(processId) {
	return new Promise((resolveReady, rejectReady) => {
		const w = new Worker(workerCode, {
			eval: true,
			workerData: { serverModuleUrl, processId }
		});
		w.once('error', rejectReady);
		const onMsg = (msg) => {
			if (msg?.type === 'ready') {
				w.off('message', onMsg);
				resolveReady(w);
			}
		};
		w.on('message', onMsg);
	});
}

const siblingWorker = await spawnWorker(sharedProcessId);
const otherWorker = await spawnWorker(otherProcessId);

try {
	const siblingClosed = new Promise((res, rej) => {
		const timer = setTimeout(() => rej(new Error('Timed out waiting for sibling worker revoke')), 3000);
		siblingWorker.on('message', (msg) => {
			if (msg?.type === 'closed') {
				clearTimeout(timer);
				res(msg);
			}
		});
	});

	// Bind main thread to the shared processId and revoke alice (zero local sockets here).
	await realtime().init({ platform: mockContractPlatform({ processId: sharedProcessId }) });
	const res = await live.revoke({ userId: 'alice' }, { reason: 'user_banned' });
	assert.deepEqual(res, { closed: 0, relayed: false, reason: 'user_banned' });

	const closedMsg = await siblingClosed;
	assert.deepEqual(closedMsg, { type: 'closed', user: 'alice', code: 4403, reason: 'user_banned' });

	// Give the other processId worker time to prove it was untouched, and verify bob stayed open.
	await new Promise((r) => setTimeout(r, 50));
	const otherState = await new Promise((res) => {
		otherWorker.once('message', res);
		otherWorker.postMessage('inspect');
	});
	assert.deepEqual(otherState, { type: 'state', closedEvents: [] });

	const siblingState = await new Promise((res) => {
		siblingWorker.once('message', res);
		siblingWorker.postMessage('inspect');
	});
	assert.deepEqual(siblingState.closedEvents, [{ user: 'alice', code: 4403, reason: 'user_banned' }]);
} finally {
	siblingWorker.postMessage('exit');
	otherWorker.postMessage('exit');
	await Promise.all([
		new Promise((r) => siblingWorker.once('exit', r)),
		new Promise((r) => otherWorker.once('exit', r))
	]);
}
