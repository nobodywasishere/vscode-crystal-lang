import { requirePattern, resolveRequire } from './requires';
import * as path from 'path';
import {
	CancellationToken,
	DefinitionProvider,
	DocumentSelector,
	ExtensionContext,
	languages,
	Location,
	Position,
	TextDocument,
	Uri,
	workspace,
	WorkspaceFolder,
} from 'vscode';
import { crystalOutputChannel, editorColumn, execAsync, findProblems, getCompilerPath, getCursorPath, getShardMainPath, getWorkspaceFolder, shellEscape, shellEscapeMain } from './tools';

class CrystalDefinitionProvider implements DefinitionProvider {
	async provideDefinition(
		document: TextDocument,
		position: Position,
		token: CancellationToken
	): Promise<Location[]> {
		if (token.isCancellationRequested) return [];
		const line = document.lineAt(position.line);
		const match = requirePattern.exec(line.text);
		if (match) {
			const sources = await resolveRequire(document, match[1]);
			return sources.map(uri => new Location(uri, new Position(0, 0)));
		}

		try {
			crystalOutputChannel.appendLine('[Implementations] getting implementations...');
			const res = await spawnImplTool(document, position);
			if (!res) {
				crystalOutputChannel.appendLine('[Implementations] no entrypoint found for this file');
				return [];
			}

			if (res.status !== 'ok') {
				crystalOutputChannel.appendLine(`[Implementations] failed: ${res.message}`);
				return [];
			}

			return (res.implementations ?? []).map(impl => {
				const uri = Uri.file(impl.filename);
				const line = impl.line - 1;
				return new Location(uri, new Position(line, editorColumn(uri, line, impl.column - 1)));
			});
		} catch (err) {
			crystalOutputChannel.appendLine(`[Implementations] failed: ${err.stderr || err.message || err}`);
			return [];
		}
	}
}

export function registerDefinitions(
	selector: DocumentSelector,
	context: ExtensionContext
): void {
	context.subscriptions.push(
		languages.registerDefinitionProvider(
			selector,
			new CrystalDefinitionProvider()
		)
	);
}

interface ImplResponse {
	status: string;
	message: string;
	implementations?: {
		line: number;
		column: number;
		filename: string;
	}[];
}

async function spawnImplTool(
	document: TextDocument,
	position: Position
): Promise<ImplResponse> {
	const compiler = await getCompilerPath();
	const config = workspace.getConfiguration('crystal-lang');
	const cursor = getCursorPath(document, position);
	const main = await getShardMainPath(document);
	if (!main) return;

	const cmd = `${shellEscape(compiler)} tool implementations -c ${shellEscape(cursor)} ${shellEscapeMain(main)} -f json --no-color ${config.get<string>("flags")}`
	const folder: WorkspaceFolder = getWorkspaceFolder(document.uri)

	crystalOutputChannel.appendLine(`[Implementations] (${folder.name}) $ ${cmd}`);

	try {
		return JSON.parse(await execAsync(cmd, folder.uri.fsPath, `crystal-${folder.name}-${path.basename(main)}`));
	} catch (err) {
		findProblems(err.stderr, document.uri, path.resolve(folder.uri.fsPath, main));
		throw err;
	}
}
