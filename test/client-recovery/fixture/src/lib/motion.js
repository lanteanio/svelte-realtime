export function applyMotion(state, command, ctx) {
	if (command.effect) ctx.emitEvent('pulse', { value: command.effect });
	return { x: state.x + (command.dx || 0), y: state.y, score: state.score + 1 };
}
