import { randomUUID } from 'node:crypto';

export class MockWebSocket {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSING = 2;
	static CLOSED = 3;
	/** @type {MockWebSocket[]} */
	static sockets = [];
	static autoOpen = true;

	constructor(url) {
		this.url = url;
		this.readyState = MockWebSocket.CONNECTING;
		/** @type {any[]} */
		this.sent = [];
		MockWebSocket.sockets.push(this);
		queueMicrotask(() => { if (MockWebSocket.autoOpen) this.open(); });
	}

	open() {
		if (this.readyState !== MockWebSocket.CONNECTING) return;
		this.readyState = MockWebSocket.OPEN;
		this.onopen?.();
		// The adapter sends welcome first on every connection, including reconnects.
		if (this.readyState === MockWebSocket.OPEN) {
			this.receive({ type: 'welcome', wireRevision: 1, sessionId: randomUUID(), maxPayloadLength: 1048576 });
		}
	}

	send(data) { this.sent.push(data); }

	/** The client closes the socket: as in a browser, the close event comes later. */
	close(code = 1000, reason = '') {
		if (this.readyState === MockWebSocket.CLOSED) return;
		this.readyState = MockWebSocket.CLOSED;
		queueMicrotask(() => this.onclose?.({ code, reason }));
	}

	/** The server or the network closes the socket. */
	serverClose(code, reason = '') {
		this.readyState = MockWebSocket.CLOSED;
		this.onclose?.({ code, reason });
	}

	/** Text frames the client sent, parsed. */
	frames() {
		return this.sent.filter((d) => typeof d === 'string').map((d) => JSON.parse(d));
	}

	/** Individual messages, including the calls inside a batch. */
	messages() {
		return this.frames().flatMap((f) => Array.isArray(f.batch) ? f.batch : [f]);
	}

	receive(msg) { this.onmessage?.({ data: JSON.stringify(msg) }); }

	receiveBinary(bytes) {
		const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
		const buf = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
		this.onmessage?.({ data: buf });
	}
}
