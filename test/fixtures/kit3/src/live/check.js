import { live, LiveError } from 'svelte-realtime/server';

// Nothing in this file is called: it has to be there before the first call.
live.middleware(async (ctx, next) => {
	if (ctx.user?.blocked) throw new LiveError('BLOCKED', 'Not you');
	return next();
});
