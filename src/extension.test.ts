import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commands, ExtensionContext, languages, window, workspace } from 'vscode';
import { LanguageClient } from 'vscode-languageclient/node';
import { activate, deactivate } from './extension';
import { CrystalTestingProvider } from './spec';
import { registerTasks } from './tasks';
import { registerProblems } from './problems';

vi.mock('./spec', () => ({ CrystalTestingProvider: vi.fn(class {}) }));
vi.mock('./tasks', () => ({ registerTasks: vi.fn() }));
vi.mock('./problems', () => ({ registerProblems: vi.fn() }));
vi.mock('vscode-languageclient/node', () => ({
	LanguageClient: vi.fn(class {
		start = vi.fn(async () => {});
		stop = vi.fn(async () => {});
	}),
}));
vi.mock('vscode', () => ({
	SymbolKind: {},
	commands: { registerCommand: vi.fn() },
	window: { createOutputChannel: () => ({ appendLine: vi.fn() }), activeTextEditor: undefined },
	workspace: { onDidChangeTextDocument: vi.fn(), getConfiguration: vi.fn(), createFileSystemWatcher: vi.fn() },
	languages: {
		createDiagnosticCollection: vi.fn(),
		setLanguageConfiguration: vi.fn(),
		registerCompletionItemProvider: vi.fn(),
		registerDocumentFormattingEditProvider: vi.fn(),
		registerDocumentSymbolProvider: vi.fn(),
		registerDefinitionProvider: vi.fn(),
		registerHoverProvider: vi.fn(),
	},
}));

describe('activation', () => {
	let context: ExtensionContext;
	const configure = (config: Record<string, unknown>) =>
		vi.mocked(workspace.getConfiguration).mockReturnValue(config as any);

	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubEnv('CRYSTAL_LSP_PATH', undefined);
		context = { subscriptions: [] } as ExtensionContext;
	});

	afterEach(async () => {
		await deactivate();
		vi.unstubAllEnvs();
	});

	it('falls back to the built-in providers when the configured server is missing', async () => {
		configure({ server: '/absent/server', hover: true, definitions: true, problems: true, 'spec-explorer': true });
		await activate(context);
		expect(LanguageClient).not.toHaveBeenCalled();
		expect(languages.registerHoverProvider).toHaveBeenCalledOnce();
		expect(languages.registerDefinitionProvider).toHaveBeenCalledOnce();
		expect(languages.registerCompletionItemProvider).toHaveBeenCalledOnce();
		expect(languages.registerDocumentSymbolProvider).toHaveBeenCalledOnce();
		expect(languages.registerDocumentFormattingEditProvider).toHaveBeenCalledWith([
			{ language: 'crystal', scheme: 'file' }, { language: 'crystal', scheme: 'untitled' },
		], expect.anything());
		expect(registerTasks).toHaveBeenCalledWith(context);
		expect(registerProblems).toHaveBeenCalledWith(context);
		expect(CrystalTestingProvider).toHaveBeenCalledOnce();
	});

	it('honors disabled features without disabling formatting or macro expansion', async () => {
		configure({ hover: false, definitions: false, problems: false, 'spec-explorer': false });
		await activate(context);
		expect(languages.registerHoverProvider).not.toHaveBeenCalled();
		expect(languages.registerDefinitionProvider).not.toHaveBeenCalled();
		expect(registerProblems).not.toHaveBeenCalled();
		expect(CrystalTestingProvider).not.toHaveBeenCalled();
		expect(languages.registerDocumentFormattingEditProvider).toHaveBeenCalledOnce();
		const [name, run] = vi.mocked(commands.registerCommand).mock.lastCall!;
		expect(name).toBe('crystal-lang.showMacroExpansion');
		expect(window.activeTextEditor).toBeUndefined();
		await expect(run()).resolves.toBeUndefined();
	});

	it.each(['setting', 'environment'])('uses the server from the %s and stops it on deactivation', async source => {
		vi.stubEnv('CRYSTAL_LSP_PATH', source === 'setting' ? '/ignored/server' : process.execPath);
		vi.stubEnv('INHERITED', 'yes');
		configure({
			server: source === 'setting' ? process.execPath : '',
			'server-env': { TEST_OPTION: 'on' }, 'spec-explorer': true, hover: true, problems: true,
		});
		await activate(context);
		const client = vi.mocked(LanguageClient).mock.instances[0];
		expect(client.start).toHaveBeenCalledOnce();
		expect(LanguageClient).toHaveBeenCalledWith('Crystal Language', {
			command: process.execPath, args: [],
			options: { env: expect.objectContaining({ TEST_OPTION: 'on', INHERITED: 'yes' }) },
		}, expect.objectContaining({
			documentSelector: [{ language: 'crystal', scheme: 'file' }, { language: 'ecr', scheme: 'file' }],
			synchronize: expect.objectContaining({ configurationSection: 'crystal-lang' }),
		}));
		expect(workspace.createFileSystemWatcher).toHaveBeenCalledWith('**/*.cr');
		expect(languages.registerHoverProvider).not.toHaveBeenCalled();
		expect(registerProblems).not.toHaveBeenCalled();
		expect(languages.setLanguageConfiguration).toHaveBeenCalledOnce();
		expect(CrystalTestingProvider).toHaveBeenCalledOnce();
		expect(commands.registerCommand).toHaveBeenCalledWith('crystal-lang.showMacroExpansion', expect.any(Function));
		await deactivate();
		expect(client.stop).toHaveBeenCalledOnce();
	});
});
