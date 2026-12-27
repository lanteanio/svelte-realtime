// Older demos publish numbers. In newer ones the reset reply and every
// tick name the reset they belong to. A late tick from another reset
// must not make a missing delivery look successful.
export function sawCounterRestart(start, ticks) {
	if (start?.count === 0 && start.generation === undefined) {
		const resetAt = ticks.indexOf(0);
		return resetAt !== -1 && ticks.includes(1, resetAt + 1);
	}
	if (start?.value !== 0 || !Number.isSafeInteger(start.generation) || start.generation < 1) {
		throw new Error('Invalid counter reset reply');
	}
	let reset = false;
	for (const tick of ticks) {
		if (tick?.generation !== start.generation) continue;
		if (tick.value === 0) reset = true;
		if (reset && tick.value === 1) return true;
	}
	return false;
}
