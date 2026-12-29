import { ExtensionContext, TextDocument, workspace } from 'vscode';
import { setStatusBar, compiler_mutex, crystalOutputChannel, clearProblems, execAsync, findProblems, getCompilerPath, getShardMainPath, getWorkspaceFolder, shellEscape, shellEscapeMain } from './tools';
import * as path from 'path';

export function registerProblems(context: ExtensionContext): void {
  // Coalesce repeated saves while waiting, but allow one follow-up during a build.
  const pending = new Set<string>();
  function check(document: TextDocument) {
    if (document.uri.scheme !== 'file' || !/\.e?cr$/.test(document.fileName)) return;
    const key = document.uri.fsPath;
    if (pending.has(key)) return;
    pending.add(key);

    return compiler_mutex.runExclusive(async () => {
      pending.delete(key);
      const dispose = setStatusBar('finding problems...');
      try {
        await spawnProblemsTool(document);
      } catch (err) {
        crystalOutputChannel.appendLine(`[Problems] Error: ${err}`);
      } finally {
        dispose();
      }
    });
  }

  context.subscriptions.push(
    workspace.onDidOpenTextDocument(check),
    workspace.onDidSaveTextDocument(check)
  );
  workspace.textDocuments.forEach(check);
}

export async function spawnProblemsTool(document: TextDocument, mainFile?: string): Promise<void> {
  const main = mainFile || await getShardMainPath(document);
  if (!main) return;
  const compiler = await getCompilerPath();
  const folder = getWorkspaceFolder(document.uri);
  const config = workspace.getConfiguration('crystal-lang');

  // Even with --no-codegen Crystal rejects an output name matching a directory.
  const output = process.platform === 'win32' ? 'nul' : '/dev/null';
  const cmd = `${shellEscape(compiler)} build ${shellEscapeMain(main)} --no-debug --no-color --no-codegen --error-trace -f json -o ${output} ${config.get<string>('flags')}`;
  const entrypoint = path.resolve(folder.uri.fsPath, main);

  crystalOutputChannel.appendLine(`[Problems] (${folder.name}) $ ${cmd}`);
  try {
    await execAsync(cmd, folder.uri.fsPath, `crystal-${folder.name}-${path.basename(main)}`);
    clearProblems(entrypoint);
    crystalOutputChannel.appendLine('[Problems] No problems found.');
  } catch (err) {
    findProblems(err.stderr, document.uri, entrypoint);
    crystalOutputChannel.appendLine(`[Problems] Error: ${err.stderr || err.message}`);
  }
}
