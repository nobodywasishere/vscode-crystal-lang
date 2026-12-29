import {
	ExtensionContext,
	LanguageConfiguration,
	languages,
	workspace,
} from 'vscode';
import { registerCompletion } from './completion';
import { registerFormatter } from './format';
import { registerHover } from './hover';
import { registerDefinitions } from './definitions';
import { registerSymbols } from './symbols';
import { CrystalTestingProvider } from './spec';
import { registerMacroExpansion } from './macro';
import { crystalOutputChannel } from './tools';
import { registerTasks } from './tasks';
import { existsSync } from 'fs';
import { LanguageClient, LanguageClientOptions, DocumentSelector, ServerOptions } from "vscode-languageclient/node"
import { registerProblems } from './problems';

const selector: DocumentSelector = [
	{ language: 'crystal', scheme: 'file' },
	{ language: 'ecr', scheme: 'file' }
];

export const crystalConfiguration = <LanguageConfiguration>{
	comments: { lineComment: '#' },
	indentationRules: {
		increaseIndentPattern:
			/^\s*((begin|(private\s+abstract|private|abstract)\s+(module|class|struct|enum)|class|struct|lib|union|select|in|(private|protected)\s+def|def|fun|macro|else|elsif|ensure|for|if|module|enum|rescue|unless|until|when|while|case)|([^#]*\sdo(?=\s*(?:\|[^|]*\|\s*)?(?:#.*)?$))|([^#]*=\s*(case|if|unless)))\b([^#\{;]|("|'|\/).*\4)*(#.*)?$/,
		decreaseIndentPattern:
			/^\s*([}\]]([,)]?\s*(#|$)|\.[a-zA-Z_]\w*\b)|(end|rescue|ensure|else|elsif|when|in)\b)/,
	},
	wordPattern:
		/(?:-?(?:0(?:b|o|x))?\d+(?:\.\d+)?(?:_?[iuf]\d+)?)|@{0,2}(?:(?:(?<!:):)?[A-Za-z][^-`~@#%^&()=+[{}|;:'",<>\/.*\]\s\\!?]*[!?]?)/,
};

let lsp_client: LanguageClient | undefined

export async function activate(context: ExtensionContext): Promise<void> {
	const config = workspace.getConfiguration("crystal-lang");
	const lsp = config["server"] || process.env.CRYSTAL_LSP_PATH

	// Specs enabled regardless of LSP support
	if (config["spec-explorer"]) new CrystalTestingProvider();

	// Language configuration independent of LSP
	context.subscriptions.push(
		languages.setLanguageConfiguration('crystal', crystalConfiguration),
		registerMacroExpansion()
	);

	if (lsp && existsSync(lsp)) {
		crystalOutputChannel.appendLine(`[Crystal] loading lsp ${lsp}`)
		const server_env = config["server-env"]

		let serverOptions: ServerOptions = {
			command: lsp,
			args: []
		}

		if (server_env) {
			serverOptions.options = { env: { ...process.env, ...server_env } }
		}

		let clientOptions: LanguageClientOptions = {
			documentSelector: selector,
			synchronize: {
				configurationSection: "crystal-lang",
				fileEvents: workspace.createFileSystemWatcher("**/*.cr")
			},
			outputChannel: crystalOutputChannel
		}
		lsp_client = new LanguageClient("Crystal Language", serverOptions, clientOptions)
		await lsp_client.start()

		return;
	} else {
		registerCompletion(selector, context);
		registerFormatter([{ language: 'crystal', scheme: 'file' }, { language: 'crystal', scheme: 'untitled' }], context);
		registerSymbols(selector, context);
		registerTasks(context);
		if (config["hover"]) registerHover(selector, context);
		if (config["definitions"]) registerDefinitions(selector, context);
		if (config["problems"]) registerProblems(context);

		crystalOutputChannel.appendLine('[Crystal] extension loaded');
	}
}

export function deactivate() {
	const client = lsp_client;
	lsp_client = undefined;
	return client?.stop();
}
