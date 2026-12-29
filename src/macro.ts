import { Position, TextDocument, commands, window, workspace } from 'vscode';
import { crystalOutputChannel, execAsync, findProblems, getCompilerPath, getCursorPath, getShardMainPath, getWorkspaceFolder, shellEscape, shellEscapeMain } from './tools';
import path = require('path');

export const macroOutputChannel = window.createOutputChannel("Crystal Macro", "markdown")

export function registerMacroExpansion() {
  return commands.registerCommand('crystal-lang.showMacroExpansion', async function () {
    const activeEditor = window.activeTextEditor;
    if (!activeEditor || activeEditor.document.languageId !== 'crystal' || activeEditor.document.uri.scheme !== 'file') return;
    const document = activeEditor.document;
    const position = activeEditor.selection.active;

    try {
      const response = await spawnMacroExpandTool(document, position);
      if (response) {
        macroOutputChannel.appendLine("```crystal\n" + response + "```\n");
      } else {
        macroOutputChannel.appendLine("# No macro expansion found");
      }
    } catch (err) {
      macroOutputChannel.appendLine("Macro expansion failed. " + (err.message || err.stderr || err));
    }
    macroOutputChannel.show();
  })
}

export async function spawnMacroExpandTool(document: TextDocument, position: Position): Promise<string | void> {
  const compiler = await getCompilerPath();
  const main = await getShardMainPath(document);
  if (!main) return;

  const cursor = getCursorPath(document, position);
  const folder = getWorkspaceFolder(document.uri);
  const config = workspace.getConfiguration('crystal-lang');

  const cmd = `${shellEscape(compiler)} tool expand ${shellEscapeMain(main)} --cursor ${shellEscape(cursor)} ${config.get<string>("flags")}`

  crystalOutputChannel.appendLine(`[Macro Expansion] (${folder.name}) $ ` + cmd)
  const cache = `crystal-${folder.name}-${path.basename(main)}`;
  try {
    return await execAsync(cmd, folder.uri.fsPath, cache);
  } catch {
    // Ask Crystal for structured diagnostics only when expansion failed.
    try {
      await execAsync(cmd + ' -f json', folder.uri.fsPath, cache);
    } catch (err) {
      findProblems(err.stderr, document.uri, path.resolve(folder.uri.fsPath, main));
      crystalOutputChannel.appendLine(`[Macro Expansion] Error: ${err.message}`);
    }
  }
}
