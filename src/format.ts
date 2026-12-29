import { spawn } from 'child_process';
import {
	DocumentSelector,
	ExtensionContext,
	languages,
	Range,
	TextEdit,
	workspace,
} from 'vscode';
import { crystalOutputChannel, getCompilerPath, parseSyntaxError, setStatusBar } from './tools';

export function registerFormatter(selector: DocumentSelector, context: ExtensionContext): void {
	// Formatting should never clear semantic errors reported by a build.
	const syntax = languages.createDiagnosticCollection('crystal-format');
	context.subscriptions.push(syntax, workspace.onDidChangeTextDocument(event => {
		if (event.contentChanges.length) syntax.delete(event.document.uri);
	}));
	context.subscriptions.push(languages.registerDocumentFormattingEditProvider(selector, {
		async provideDocumentFormattingEdits(document, _options, token) {
			const version = document.version;
			const dispose = setStatusBar('running format tool...');
			try {
				const text = document.getText();
				const formatted = await spawnFormatTool(text);
				if (token.isCancellationRequested || document.version !== version) return [];
				syntax.delete(document.uri);
				if (!formatted || text === formatted) return [];
				const range = new Range(document.positionAt(0), document.positionAt(text.length));
				return [TextEdit.replace(range, formatted)];
			} catch (err) {
				if (token.isCancellationRequested || document.version !== version) return [];
				const diagnostic = parseSyntaxError(String(err), document.uri);
				if (diagnostic) syntax.set(document.uri, [diagnostic]);
				crystalOutputChannel.appendLine(`[Format] failed: ${err}`);
				return [];
			} finally {
				dispose();
			}
		}
	}));
}

async function spawnFormatTool(text: string): Promise<string> {
	const compiler = await getCompilerPath();
	return new Promise((resolve, reject) => {
		const child = spawn(compiler, ['tool', 'format', '--no-color', '-']);
		let output = '';
		let errors = '';
		child.on('error', reject);
		child.stdin.on('error', reject);
		child.stdout.setEncoding('utf8').on('data', chunk => output += chunk);
		child.stderr.setEncoding('utf8').on('data', chunk => errors += chunk);
		child.on('close', code => {
			if (code === 0) resolve(output);
			else reject(errors || output || new Error(`Formatter exited with code ${code}`));
		});
		child.stdin.end(text);
	});
}
