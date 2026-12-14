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
