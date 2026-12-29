// Run in a VS Code extension host against test/fixtures with Crystal on PATH.
const assert = require('node:assert/strict');
const path = require('node:path');
const { commands, extensions, languages, Position, Selection, tasks, window, workspace } = require('vscode');

const execute = (command, ...args) => commands.executeCommand(command, ...args);

async function until(getValue, description) {
	const deadline = Date.now() + 15000;
	while (Date.now() < deadline) {
		if (getValue()) return;
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	assert.fail('Timed out waiting for ' + description);
}

async function format(content) {
	const doc = await workspace.openTextDocument({ language: 'crystal', content });
	const edits = await execute('vscode.executeFormatDocumentProvider', doc.uri, { tabSize: 2, insertSpaces: true });
	let result = content;
	for (const edit of [...(edits || [])].sort((a, b) => b.range.start.compareTo(a.range.start))) {
		result = result.slice(0, doc.offsetAt(edit.range.start)) + edit.newText + result.slice(doc.offsetAt(edit.range.end));
	}
	return { doc, result };
}

exports.run = async function () {
	const root = workspace.workspaceFolders[0].uri.fsPath;
	const doc = await workspace.openTextDocument(path.join(root, 'src/main.cr'));
	const editor = await window.showTextDocument(doc);
	assert.equal(doc.languageId, 'crystal');
	const extension = extensions.getExtension('crystal-lang-tools.crystal-lang');
	await until(() => extension.isActive, 'activation on opening a Crystal source file');

	for (const [line, word, expected] of [
		[0, 'helper', 'helper.cr'], [1, 'json', 'json.cr'],
		[3, 'double', 'helper.cr'], [5, 'double', 'helper.cr'],
	]) {
		const position = new Position(line, doc.lineAt(line).text.indexOf(word) + 1);
		const defs = await execute('vscode.executeDefinitionProvider', doc.uri, position);
		assert.ok(defs.some(d => path.basename((d.uri || d.targetUri).fsPath) === expected), 'definition on line ' + (line + 1));
	}

	const hover = await execute('vscode.executeHoverProvider', doc.uri, new Position(4, 6));
	assert.ok(hover.some(h => h.contents.some(c => c.value?.includes('answer : Int32'))), 'type of answer');

	const run = (await tasks.fetchTasks({ type: 'crystal' })).find(task => task.name.startsWith('run - '));
	assert.ok(run.execution.args.includes(path.join('src', 'main.cr')), 'run task expands the source glob');
	assert.ok((await tasks.fetchTasks({ type: 'shards' })).some(task => task.name === 'install'));

	editor.selection = new Selection(11, 2, 11, 2);
	await execute('crystal-lang.showMacroExpansion');
	await until(() => workspace.textDocuments.some(d =>
		d.uri.scheme === 'output' && d.getText().includes('Hello from Crystal!')
	), 'macro expansion');

	assert.equal((await format('x=  42\n')).result.replace(/\r\n/g, '\n'), 'x = 42\n');
	const invalid = await format('def f(\n');
	assert.equal(invalid.result, 'def f(\n');
	await until(() => languages.getDiagnostics(invalid.doc.uri).length > 0, 'formatter diagnostic');
	const valid = await format('value = "in data.cr:12:34"\n');
	assert.deepEqual(languages.getDiagnostics(valid.doc.uri), []);
};
