import adapter from 'svelte-adapter-uws';

export default adapter({
	websocket: {
		allowedOrigins: '*',
		// Multi-page tests open many browser contexts in quick succession.
		upgradeRateLimit: 1000
	}
});
