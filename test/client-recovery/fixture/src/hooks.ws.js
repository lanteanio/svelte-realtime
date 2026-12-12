import { realtime, unsubscribe } from 'svelte-realtime/server';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';

const hooks = realtime();
export const { message, close, open, shutdown } = hooks;
export { unsubscribe };

export function upgrade({ remoteAddress, cookies }) {
	let local = remoteAddress === '127.0.0.1';
	try { local ||= ['[::1]', '[::ffff:7f00:1]'].includes(new URL('http://[' + remoteAddress + ']/').hostname); } catch {}
	return local ? { id: cookies?.actor || 'reader' } : false;
}

export async function init(ctx) {
	ctx.platform.replay = createReplay({ size: 4, maxTopics: 64 });
	await hooks.init(ctx);
}
