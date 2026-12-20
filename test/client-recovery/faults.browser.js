// Wrap an actual browser WebSocket before the generated clients initialize.
// Faults retain complete native messages; no server metadata is manufactured.
export function installNativeFaults() {
	const Native = window.WebSocket;
	const sockets = [], sent = [], observations = [], received = [], delivered = [], binaryHeaders = [];
	const waiters = new Set();
	let rule = null;
	let stats = { matched: 0, dropped: 0, duplicated: 0, held: 0, swapped: 0 };
	const held = [];
	function snapshot() { return { ...stats }; }
	function notify() { for (const check of [...waiters]) check(); }
	function acceptsEvent(actual) { return !rule.event || (Array.isArray(rule.event) ? rule.event.includes(actual) : actual === rule.event); }
	function records(event) {
		if (typeof event.data !== 'string') return [];
		try {
			const frame = JSON.parse(event.data);
			return frame.type === 'batch' && Array.isArray(frame.events) ? frame.events.map(entry => ({ topic: frame.topic, event: frame.event, ...entry })) : [frame];
		} catch { return []; }
	}
	function matches(frames, requests) {
		return frames.some(frame => frame.topic === rule.topic && acceptsEvent(frame.event)
			&& (!rule.rpc || requests.get(frame.event)?.rpc === rule.rpc)
			&& (rule.key === undefined || frame.data?.id === rule.key || frame.data?.key === rule.key || frame.data?.data?.id === rule.key));
	}
	class FaultSocket extends Native {
		// The client saves and restores this handler around the welcome frame.
		#handler = null;

		constructor(...args) { super(...args); this.wireTopics = new Map(); this.requests = new Map(); sockets.push(this); }
		send(data) {
			if (typeof data === 'string') {
				try {
					const frame = JSON.parse(data);
					const frames = Array.isArray(frame.batch) ? frame.batch : [frame];
					sent.push(...frames);
					for (const entry of frames) if (typeof entry.rpc === 'string' && typeof entry.id === 'string') this.requests.set(entry.id, entry);
				} catch { /* Non-JSON control bytes remain untouched. */ }
			}
			return super.send(data);
		}
		get onmessage() { return this.#handler; }
		set onmessage(handler) {
			this.#handler = typeof handler === 'function' ? handler : null;
			if (typeof handler !== 'function') { super.onmessage = handler; return; }
			super.onmessage = event => {
				const frames = records(event);
				const deliver = () => {
					handler.call(this, event);
					delivered.push(...frames); if (delivered.length > 5000) delivered.splice(0, delivered.length - 5000);
				};
				received.push(...frames); if (received.length > 5000) received.splice(0, received.length - 5000);
				for (const frame of frames) if (frame.type === 'wire-id' && Number.isSafeInteger(frame.id) && typeof frame.topic === 'string') this.wireTopics.set(frame.id, frame.topic);
				for (const frame of frames) {
					if (frame.type === 'wire-id-batch') for (const [suffix, id] of frame.m) this.wireTopics.set(id, frame.p + suffix);
				}
				let binary = null;
				if (event.data instanceof ArrayBuffer) {
					const bytes = new Uint8Array(event.data); let offset = 2;
					function uint() {
						let value = 0, shift = 0;
						for (let index = 0; index < 9 && offset < bytes.length; index++) {
							const byte = bytes[offset++]; value += (byte & 127) * 2 ** shift;
							if (!(byte & 128)) return value;
							shift += 7;
						}
						return null;
					}
					if (bytes.length >= 4 && bytes[0] === 3) {
						const id = uint(), seq = (bytes[1] & 128) ? 0 : uint(), topic = this.wireTopics.get(id);
						const op = bytes[offset];
						const eventName = topic?.startsWith('__smooth:') ? ({ 1: 'update', 2: 'update', 3: 'ack', 4: 'remove', 5: 'update', 6: 'update', 7: 'update-batch' })[op] : 'update';
						binary = { topic, event: eventName, seq, op };
						binaryHeaders.push({ ...binary, schemaVersion: bytes[1], length: bytes.length, head: Array.from(bytes.slice(0, 24)) });
						if (binaryHeaders.length > 100) binaryHeaders.shift();
					}
				}
				const match = rule && (binary ? binary.topic === rule.topic && acceptsEvent(binary.event) && rule.key === undefined : matches(frames, this.requests));
				if (!match) { deliver(); notify(); return; }
				stats.matched++;
				observations.push({ frames, text: typeof event.data === 'string' ? event.data : null,
					bytes: event.data instanceof ArrayBuffer ? Array.from(new Uint8Array(event.data)) : null, binary });
				if (rule.mode === 'drop') {
					stats.dropped++; rule = null;
				} else if (rule.mode === 'duplicate') {
					stats.duplicated++; rule = null; deliver(); deliver();
				} else if (held.length === 0) {
					held.push(deliver); stats.held++;
				} else {
					const previous = held.shift(); stats.swapped++; rule = null;
					deliver(); previous();
				}
				notify();
			};
		}
	}
	window.WebSocket = FaultSocket;
	window.__gapWire = {
		arm(next) {
			if (rule || held.length) throw new Error('Previous native fault is still pending');
			if (!['drop', 'duplicate', 'swap'].includes(next.mode) || typeof next.topic !== 'string') throw new Error('Invalid native fault');
			stats = { matched: 0, dropped: 0, duplicated: 0, held: 0, swapped: 0 }; rule = { ...next };
		},
		stats: snapshot,
		sent: () => structuredClone(sent),
		received: () => structuredClone(received),
		binaryHeaders: () => structuredClone(binaryHeaders),
		observations: () => structuredClone(observations),
		waitForRpc(rpc, afterCount, timeoutMs = 5000) {
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => { waiters.delete(check); reject(new Error('Native RPC did not complete: ' + rpc)); }, timeoutMs);
				function check() {
					const requests = sent.filter(frame => frame.rpc === rpc && typeof frame.id === 'string').slice(afterCount);
					for (const request of requests) {
						const response = delivered.find(frame => frame.topic === '__rpc' && frame.event === request.id && frame.data?.id === request.id);
						if (!response) continue;
						clearTimeout(timer); waiters.delete(check);
						if (response.data.ok !== true) { reject(new Error('Native RPC failed: ' + rpc + ' ' + JSON.stringify(response.data.error))); return; }
						resolve({ request: structuredClone(request), reply: structuredClone(response.data.data) }); return;
					}
				}
				waiters.add(check); check();
			});
		},
		waitFor(key, value, timeoutMs = 5000) {
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => { waiters.delete(check); reject(new Error('Native fault did not happen: ' + key + '=' + value)); }, timeoutMs);
				function check() {
					if (stats[key] !== value) return;
					clearTimeout(timer); waiters.delete(check); resolve(snapshot());
				}
				waiters.add(check); check();
			});
		},
		release() { rule = null; for (const deliver of held.splice(0)) deliver(); notify(); },
		close() { for (const socket of sockets) if (socket.readyState < Native.CLOSING) socket.close(); }
	};
}
