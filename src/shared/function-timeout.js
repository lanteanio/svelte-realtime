// @ts-check

// Longer delays overflow the signed 32-bit timer and fire almost immediately.
export const _MAX_TIMER_DELAY_MS = 2147483647;

/** @param {number | undefined} timeout */
export function validateFunctionTimeout(timeout) {
	if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1 || timeout > _MAX_TIMER_DELAY_MS)) {
		throw new Error('live timeout must be an integer between 1 and 2147483647 milliseconds');
	}
	return timeout;
}
