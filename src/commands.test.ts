import { beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { commands, ExtensionContext, languages, TextDocument, window, workspace } from 'vscode';
import { registerFormatter } from './format';
import { macroOutputChannel, registerMacroExpansion } from './macro';
import { execAsync, findProblems, getCompilerPath, getShardMainPath } from './tools';

const diagnostics = vi.hoisted(() => ({ set: vi.fn(), delete: vi.fn() }));
vi.mock('child_process', () => ({ spawn: vi.fn() }));
vi.mock('./tools', () => ({
	crystalOutputChannel: { appendLine: vi.fn() },
	setStatusBar: () => vi.fn(),
	parseSyntaxError: (message: string) => ({ message }),
	getCompilerPath: vi.fn(async () => '/my tools/crystal'),
	getShardMainPath: vi.fn(async () => 'main.cr'),
	getWorkspaceFolder: () => ({ name: 'app', uri: { fsPath: '/app' } }),
	getCursorPath: () => 'helper.cr:2:3',
	shellEscape: (arg: string) => '"' + arg + '"',
	shellEscapeMain: (arg: string) => arg,
	execAsync: vi.fn(), findProblems: vi.fn(),
}));
vi.mock('vscode', () => ({
	commands: { registerCommand: vi.fn() },
	window: { activeTextEditor: undefined, createOutputChannel: () => ({ appendLine: vi.fn(), show: vi.fn() }) },
	workspace: {
		onDidChangeTextDocument: vi.fn(),
		getConfiguration: () => ({ get: () => '-Dtest' }),
	},
	languages: {
		createDiagnosticCollection: () => diagnostics,
		registerDocumentFormattingEditProvider: vi.fn(),
	},
	Range: class { constructor(public start: number, public end: number) {} },
	TextEdit: { replace: (range: unknown, newText: string) => ({ range, newText }) },
}));

const document = {
	languageId: 'crystal', uri: { scheme: 'file', fsPath: '/app/helper.cr' },
	getText: () => 'x=1\n', positionAt: (offset: number) => offset,
} as unknown as TextDocument;

beforeEach(() => vi.clearAllMocks());

describe('format document', () => {
	function format(output: string, code = 0, cancelled = false) {
		const child = Object.assign(new EventEmitter(), {
			stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
		});
		vi.mocked(spawn).mockReturnValueOnce(child as any);
		child.stdin.on('finish', () => {
			if (code === -1) child.emit('error', new Error('ENOENT'));
			else {
				(code ? child.stderr : child.stdout).end(output);
				child.emit('close', code);
			}
		});
		registerFormatter('crystal', { subscriptions: [] } as ExtensionContext);
		const provider = vi.mocked(languages.registerDocumentFormattingEditProvider).mock.lastCall![1];
		const edits = provider.provideDocumentFormattingEdits(document, {} as any, { isCancellationRequested: cancelled } as any);
		return { edits, child };
	}

	it('formats buffer contents through stdin and replaces the exact range', async () => {
		const { edits, child } = format('x = 1\n');
		expect(await edits).toEqual([{ range: { start: 0, end: 4 }, newText: 'x = 1\n' }]);
		expect(spawn).toHaveBeenCalledWith('/my tools/crystal', ['tool', 'format', '--no-color', '-']);
		expect(child.stdin.read().toString()).toBe(document.getText());
	});

	it('reports a syntax failure and clears it after a successful no-op', async () => {
		expect(await format('syntax error', 1).edits).toEqual([]);
		expect(diagnostics.set).toHaveBeenCalledWith(document.uri, [{ message: 'syntax error' }]);
		expect(await format(document.getText()).edits).toEqual([]);
		expect(diagnostics.delete).toHaveBeenCalledWith(document.uri);
	});

	it('drops stale errors as soon as the document changes', async () => {
		await format('syntax error', 1).edits;
		const [onChange] = vi.mocked(workspace.onDidChangeTextDocument).mock.lastCall!;
		onChange({ document, contentChanges: [{}] } as any);
		expect(diagnostics.delete).toHaveBeenCalledWith(document.uri);
	});

	it('ignores cancelled results and handles spawn failures', async () => {
		expect(await format('x = 1\n', 0, true).edits).toEqual([]);
		expect(diagnostics.delete).not.toHaveBeenCalled();
		expect(await format('', -1).edits).toEqual([]);
	});
});

describe('macro expansion', () => {
	beforeEach(() => {
		(window as any).activeTextEditor = { document, selection: { active: {} } };
		registerMacroExpansion();
	});
	const run = () => vi.mocked(commands.registerCommand).mock.lastCall![1]();

	it('uses the project entrypoint, flags and cursor and displays expanded Crystal', async () => {
		vi.mocked(execAsync).mockResolvedValueOnce('puts 1\n');
		await run();
		expect(execAsync).toHaveBeenCalledWith(
			'"/my tools/crystal" tool expand main.cr --cursor "helper.cr:2:3" -Dtest', '/app', 'crystal-app-main.cr'
		);
		expect(macroOutputChannel.appendLine).toHaveBeenCalledWith(expect.stringContaining('puts 1'));
		expect(macroOutputChannel.show).toHaveBeenCalledOnce();
	});

	it('avoids invoking the compiler without an entrypoint', async () => {
		vi.mocked(getShardMainPath).mockResolvedValueOnce(undefined);
		await run();
		expect(execAsync).not.toHaveBeenCalled();
		expect(macroOutputChannel.appendLine).toHaveBeenCalledWith('# No macro expansion found');
	});

	it('requests structured diagnostics after an expansion error', async () => {
		vi.mocked(execAsync).mockRejectedValueOnce(new Error('failed')).mockRejectedValueOnce({ stderr: '[]' });
		await run();
		expect(vi.mocked(execAsync).mock.lastCall![0]).toMatch(/ -f json$/);
		expect(findProblems).toHaveBeenCalledWith('[]', document.uri, expect.stringMatching(/main\.cr$/));
	});

	it('reports compiler lookup errors to the user', async () => {
		vi.mocked(getCompilerPath).mockRejectedValueOnce(new Error('missing compiler'));
		await run();
		expect(macroOutputChannel.appendLine).toHaveBeenCalledWith(expect.stringContaining('missing compiler'));
	});
});
