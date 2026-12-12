// Wait until the spawned fixture answers its readiness route with this run's
// token and the child's PID. The route is plain HTTP and loads no live module,
// so the first WebSocket RPC a run makes still meets a cold server.
// The .json suffix keeps Vite from attempting a client-module transform before
// the first page starts its dependency crawl.
export async function waitForFixture({ child, origin, token, timeoutMs = 60000 }) {
	const deadline = Date.now() + timeoutMs;
	// Cold SSR optimization may still be running after the socket starts
	// listening. Avoid a tight connect loop while the child starts up.
	let delay = 50;
	let reason = 'no response';
	while (Date.now() < deadline) {
		if (child.exitCode !== null || child.signalCode !== null) throw new Error('Server exited before becoming ready');
		let matched = false;
		try {
			const response = await fetch(origin + '/readiness.json', { signal: AbortSignal.timeout(Math.max(1, Math.min(5000, deadline - Date.now()))) });
			if (response.ok) {
				const body = await response.json();
				matched = body?.token === token && body?.pid === child.pid;
				if (!matched) reason = 'response from a different fixture';
			} else {
				reason = 'HTTP ' + response.status;
				await response.body?.cancel();
			}
		} catch (error) {
			reason = error.cause?.code || error.message;
		}
		if (matched && child.exitCode === null && child.signalCode === null) return;
		await new Promise(resolve => setTimeout(resolve, Math.min(delay, Math.max(0, deadline - Date.now()))));
		delay = Math.min(delay * 2, 500);
	}
	throw new Error('Fixture did not become ready within ' + timeoutMs + ' ms (' + reason + ')');
}
