// A connection whose way to the client can be closed and opened, and a way to
// fill it until the server refuses frames for it.
import net from 'node:net';

/** A relay in front of the server at `target`. */
export async function heldLine(target) {
	const port = Number(new URL(target).port);
	const pairs = [];
	const relay = net.createServer((down) => {
		const up = net.connect(port, '127.0.0.1');
		pairs.push({ up, down });
		up.pipe(down); down.pipe(up);
		for (const [a, b] of [[up, down], [down, up]]) { a.on('error', () => {}); a.on('close', () => b.destroy()); }
	});
	await new Promise((r) => relay.listen(0, '127.0.0.1', r));
	return {
		url: target.replace(String(port), String(relay.address().port)),
		hold() { for (const { up, down } of pairs) { up.unpipe(down); up.pause(); } },
		release() { for (const { up, down } of pairs) up.pipe(down); },
		close() { for (const { up, down } of pairs) { up.destroy(); down.destroy(); } relay.close(); }
	};
}

export function fillSocket(platform, socket) {
	const pad = 'x'.repeat(65536);
	for (let i = 0; i < 2000; i++) if (platform.send(socket, 'pad', 'x', pad) === 2) return;
	throw new Error('The connection never refused a frame');
}
