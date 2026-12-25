/**
 * A plain WebSocket client that speaks the wire format, for tests against a
 * real `createTestServer`.
 */
export async function connect(serverUrl, path = '/ws') {
	const ws = new WebSocket(serverUrl.replace(/^http/, 'ws') + path);
	const waiting = new Map();
	const events = [];
	let seq = 0;

	ws.addEventListener('message', (message) => {
		let frame;
		try { frame = JSON.parse(String(message.data)); } catch { return; }
		if (frame.topic === '__rpc' && waiting.has(frame.event)) {
			waiting.get(frame.event)(frame.data);
			waiting.delete(frame.event);
			return;
		}
		if (frame.type === 'batch') events.push(...frame.events);
		else events.push(frame);
	});
	await new Promise((resolve, reject) => {
		ws.addEventListener('open', resolve, { once: true });
		ws.addEventListener('error', () => reject(new Error('connection refused')), { once: true });
	});

	function call(rpc, args = [], extra = {}) {
		const id = 'c' + (++seq);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('no answer to ' + rpc)), 5000);
			waiting.set(id, (data) => { clearTimeout(timer); resolve(data); });
			ws.send(JSON.stringify({ rpc, id, args, ...extra }));
		});
	}

	return {
		ws,
		/** Every frame that is not an answer to a call. */
		events,
		call,
		subscribe: (rpc, args = []) => call(rpc, args, { stream: true }),
		close() {
			if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
			return new Promise((resolve) => {
				ws.addEventListener('close', resolve, { once: true });
				ws.close();
			});
		}
	};
}
