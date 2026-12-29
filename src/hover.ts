import * as path from 'path';
import {
	DocumentSelector,
	ExtensionContext,
	Hover,
	languages,
	MarkdownString,
	Position,
	TextDocument,
	TextLine,
	workspace,
} from 'vscode';
import { KEYWORDS } from './definitions/index';
import { crystalConfiguration } from './extension';
import { requirePattern, resolveRequire } from './requires';
import {
	crystalOutputChannel, findProblems, setStatusBar, compiler_mutex, getWorkspaceFolder,
	getCompilerPath, execAsync, getCursorPath, getShardMainPath, shellEscape, shellEscapeMain,
} from './tools';

export function registerHover(selector: DocumentSelector, context: ExtensionContext): void {
	context.subscriptions.push(languages.registerHoverProvider(selector, {
		async provideHover(document, position, token) {
			const line = document.lineAt(position.line);
			if (!line.text || /^\s*#(?!{)/.test(line.text)) return;
			const match = requirePattern.exec(line.text);
			if (match) return requireHover(document, line, match[1]);
			if (compiler_mutex.isLocked()) return;

			const range = document.getWordRangeAtPosition(position, crystalConfiguration.wordPattern);
			if (!range) return;
			const word = document.getText(range);
			if (KEYWORDS.includes(word)) return;

			return compiler_mutex.runExclusive(async () => {
				if (token?.isCancellationRequested) return;
				const dispose = setStatusBar('running context tool...');
				try {
					const result = await spawnContextTool(document, position);
					if (result?.status !== 'ok') return;
					const contexts = result.contexts ?? [];
					for (const key of [line.text, word]) {
						const ctx = contexts.find(c => Object.prototype.hasOwnProperty.call(c, key));
						if (ctx) return typeHover(key, ctx[key]);
					}
					// Crystal may return the enclosing expression rather than the word.
					for (const ctx of contexts) {
						const key = Object.keys(ctx).find(k => k.includes(word));
						if (key) return typeHover(word, ctx[key]);
					}
				} catch (err) {
					crystalOutputChannel.appendLine(`[Hover] ${err.stderr || err.message || err}`);
				} finally {
					dispose();
				}
			});
		},
	}));
}

function typeHover(key: string, type: string): Hover {
	return new Hover(new MarkdownString().appendCodeblock(`${key} : ${type}`, 'crystal'));
}

async function requireHover(document: TextDocument, line: TextLine, name: string) {
	const sources = await resolveRequire(document, name);
	if (!sources.length) return;
	const root = getWorkspaceFolder(document.uri).uri.fsPath;
	const md = new MarkdownString();
	if (name.includes('*')) {
		const links = sources.slice(0, 10).map(uri =>
			`- [${path.relative(root, uri.fsPath)}](${uri.toString()})`);
		md.appendText(`Resolved ${sources.length} sources:\n`).appendMarkdown(links.sort().join('\n'));
		if (sources.length > 10) md.appendText(`\n...and ${sources.length - 10} more`);
	} else {
		const uri = sources[0];
		const relative = path.relative(root, uri.fsPath);
		md.appendCodeblock(`require "${relative.startsWith('..') ? name : relative}"`, 'crystal')
			.appendMarkdown(`[Go to source](${uri.toString()})`);
	}
	return new Hover(md, line.range);
}

interface ContextResponse {
	status: string;
	contexts?: Record<string, string>[];
}

async function spawnContextTool(document: TextDocument, position: Position): Promise<ContextResponse> {
	const main = await getShardMainPath(document);
	if (!main) return;
	const compiler = await getCompilerPath();
	const cursor = getCursorPath(document, position);
	const config = workspace.getConfiguration('crystal-lang');
	const cmd = `${shellEscape(compiler)} tool context -c ${shellEscape(cursor)} ${shellEscapeMain(main)} -f json --no-color ${config.get<string>('flags')}`;
	const folder = getWorkspaceFolder(document.uri);
	crystalOutputChannel.appendLine(`[Context] (${folder.name}) $ ${cmd}`);
	try {
		return JSON.parse(await execAsync(cmd, folder.uri.fsPath, `crystal-${folder.name}-${path.basename(main)}`));
	} catch (err) {
		findProblems(err.stderr, document.uri, path.resolve(folder.uri.fsPath, main));
		throw err;
	}
}
