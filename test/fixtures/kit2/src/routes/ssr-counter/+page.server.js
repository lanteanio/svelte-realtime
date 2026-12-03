import { __directCall } from 'svelte-realtime';
import { counter } from '$live/counter';

export async function load({ platform }) {
	const user = { id: 'compatibility-test' };
	return {
		count: await counter.load(platform, { user, args: [] }),
		bareCount: await __directCall('counter/counter', [], platform, { user })
	};
}
