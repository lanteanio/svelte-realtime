// @ts-check
import { state } from './state.js';
import { hasPlatformCapability } from './platform-contract.js';
import { setImmediateTimer } from '../shared/runtime.js';
import { _isShuttingDown } from './lifecycle.js';
import { emitRuntimeFailure } from './runtime-failure.js';

/** @type {WeakSet<object>} */
const wired = new WeakSet();
let failureReported = false;

/** @typedef {import('svelte-adapter-uws-extensions/redis/topic-broadcast').TopicBroadcast} TopicBroadcast */
/** @returns {(import('svelte-adapter-uws').Platform & { topicBroadcast?: TopicBroadcast }) | null} */
function capturedPlatform() {
	return state.cronPlatform;
}

/**
 * An app can assign the coordinator just after awaiting init. Start its Redis
 * subscription before the first visitor, even when the app omits the open hook.
 * @param {object} platform
 */
export function _startTopicBroadcast(platform) {
	function register() {
		if (platform !== state.cronPlatform || _isShuttingDown(platform)) return;
		_tryTopicBroadcast();
	}
	register();
	setImmediateTimer(register)?.unref?.();
}

/**
 * A broken coordinator must not fail init or turn visitors away. Every
 * connection retries, so one outage is reported once.
 */
export function _tryTopicBroadcast() {
	try {
		_ensureTopicBroadcastWired();
		failureReported = false;
	} catch (error) {
		if (failureReported) return;
		failureReported = true;
		emitRuntimeFailure({
			component: 'server.push', event: 'topic-broadcast.registration.failed', severity: 'error',
			message: 'Could not start the topic broadcast coordinator. The next connection or topic broadcast will retry.'
		}, { error });
	}
}

/**
 * Register once per coordinator so workers that never send can receive
 * broadcasts too. The coordinator serves both local and remote requests.
 */
export function _ensureTopicBroadcastWired() {
	const cluster = capturedPlatform()?.topicBroadcast;
	if (!cluster || typeof cluster.broadcast !== 'function') return;
	if (typeof cluster.onRequest !== 'function' || wired.has(cluster)) return cluster;
	cluster.onRequest((topic, event, data, opts) => {
		// A reload can replace the platform, the coordinator or both.
		const platform = capturedPlatform();
		if (platform && platform.topicBroadcast === cluster && hasPlatformCapability(platform, 'requestTopic')) {
			return platform.requestTopic(topic, event, data, opts);
		}
		return Promise.resolve([]);
	});
	wired.add(cluster);
	return cluster;
}
