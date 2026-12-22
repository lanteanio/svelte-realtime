import { readdirSync } from 'node:fs';
import { join } from 'node:path';

// Use the same files in a checkout and in the unpacked npm package.
export function documentationFiles(root) {
	const guides = readdirSync(join(root, 'docs'), { recursive: true })
		.filter(file => file.endsWith('.md'))
		.map(file => 'docs/' + file.replaceAll('\\', '/'))
		.sort();
	return ['README.md', ...guides];
}

/** The declaration files whose doc comments an editor shows on hover. */
export function typeDocFiles(root) {
	return readdirSync(join(root, 'src'))
		.filter(file => file.endsWith('.d.ts'))
		.map(file => 'src/' + file)
		.sort();
}
