import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
	ExtensionContext, Task, TaskGroup, TextDocument, Uri, WorkspaceFolder, tasks, workspace,
} from 'vscode';
import { DidOpenTextDocument, didChangeWorkspaceFolders, getOuterMostWorkspaceFolder, registerTasks } from './tasks';

vi.mock('vscode', () => ({
	Uri: {
		file: (fsPath: string) => ({ fsPath, toString: () => 'file://' + fsPath.replace(/\\/g, '/') }),
		parse: (uri: string) => ({ toString: () => uri }),
	},
	workspace: {
		getWorkspaceFolder: vi.fn(),
		getConfiguration: vi.fn(),
		textDocuments: [],
		onDidOpenTextDocument: vi.fn(),
		onDidChangeWorkspaceFolders: vi.fn(),
	},
	tasks: { registerTaskProvider: vi.fn(() => ({ dispose: vi.fn() })) },
	TaskGroup: { Build: 'build', Test: 'test', Clean: 'clean' },
	TaskRevealKind: { Always: 1 },
	TaskPanelKind: { Dedicated: 2 },
	Task: class {
		constructor(public definition, public scope, public name, public source, public execution) {}
	},
	ProcessExecution: class {
		constructor(public process, public args, public options) {}
	},
	window: { createOutputChannel: () => ({ appendLine: vi.fn() }) },
	languages: { createDiagnosticCollection: vi.fn() },
}));

describe('task providers', () => {
	let dir: string;
	let folder: WorkspaceFolder;
	let context: ExtensionContext;
	let document: TextDocument;
	let config: Record<string, string>;
	const providers = vi.mocked(tasks.registerTaskProvider);

	async function list(type: string): Promise<Task[]> {
		const [, provider] = providers.mock.calls.find(([id]) => id === type)!;
		return provider.provideTasks(undefined);
	}

	beforeEach(() => {
		vi.clearAllMocks();
		dir = mkdtempSync(join(tmpdir(), 'crystal project '));
		folder = { name: 'project', index: 0, uri: Uri.file(dir) };
		document = { languageId: 'crystal', uri: Uri.file(join(dir, 'hello.cr')) } as TextDocument;
		context = { subscriptions: [] } as ExtensionContext;
		config = { compiler: join(dir, 'my crystal'), shards: join(dir, 'my shards'), main: null };
		writeFileSync(config.compiler, '');
		writeFileSync(config.shards, '');
		vi.mocked(workspace.getWorkspaceFolder).mockReturnValue(folder);
		vi.mocked(workspace.getConfiguration).mockReturnValue({
			get: key => config[key], has: key => key in config,
		} as any);

		DidOpenTextDocument(document, context);
	});

	afterEach(() => {
		didChangeWorkspaceFolders({ removed: [folder], added: [] }, context);
		rmSync(dir, { recursive: true, force: true });
	});

	it('registers once for a folder, disposes removed providers and handles a re-added folder', async () => {
		registerTasks(context);
		DidOpenTextDocument(document, context);
		expect(providers.mock.calls.map(([id]) => id)).toEqual(['crystal', 'shards']);
		didChangeWorkspaceFolders({ removed: [folder], added: [] }, context);
		await Promise.resolve();
		for (const { value } of providers.mock.results) expect(value.dispose).toHaveBeenCalledOnce();
		didChangeWorkspaceFolders({ removed: [], added: [folder] }, context);
		expect(providers).toHaveBeenCalledTimes(4);
	});

	it('shares providers for nested roots but keeps similarly named siblings separate', () => {
		const nested = { ...folder, uri: Uri.file(join(dir, 'nested')) };
		const sibling = { ...folder, uri: Uri.file(dir + '-other') };
		Object.assign(workspace, { workspaceFolders: [nested, folder] });
		try {
			expect(getOuterMostWorkspaceFolder(nested)).toBe(folder);
			expect(getOuterMostWorkspaceFolder(sibling)).toBe(sibling);
		} finally {
			Object.assign(workspace, { workspaceFolders: undefined });
		}
	});

	it('keeps command words, compiler and target paths separate and sets groups', async () => {
		writeFileSync(join(dir, 'shard.yml'), 'targets:\n  app:\n    main: src/my app.cr\n');
		const crystal = await list('crystal');
		expect(crystal.map(task => [task.definition.command, task.group])).toEqual([
			['run', TaskGroup.Build], ['docs', TaskGroup.Clean], ['tool format', TaskGroup.Build],
			['tool unreachable', TaskGroup.Build], ['spec', TaskGroup.Test],
		]);
		expect(crystal[2].execution).toMatchObject({
			process: config.compiler, args: ['tool', 'format', 'src/my app.cr'], options: { cwd: dir },
		});
		expect(crystal[4].execution).toMatchObject({ args: ['spec'] });
	});

	it.each(['', 'targets:', 'targets:\n  app:', 'targets: ['])('expands src/*.cr for an unfinished manifest: %j', async yaml => {
		writeFileSync(join(dir, 'shard.yml'), yaml);
		mkdirSync(join(dir, 'src'));
		for (const file of ['.hidden.cr', 'a.cr', 'b c.cr', 'other.txt']) {
			writeFileSync(join(dir, 'src', file), '');
		}
		const [run] = await list('crystal');
		expect(run.name).toBe('run - src/*.cr');
		expect(run.execution).toMatchObject({ args: ['run', join('src', 'a.cr'), join('src', 'b c.cr')] });
	});

	it('uses an explicit main for tasks even when a target exists', async () => {
		writeFileSync(join(dir, 'shard.yml'), 'targets:\n  app:\n    main: app.cr\n');
		config.main = '${workspaceRoot}/hello.cr';
		writeFileSync(join(dir, 'hello.cr'), '');
		const [run] = await list('crystal');
		expect(run.execution).toMatchObject({ args: ['run', join(dir, 'hello.cr')] });
	});

	it('creates Shards tasks independently of the compiler and manifest', async () => {
		writeFileSync(join(dir, 'shard.yml'), 'targets: [');
		delete config.compiler;
		const shards = await list('shards');
		expect(shards.map(t => t.name)).toEqual(['install', 'update', 'build', 'prune']);
		expect(shards[2]).toMatchObject({
			group: TaskGroup.Build, source: 'Shards',
			execution: { process: config.shards, args: ['build', '--release'], options: { cwd: dir } },
		});
	});
});
