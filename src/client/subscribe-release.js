// @ts-check
import * as _adapterClient from 'svelte-adapter-uws/client';
import { monotonicNow, setTimer, clearTimer, microtask } from '../client-runtime.js';
import { _getTimeout } from './connection.js';
import { _onTopic } from './adapter-topics.js';
import { clientState, PendingEntry, pending } from './internal-state.js';

// The adapter sends the wire unsubscribe when its final local subscription
// is released, including managed topics. Keep an adapter ref while a stream
// or an in-flight subscribe still owns the server membership, so releasing
// the data listener cannot race a later subscribe answer. The adapter also
// counts consumers outside this module and owns the single wire release.
//
// A release frame must never overtake a subscribe the server is still
// handling. The server names a request's wire topic (its attach frame) before
// it answers the subscribe, so an unsubscribe for that topic processed in
// between would either leave the subscription with nothing left to release it
// or cut the subscription of a stream about to bind the topic. Until a sent
// subscribe is named it could be for any topic, so releases wait while one a
// stream still waits for is outstanding, each for at most one RPC timeout;
// once named, the stream that sent it holds a ref on the topic, which keeps
// any other release for it off the wire. A request no stream waits for any
// more is not waited on: its orphan record releases what it subscribed after
// its answer. A page request (`loadMore`) subscribes the socket again too,
// and holds the stream's topic until it is answered.
/** @type {Map<string, { count: number, listeners: number, release: (() => void) | null }>} managed adapter refs */
const _managedTopicRefs = /* @__PURE__ */ new Map();

/** @type {number} Live stream subscribes on the wire whose topic the server has not named yet */
let _unnamedSubscribes = 0;

/** @type {Array<{ topic: string, at: number }>} releases waiting for `_unnamedSubscribes` to drain, oldest first */
const _waitingReleases = [];

/** @type {ReturnType<typeof setTimeout> | null} Sends the oldest waiting release once it has waited a full timeout */
let _waitingTimer = null;

export function _managedRefAcquire(t) {
	const held = _managedTopicRefs.get(t);
	if (held) { held.count++; return; }
	_adapterClient.setTopicManaged(t);
	const release = _onTopic(t).subscribe(() => {});
	_managedTopicRefs.set(t, { count: 1, listeners: 0, release });
}

/**
 * A live data listener can hold the adapter membership itself. Transfer the
 * reference after attaching it, and restore an idle listener before the
 * last data listener leaves if an owner still needs the subscription.
 * @param {string} topic
 * @param {(envelope: any) => void} fn
 */
export function _listenToTopic(topic, fn) {
	const held = _managedTopicRefs.get(topic);
	const stop = _onTopic(topic).subscribe(fn);
	// The store can synchronously replay its last value during subscribe.
	if (!held || _managedTopicRefs.get(topic) !== held) return stop;
	held.listeners++;
	if (held.release) {
		const release = held.release;
		held.release = null;
		release();
	}
	let active = true;
	return () => {
		if (!active) return;
		active = false;
		if (--held.listeners === 0 && _managedTopicRefs.get(topic) === held) {
			held.release = _onTopic(topic).subscribe(() => {});
		}
		stop();
	};
}

// Releasing the held adapter ref lets the adapter send the unsubscribe once
// its last consumer leaves. A live unnamed subscribe delays that release.
export function _sendManagedRelease(releasedTopic) {
	if (_unnamedSubscribes > 0) {
		// Whichever of those subscribes ends first re-checks the wait and arms
		// the deadline (each ends within a timeout of being sent).
		_waitingReleases.push({ topic: releasedTopic, at: monotonicNow() });
		return;
	}
	_releaseManagedRef(releasedTopic);
}

function _releaseManagedRef(releasedTopic) {
	const held = _managedTopicRefs.get(releasedTopic);
	if (!held || --held.count > 0) return;
	_managedTopicRefs.delete(releasedTopic);
	held.release?.();
}

function _armWaitingTimer() {
	const wait = _waitingReleases[0].at + _getTimeout() - monotonicNow();
	_waitingTimer = setTimer(() => {
		_waitingTimer = null;
		_releaseWaiting();
	}, wait > 0 ? wait : 0);
}

/**
 * Send the waiting releases once no live subscribe is unnamed, and any that
 * has waited a full timeout regardless: subscribes that keep overlapping
 * must not hold a release back for good. A release sent at its deadline can
 * still reach the server ahead of a subscribe to its topic sent in the last
 * round-trip before it; that is what bounding the wait costs.
 */
function _releaseWaiting() {
	if (_waitingReleases.length === 0) return;
	let due = _waitingReleases.length;
	if (_unnamedSubscribes > 0) {
		const since = monotonicNow() - _getTimeout();
		due = 0;
		while (due < _waitingReleases.length && _waitingReleases[due].at <= since) due++;
	}
	const out = _waitingReleases.splice(0, due);
	if (_waitingTimer !== null && (out.length > 0 || _waitingReleases.length === 0)) {
		clearTimer(_waitingTimer);
		_waitingTimer = null;
	}
	if (_waitingReleases.length > 0 && _waitingTimer === null) _armWaitingTimer();
	for (const w of out) _releaseManagedRef(w.topic);
}

/**
 * A stream subscribe request from the moment it is queued until nobody waits
 * for its answer. `state` is 'queued' (in the microtask batch), 'sent', or
 * 'done' (answered, failed, withdrawn before the batch went out, or handed to
 * an orphan record); `topic` is the wire topic once the server names it.
 * @typedef {{ request: any, state: 'queued' | 'sent' | 'done', topic: string | null, countReconnect?: () => void }} SubscribeTicket
 */

/** The request goes out now. @param {SubscribeTicket} ticket */
export function _subscribeSent(ticket) {
	ticket.state = 'sent';
	_unnamedSubscribes++;
}

/**
 * The server named a sent request's wire topic.
 * @param {SubscribeTicket} ticket
 * @param {string} namedTopic
 */
export function _subscribeNamed(ticket, namedTopic) {
	if (ticket.topic !== null) return;
	ticket.topic = namedTopic;
	if (ticket.state === 'sent') {
		_unnamedSubscribes--;
		_releaseWaiting();
	}
}

/**
 * Its stream no longer waits for the request: answered, failed, or handed to
 * an orphan record.
 * @param {SubscribeTicket} ticket
 */
export function _subscribeDone(ticket) {
	const unnamed = ticket.state === 'sent' && ticket.topic === null;
	ticket.state = 'done';
	if (unnamed) {
		_unnamedSubscribes--;
		_releaseWaiting();
	}
}

/**
 * Keep answering a subscribe (or a `loadMore` page, which subscribes too)
 * whose stream stopped waiting for it: released, timed out, or superseded by
 * a newer subscribe. The server may still subscribe the socket, and nothing
 * else would release that before the socket closes. When the answer arrives,
 * the topic it names is released, and so is the ref the stream handed over
 * with the request; while another local stream holds the topic the release
 * stays off the wire. Without an answer the record gives up one timeout
 * after the socket is up, releasing the topic the attach frame named, if any.
 *
 * A request never named when the socket drops may still be in the adapter's
 * send queue, which goes out on the next open, so on a disconnect such a
 * record lets go of the handed-over ref (a subscription of the dropped
 * socket) and parks until the socket is back. `parked` creates it that way,
 * for a request the disconnect itself rejected. On a connection closed for
 * good ('failed') nothing is kept.
 * @param {string} id
 * @param {SubscribeTicket} ticket
 * @param {string | null} heldTopic - managed ref taken over from the stream
 * @param {boolean} [parked]
 * @param {number} [timeout] - how long to wait for the answer once the socket
 *   is up: the stream's own budget, the RPC timeout when it declares none
 */
export function _orphanSubscribe(id, ticket, heldTopic, parked, timeout) {
	_subscribeDone(ticket);
	const prev = pending.get(id);
	if (prev && prev.timer) clearTimer(prev.timer);
	/** @param {any} answeredTopic */
	const release = (answeredTopic) => {
		if (typeof answeredTopic === 'string') {
			_managedRefAcquire(answeredTopic);
			_sendManagedRelease(answeredTopic);
		}
		if (heldTopic) _sendManagedRelease(heldTopic);
	};
	const record = new PendingEntry(
		/** @param {any} response */
		(response) => {
			release(response && response.topic);
		},
		/** @param {any} err */
		(err) => {
			if (err && err.code === 'DISCONNECTED' && ticket.topic === null) park();
			else release(null);
		},
		null,
		false,
		false,
		true,
		/** @param {string | null | undefined} namedTopic */
		(namedTopic) => {
			if (namedTopic && ticket.topic === null) ticket.topic = namedTopic;
		},
		/** The socket came back up: start waiting for the answer. */
		() => {
			if (record.timer === null && pending.get(id) === record) arm();
		}
	);
	const arm = () => {
		record.timer = setTimer(() => {
			record.timer = null;
			if (pending.get(id) === record) pending.delete(id);
			release(ticket.topic);
		}, timeout ?? _getTimeout());
	};
	const park = () => {
		record.timer = null;
		// The handed-over ref named a subscription of the dropped socket; only
		// the answer to a request still queued can subscribe again.
		if (heldTopic) _sendManagedRelease(heldTopic);
		heldTopic = null;
		// The disconnect loop deleted the entry before rejecting it; re-adding
		// it while that loop runs would have it rejected again. A connection
		// closed for good sends nothing more and answers nothing.
		microtask(() => {
			if (!clientState.terminated) pending.set(id, record);
		});
	};
	if (parked) {
		park();
		return;
	}
	if (clientState.terminated) {
		pending.delete(id);
		release(null);
		return;
	}
	pending.set(id, record);
	if (clientState.socketUp) arm();
}
