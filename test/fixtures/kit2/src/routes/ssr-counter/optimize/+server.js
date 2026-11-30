import colors from 'picocolors/picocolors.js';

export function GET() {
	return new Response(colors.createColors(false).green('optimizer-ready'));
}
