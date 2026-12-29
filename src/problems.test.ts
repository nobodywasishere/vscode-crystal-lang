import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'path';
import { exec } from 'child_process';
import { Diagnostic, ExtensionContext, Position, TextDocument, Uri, workspace } from 'vscode';
import { registerProblems } from './problems';
import { clearProblems, compiler_mutex, findProblems, getCursorPath, parseSyntaxError } from './tools';

const root = path.resolve('example project');
const diagnostics = new Map<string, Diagnostic[]>();
const documents: TextDocument[] = [];

vi.mock('child_process', () => ({ exec: vi.fn() }));
vi.mock('vscode', () => ({
	Uri: { file: (fsPath: string) => ({ fsPath, scheme: 'file' }) },
	Range: class {
		constructor(public line: number, public start: number, endLine: number, public end: number) {}
	},
	Diagnostic: class {
		constructor(public range: unknown, public message: string) {}
	},
	DiagnosticSeverity: { Error: 0 },
	languages: {
		createDiagnosticCollection: () => ({
			set: (uri: Uri, errors: Diagnostic[]) => diagnostics.set(uri.fsPath, errors),
			delete: (uri: Uri) => diagnostics.delete(uri.fsPath),
		}),
	},
	window: {
		createOutputChannel: () => ({ appendLine: vi.fn() }),
		setStatusBarMessage: () => ({ dispose: vi.fn() }),
	},
	workspace: {
		get textDocuments() { return documents; },
		getWorkspaceFolder: () => ({ uri: { fsPath: root }, name: 'example' }),
		getConfiguration: () => ({
			has: (key: string) => key === 'compiler',
			get: (key: string) => key === 'compiler' ? process.execPath : '',
		}),
		onDidOpenTextDocument: vi.fn(),
		onDidSaveTextDocument: vi.fn(),
	},
}));

function doc(file: string, text = '') {
	const fileName = path.join(root, file);
	return {
		fileName, uri: Uri.file(fileName), lineCount: 1, lineAt: () => ({ text }),
	} as unknown as TextDocument;
}

beforeEach(() => {
	vi.clearAllMocks();
	documents.length = 0;
	diagnostics.clear();
});

describe('compiler diagnostics', () => {
	it('groups errors by file and replaces only results from the completed target', () => {
		const a = doc('a.cr').uri, b = doc('b.cr').uri;
		const shared = path.join(root, 'lib', 'shared.cr');
		const build = (target: Uri, message: string) => findProblems(JSON.stringify([
			{ file: 'lib/shared.cr', message }, { file: target.fsPath, message },
		]), target);
		build(a, 'first');
		build(b, 'second');
		expect(diagnostics.get(shared).map(d => d.message)).toEqual(['first', 'second']);
		findProblems(JSON.stringify([{ message: 'new' }]), a);
		expect(diagnostics.get(a.fsPath).map(d => d.message)).toEqual(['new']);
		expect(diagnostics.get(shared).map(d => d.message)).toEqual(['second']);
		clearProblems(b.fsPath);
		expect([...diagnostics.keys()]).toEqual([a.fsPath]);
		clearProblems(a.fsPath);
		expect(diagnostics.size).toBe(0);
	});

	it('ignores non-diagnostic output and keeps the previous error', () => {
		const { uri } = doc('bad.cr');
		findProblems('[{"message":"missing method"}]', uri);
		for (const response of ['{"status":"ok"}', 'unavailable', undefined]) findProblems(response, uri);
		expect(diagnostics.get(uri.fsPath)[0].message).toBe('missing method');
		clearProblems(uri.fsPath);
	});

	it('translates UTF-16 cursors, start columns and diagnostic widths in both directions', () => {
		const document = doc('unicode.cr', '🎸é x🎶');
		documents.push(document);
		expect(getCursorPath(document, { line: 0, character: 4 } as Position)).toMatch(/:1:4$/);
		findProblems('[{"message":"bad","line":1,"column":4,"size":2}]', document.uri);
		expect(diagnostics.get(document.fileName)[0].range).toMatchObject({ line: 0, start: 4, end: 7 });
		clearProblems(document.fileName);
	});

	it('maps formatter errors on STDIN onto the document', () => {
		const diagnostic = parseSyntaxError("syntax error in 'STDIN:3:7': unexpected token", doc('x.cr').uri);
		expect(diagnostic).toMatchObject({ range: { line: 2, start: 6 }, message: 'unexpected token' });
	});

	it('coalesces saves while busy and schedules another check after a failed build', async () => {
		const document = doc('queued.cr');
		documents.push(document);
		const release = await compiler_mutex.acquire();
		registerProblems({ subscriptions: [] } as ExtensionContext);
		const [save] = vi.mocked(workspace.onDidSaveTextDocument).mock.lastCall!;
		save(document);
		save(document);
		expect(exec).not.toHaveBeenCalled();
		release();
		await vi.waitFor(() => expect(exec).toHaveBeenCalledOnce());
		const finish = () => vi.mocked(exec).mock.lastCall![2] as Function;
		const next = save(document);
		save(document);
		finish()(new Error('build failed'), '', '[{"message":"missing"}]');
		await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(2));
		expect(diagnostics.get(document.fileName)[0].message).toBe('missing');
		finish()(null, '', '');
		await next;
		expect(diagnostics.size).toBe(0);
		expect(compiler_mutex.isLocked()).toBe(false);
	});

	it('ignores unrelated files and templates without a Crystal host', async () => {
		registerProblems({ subscriptions: [] } as ExtensionContext);
		const [open] = vi.mocked(workspace.onDidOpenTextDocument).mock.lastCall!;
		for (const file of ['readme.md', 'page.ecr']) await open(doc(file));
		expect(exec).not.toHaveBeenCalled();
	});
});
