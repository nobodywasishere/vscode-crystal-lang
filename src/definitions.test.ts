import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';
import { ExtensionContext, languages, Position, TextDocument, Uri, workspace } from 'vscode';
import { registerDefinitions } from './definitions';
import { execAsync, getCrystalLibPath, getMainForShard } from './tools';

vi.mock('./tools', () => ({
	crystalOutputChannel: { appendLine: vi.fn() },
	getCompilerPath: async () => 'crystal',
	getWorkspaceFolder: () => ({ uri: { fsPath: root } }),
	getCursorPath: () => 'main.cr:1:1',
	getShardMainPath: async () => 'main.cr',
	getMainForShard: vi.fn(), getCrystalLibPath: vi.fn(),
	editorColumn: (_uri: Uri, _line: number, col: number) => col,
	shellEscape: (s: string) => s, shellEscapeMain: (s: string) => s,
	execAsync: vi.fn(), findProblems: vi.fn(),
}));
vi.mock('vscode', () => ({
	languages: { registerDefinitionProvider: vi.fn() },
	workspace: { findFiles: vi.fn(), getConfiguration: () => ({ get: () => '' }) },
	Uri: { file: (fsPath: string) => ({ fsPath }) },
	RelativePattern: class { constructor(public base: string, public pattern: string) {} },
	Position: class { constructor(public line: number, public character: number) {} },
	Location: class { constructor(public uri: Uri, public position: Position) {} },
}));

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'crystal navigation '));
	registerDefinitions('crystal', { subscriptions: [] } as ExtensionContext);
});
afterEach(() => {
	rmSync(root, { force: true, recursive: true });
	vi.resetAllMocks();
});

async function definitions(text: string) {
	const fileName = join(root, 'src', 'main.cr');
	const document = { fileName, uri: Uri.file(fileName), lineAt: () => ({ text }) };
	const provider = vi.mocked(languages.registerDefinitionProvider).mock.lastCall![1];
	return provider.provideDefinition(document as unknown as TextDocument, new Position(0, 0), { isCancellationRequested: false } as any);
}

describe('go to definition', () => {
	it('resolves relative requires with spaces, extensions and trailing comments', async () => {
		const file = join(root, 'my helper.cr');
		writeFileSync(file, '');
		expect(await definitions('  require "../my helper.cr" # local')).toMatchObject([{ uri: Uri.file(file) }]);
		expect(await definitions('require "./missing"')).toEqual([]);
		expect(execAsync).not.toHaveBeenCalled();
	});

	it.each([['*', '*.cr'], ['**', '**/*.cr']])('resolves ./%s relative to the source directory', async (glob, pattern) => {
		vi.mocked(workspace.findFiles).mockResolvedValue([Uri.file('a.cr'), Uri.file('b.cr')]);
		expect(await definitions('require "./lib/' + glob + '"')).toHaveLength(2);
		expect(workspace.findFiles).toHaveBeenCalledWith({ base: join(root, 'src', 'lib'), pattern });
	});

	it('prefers local shards and searches all compiler library paths', async () => {
		const file = join(root, 'stdlib', 'json.cr');
		mkdirSync(dirname(file));
		writeFileSync(file, '');
		vi.mocked(getMainForShard).mockReturnValueOnce('local.cr');
		expect(await definitions('require "json"')).toMatchObject([{ uri: Uri.file('local.cr') }]);
		expect(getCrystalLibPath).not.toHaveBeenCalled();
		vi.mocked(getCrystalLibPath).mockResolvedValue([root, dirname(file)].join(delimiter));
		expect(await definitions('require "json"')).toMatchObject([{ uri: Uri.file(file) }]);
	});

	it('returns each implementation with zero-based positions and tolerates bad output', async () => {
		vi.mocked(execAsync).mockResolvedValueOnce(JSON.stringify({
			status: 'ok', implementations: ['foo', 'bar'].map(filename => ({ filename, line: 3, column: 4 })),
		})).mockResolvedValueOnce('not JSON');
		expect(await definitions('call()')).toEqual(['foo', 'bar'].map(file => ({
			uri: Uri.file(file), position: new Position(2, 3),
		})));
		expect(await definitions('call()')).toEqual([]);
	});
});
