import { _scopeSubscribe } from '../../src/server/subscribe-gate.js';

/**
 * Create a mock platform that records publish/send calls.
 * Matches the core svelte-adapter-uws Platform interface.
 */
export function mockPlatform() {
	const p = {
		published: [],
		sent: [],
		coalesced: [],
		wireSubscribeModes: [],
		_wireSubscribeMode: null,
		connections: 0,
		publish(topic, event, data, options) {
			p.published.push({ topic, event, data, options });
			return true;
		},
		send(ws, topic, event, data) {
			p.sent.push({ ws, topic, event, data });
			return 1;
		},
		sendCoalesced(ws, payload) {
			p.coalesced.push({ ws, ...payload });
			return true;
		},
		relayCoalesced() {
			return false;
		},
		sendTo(filter, topic, event, data) {
			return 0;
		},
		subscribers(topic) {
			return 0;
		},
		batch(messages) {
			for (const msg of messages) {
				p.publish(msg.topic, msg.event, msg.data, msg.options);
			}
		},
		// platform.subscribe + platform.checkSubscribe mirrors of the real
		// adapter. Like the adapter with an app that exports the subscribe
		// hooks from realtime(), subscribe runs those hooks first (p.subscribeHook
		// replaces them; null models an app that exports none), then consults
		// checkSubscribe (if a test has overridden it) before falling through to
		// the bare ws.subscribe. Tests that want to assert denial-from-gate
		// behavior set p.checkSubscribe; tests that want to assert
		// legacy-adapter behavior delete p.subscribe before handleRpc.
		subscribeHook: undefined,
		async subscribe(ws, topic) {
			// Like the adapter, a topic the socket already holds runs no hook
			// and does not add a duplicate membership.
			if (ws.isSubscribed?.(topic)) return null;
			if (p.subscribeHook === undefined) {
				// The default hooks decide synchronously, so the membership below
				// still lands before the first await, as it always did here.
				const denial = _scopeSubscribe(ws, topic);
				if (denial) return denial;
			} else if (p.subscribeHook !== null) {
				const result = await p.subscribeHook(ws, topic, { platform: p });
				if (result === false) return 'FORBIDDEN';
				if (typeof result === 'string') return result;
			}
			if (typeof p.checkSubscribe === 'function') {
				const denial = await p.checkSubscribe(ws, topic);
				if (denial) return denial;
			}
			try { ws.subscribe(topic); } catch { return 'CONNECTION_CLOSED'; }
			return null;
		},
		authorizeWireSubscribe(mode = 'legacy') {
			if (mode !== 'legacy' && mode !== 'strict') {
				throw new TypeError("authorizeWireSubscribe mode must be 'legacy' or 'strict'");
			}
			p.wireSubscribeModes.push(mode);
			if (mode === 'strict' || p._wireSubscribeMode === 'strict') p._wireSubscribeMode = 'strict';
			else p._wireSubscribeMode = 'legacy';
			return p._wireSubscribeMode;
		},
		unsubscribe(ws, topic) {
			try { ws.unsubscribe(topic); } catch { /* already closed */ }
		},
		requested: [],
		_requestResolver: null,
		async request(ws, event, data, options) {
			p.requested.push({ ws, event, data, options });
			if (typeof p._requestResolver === 'function') {
				return await p._requestResolver(ws, event, data, options);
			}
			return undefined;
		},
		_setRequestResolver(fn) { p._requestResolver = fn; },
		topic(t) {
			return {
				publish(event, data) { p.publish(t, event, data); },
				created(data) { p.publish(t, 'created', data); },
				updated(data) { p.publish(t, 'updated', data); },
				deleted(data) { p.publish(t, 'deleted', data); },
				set(value) { p.publish(t, 'set', value); },
				increment(amount) { p.publish(t, 'increment', amount); },
				decrement(amount) { p.publish(t, 'decrement', amount); }
			};
		},
		reset() {
			p.published.length = 0;
			p.sent.length = 0;
			p.coalesced.length = 0;
			p.wireSubscribeModes.length = 0;
			p._wireSubscribeMode = null;
			p.requested.length = 0;
			p._requestResolver = null;
		},
		// Default correlation id. Tests can override before handleRpc.
		requestId: 'test-req',
		// Default pressure snapshot. Tests override via _setPressure().
		pressure: { active: false, subscriberRatio: 0, publishRate: 0, memoryMB: 0, reason: 'NONE' },
		_setPressure(snapshot) {
			p.pressure = { active: false, subscriberRatio: 0, publishRate: 0, memoryMB: 0, reason: 'NONE', ...snapshot };
		}
	};
	return p;
}
