import { counter } from '$live/counter';

export async function load({ platform }) {
	return { count: await counter.load(platform, { user: { id: 'compatibility-test' }, args: [] }) };
}
