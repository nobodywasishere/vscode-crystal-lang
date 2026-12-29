import { existsSync } from 'fs';
import * as path from 'path';
import { RelativePattern, TextDocument, Uri, workspace } from 'vscode';
import { crystalOutputChannel, getCrystalLibPath, getMainForShard } from './tools';

export const requirePattern = /^\s*require\s+"([^"]+)"\s*(?:#.*)?$/;

// Keep the hover link and Go to Definition pointed at the same source.
export async function resolveRequire(document: TextDocument, name: string): Promise<Uri[]> {
	const file = name.endsWith('.cr') ? name : name + '.cr';
	try {
		if (name.startsWith('./') || name.startsWith('../')) {
			const base = path.dirname(document.fileName);
			const glob = name.match(/^(.*)\/(\*\*?)$/);
			if (glob) {
				const folder = path.resolve(base, glob[1]);
				const pattern = glob[2] === '**' ? '**/*.cr' : '*.cr';
				return await workspace.findFiles(new RelativePattern(folder, pattern));
			}
			const source = path.resolve(base, file);
			return existsSync(source) ? [Uri.file(source)] : [];
		}

		const shard = getMainForShard(document, name.replace(/\.cr$/, ''));
		if (shard) return [Uri.file(shard)];

		const paths = await getCrystalLibPath();
		for (const root of paths.split(path.delimiter)) {
			const source = path.join(root, file);
			if (existsSync(source)) return [Uri.file(source)];
		}
	} catch (err) {
		crystalOutputChannel.appendLine(`[Require] ${err.message}`);
	}
	return [];
}
