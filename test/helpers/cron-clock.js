import { onTestFinished } from 'vitest';
import { setRuntimeEnv, resetRuntimeEnv } from '../../src/shared/runtime.js';

/**
 * Registering a cron job arms the real timer for the next minute, which can begin
 * at any moment. Keep it half a minute away until the test ends, so that a job
 * only runs when the test asks for it.
 */
export function holdCronClock() {
	const middle = Math.floor(Date.now() / 60_000) * 60_000 + 30_000;
	setRuntimeEnv({ clock: { wallEpoch: () => middle } });
	onTestFinished(resetRuntimeEnv);
}
