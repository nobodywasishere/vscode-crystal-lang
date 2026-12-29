import { ChildProcess, ExecException, exec } from 'child_process';
import { existsSync, readdirSync, readFileSync } from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { Position, TextDocument, WorkspaceFolder, window, workspace, Uri, languages, Range, Diagnostic, DiagnosticSeverity } from 'vscode';
import * as yaml from 'yaml';
import { cwd } from 'process';
import { Mutex } from 'async-mutex';
import { spawnProblemsTool } from './problems';
import { homedir } from 'os';

export const crystalOutputChannel = window.createOutputChannel("Crystal", "log")

export const compiler_mutex: Mutex = new Mutex();

/**
 * Wrapper for `exec`.
 *
 * @param {string} command full command to execute
 * @param {string} cwd directory to execute this in
 * @param {((
 * 		error: (ExecException & { stdout: string; stderr: string }) | {},
 * 		stdout: string,
 * 		stderr: string
 * 	) => void)} [callback]
 * @return {*}  {ChildProcess}
 */
function execWrapper(
	command: string,
	cwd: string,
	target: string | null,
	callback?: (
		error: (ExecException & { stdout: string; stderr: string }) | {},
		stdout: string,
		stderr: string
	) => void
): ChildProcess {
	const disable_gc = workspace.getConfiguration('crystal-lang').get<boolean>('disable-gc', false);
	const env = { ...process.env }

	if (disable_gc) {
		env['GC_DONT_GC'] = '1'
	}

	// Don't want to interfere with the global cache
	if (target) {
		const cache_dir = env['XDG_CACHE_HOME'] ||
			(homedir() ? path.join(homedir(), '.cache') : undefined) ||
			path.join(cwd, '.crystal');

		// `target` can include characters that aren't valid in a Windows file name, like the `*` in `src/*.cr`
		env['CRYSTAL_CACHE_DIR'] = path.join(cache_dir, target.replace(/[<>:"|?*]/g, '_'))
	}

	const response = exec(command, { 'cwd': cwd, env }, (err, stdout, stderr) => {
		if (err) {
			callback({ ...err, stderr, stdout }, stdout, stderr);
			return;
		}

		callback(err, stdout, stderr);
	});

	return response;
}

export const execAsync = promisify(execWrapper);

/**
 * Promisify of `execWrapper`.
 *
 * @export
 * @param {string} message
 * @return {*}  {() => void}
 */
export function setStatusBar(message: string): () => void {
	const bar = window.setStatusBarMessage(`Crystal: ${message} $(loading~spin)`);
	return () => bar.dispose();
}

/**
 * Gets the path of the Crystal compiler on the system.
 *
 * @export
 * @return {*}  {Promise<string>}
 */
export async function getCompilerPath(): Promise<string> {
	const config = workspace.getConfiguration('crystal-lang');

	if (config.has('compiler')) {
		const exe = config.get<string>('compiler');
		if (path.isAbsolute(exe) && existsSync(exe)) return Promise.resolve(exe);
	}

	const command =
		(process.platform === 'win32' ? 'where' : 'which') + ' crystal';

	return (await execAsync(command, process.cwd(), null)).trim().split(/\r?\n/)[0];
}

/**
 * Gets the path of the shards executable on the system.
 *
 * @export
 * @return {*}  {Promise<string>}
 */
export async function getShardsPath(): Promise<string> {
	const config = workspace.getConfiguration('crystal-lang');

	if (config.has('shards')) {
		const exe = config.get<string>('shards');
		if (path.isAbsolute(exe) && existsSync(exe)) return Promise.resolve(exe);
	}

	const command =
		(process.platform === 'win32' ? 'where' : 'which') + ' shards';

	return (await execAsync(command, process.cwd(), null)).trim().split(/\r?\n/)[0];
}

function configuredMain(folder: WorkspaceFolder): string | undefined {
	const main = workspace.getConfiguration('crystal-lang', folder.uri).get<string>('main');
	if (!main) return;

	const dir = folder.uri.fsPath;
	const resolved = path.resolve(dir, main.replace('${workspaceRoot}', dir));
	if (resolved.includes('*') || existsSync(resolved)) return resolved;
}

/** Tasks use the configured main, the first declared target or the source glob. */
export function getMainFile(folder: WorkspaceFolder): string {
	const main = configuredMain(folder);
	if (main) return main;
	// Keep tasks available while the manifest is partially edited.
	try {
		return shardTargets(readShard(folder.uri.fsPath))[0] ?? 'src/*.cr';
	} catch (err) {
		crystalOutputChannel.appendLine(`[shard.yml] ${err.message}`);
		return 'src/*.cr';
	}
}

/**
 * Returns the position of a cursor in a file in the form `/path/to/file:line:col`
 * for use by Crystal compiler tools.
 *
 * @export
 * @param {TextDocument} document
 * @param {Position} position
 * @return {*}  {string}
 */
export function getCursorPath(document: TextDocument, position: Position): string {
	const prefix = document.lineAt(position.line).text.slice(0, position.character);
	const column = Array.from(prefix).length + 1;
	// https://github.com/crystal-lang/crystal/issues/13086
	const file = document.fileName.replace(/^\w:(?=\\)/, '');
	return `${file}:${position.line + 1}:${column}`;
}

/**
 * Format for an individual dependency in a `shard.yml`.
 *
 * @interface Dependency
 */
interface Dependency {
	git?: string;
	github?: string;
	gitlab: string;
	branch?: string;
	version?: string;
}

/**
 * Format of a `shard.yml` file.
 *
 * @interface Shard
 */
interface Shard {
	name: string;
	description?: string;
	version: string;
	crystal?: string;
	repository?: string;
	authors?: string[];
	dependencies?: Record<string, Dependency>;
	targets?: Record<string, Record<string, string>>;
	license?: string;
}

function readShard(dir: string): Partial<Shard> | undefined {
	const file = path.join(dir, 'shard.yml');
	if (!existsSync(file)) return;
	// A blank manifest still identifies a shard, just one without targets.
	return yaml.parse(readFileSync(file, 'utf8')) ?? {};
}

function shardTargets(shard?: Partial<Shard>): string[] {
	return Object.values(shard?.targets ?? {})
		.map(target => target?.main)
		.filter(main => typeof main === 'string' && main.length > 0);
}

/** Choose the Crystal entrypoint for a source file or embedded template. */
export async function getShardMainPath(document: TextDocument): Promise<string | undefined> {
	if (document.fileName.endsWith('_spec.cr')) return document.fileName;

	const space = getWorkspaceFolder(document.uri);
	const dir = space.uri.fsPath;
	const main = configuredMain(space);
	if (main) return main;

	const shard = readShard(dir);
	const targets = shardTargets(shard);
	if (targets.length && workspace.getConfiguration('crystal-lang').get('dependencies')) {
		return (await getShardTargetForFile(document, targets)).response;
	}

	// With dependency scanning disabled, prefer a target named after the shard.
	const named = shard?.targets?.[shard.name]?.main;
	for (const target of typeof named === 'string' && named ? [named, ...targets] : targets) {
		const file = path.resolve(dir, target);
		if (existsSync(file)) return file;
	}

	// A template needs a Crystal host. Never compile it as a standalone program.
	if (document.fileName.endsWith('.ecr')) return;
	const root = path.relative(dir, document.uri.fsPath).split(path.sep)[0];
	if (shard && (root === 'src' || root === 'lib')) return path.join(dir, 'src', '*.cr');

	// https://github.com/crystal-lang/crystal/issues/13086
	// return document.fileName;
	if (/^\w:\\/.test(document.fileName)) return document.fileName.slice(2);

	// single independent file (like a script)
	return document.fileName;
}

/**
 * Gets the Crystal source library path, i.e. `/usr/bin/../share/crystal/src`.
 *
 * @export
 * @return {*}  {Promise<string>}
 */
export async function getCrystalLibPath(): Promise<string> {
	const compiler = await getCompilerPath();
	const libpath = await execAsync(`${shellEscape(compiler)} env CRYSTAL_PATH`, process.cwd(), null);

	return libpath.replace(/^lib[:;]|(?:\r)?\n/g, '');
}

/**
 * Gets the main entrypoint for a given shard in the `lib/` folder of a workspace.
 *
 * @export
 * @param {TextDocument} document
 * @param {string} name
 * @return {*}  {(string | undefined)}
 */
export function getMainForShard(
	document: TextDocument,
	name: string
): string | undefined {
	const dir = getWorkspaceFolder(document.uri).uri.fsPath;
	const [pkg, ...rest] = name.split('/');
	const root = path.join(dir, 'lib', pkg);
	const source = path.join(root, 'src', name + '.cr');
	if (existsSync(source)) return source;

	if (rest.length) {
		const nested = path.join(root, 'src', rest.join('/') + '.cr');
		return existsSync(nested) ? nested : undefined;
	}

	const shard = readShard(root);
	const main = shard?.targets?.[shard.name]?.main;
	if (typeof main === 'string' && main && existsSync(path.resolve(root, main))) return path.resolve(root, main);
}

/**
 * Semantic version of Crystal
 *
 * @export
 * @interface SemVer
 */
export interface SemVer {
	major: number,
	minor: number,
	patch: number
}

/**
 * Gets the version of the Crystal compiler.
 *
 * @export
 * @return {*}  {Promise<SemVer>}
 */
export async function getCrystalVersion(): Promise<SemVer> {
	const compiler = await getCompilerPath();
	const cmd = `${shellEscape(compiler)} --version`
	const response = await execAsync(cmd, cwd(), null)

	const match = response.match(/Crystal (\d+)\.(\d+)\.(\d+)/)

	return {
		major: Number(match[1]),
		minor: Number(match[2]),
		patch: Number(match[3])
	}
}

export const diagnosticCollection = languages.createDiagnosticCollection('crystal');

// Crystal counts code points. VS Code uses offsets in UTF-16 code units.
export function editorColumn(uri: Uri, line: number, column: number): number {
	const document = workspace.textDocuments?.find(d => d.uri.fsPath === uri.fsPath);
	if (!document || line >= document.lineCount) return column;
	const text = document.lineAt(line).text;
	return Array.from(text).slice(0, column).join('').length;
}

interface ErrorResponse {
	file: string;
	line: number;
	column: number;
	size: number;
	message: string;
}

// A build may report errors in required files, including files shared by other targets.
const problemsByTarget = new Map<string, Map<string, Diagnostic[]>>();

function publishProblems(target: string, next: Map<string, Diagnostic[]>) {
	const previous = problemsByTarget.get(target);
	if (next.size) problemsByTarget.set(target, next);
	else problemsByTarget.delete(target);

	const files = new Set([...(previous?.keys() ?? []), ...next.keys()]);
	for (const file of files) {
		const diagnostics: Diagnostic[] = [];
		for (const problems of problemsByTarget.values()) {
			diagnostics.push(...(problems.get(file) ?? []));
		}
		const uri = Uri.file(file);
		if (diagnostics.length) diagnosticCollection.set(uri, diagnostics);
		else diagnosticCollection.delete(uri);
	}
}

export function clearProblems(target: string) {
	publishProblems(target, new Map());
}

export function findProblems(response: string, uri: Uri, target = uri.fsPath) {
	if (!response) return;
	let errors: ErrorResponse[];
	try {
		errors = JSON.parse(response);
	} catch {
		const diagnostic = parseSyntaxError(response, uri);
		if (diagnostic) publishProblems(target, new Map([[uri.fsPath, [diagnostic]]]));
		return;
	}
	if (!Array.isArray(errors)) return;

	const root = getWorkspaceFolder(uri).uri.fsPath;
	const problems = new Map<string, Diagnostic[]>();
	for (const error of errors) {
		if (!error?.message) continue;
		const file = error.file ? path.resolve(root, error.file) : uri.fsPath;
		const location = Uri.file(file);
		const line = Math.max(0, (error.line ?? 1) - 1);
		const start = Math.max(0, (error.column ?? 1) - 1);
		const end = start + (error.size ?? 0);
		const range = new Range(line, editorColumn(location, line, start), line, editorColumn(location, line, end));
		const diagnostics = problems.get(file) ?? [];
		diagnostics.push(new Diagnostic(range, error.message, DiagnosticSeverity.Error));
		problems.set(file, diagnostics);
	}
	publishProblems(target, problems);
}

export function parseSyntaxError(response: string, uri: Uri): Diagnostic | undefined {
	const match = response.match(/\bin '?.+?:(\d+):(\d+)'?:?\s*([\s\S]+)/i);
	if (!match) return;
	const line = Math.max(0, Number(match[1]) - 1);
	const column = editorColumn(uri, line, Math.max(0, Number(match[2]) - 1));
	return new Diagnostic(new Range(line, column, line, column), match[3].trim(), DiagnosticSeverity.Error);
}

/**
 * Escape characters for passing to `exec`. Does not escape '*' as it's needed for some shard mainfiles.
 * Borrowed from https://taozhi.medium.com/escape-shell-command-in-nodejs-629ded063535.
 *
 * @export
 * @param {string} arg
 * @return {*}  {string}
 */
export function shellEscape(arg: string): string {
	// For `cmd.exe` a backslash is only a path separator, and double quotes are the way to escape
	if (process.platform === 'win32') return /[^\w\/\\:=.*-]/.test(arg) ? `"${arg}"` : arg

	if (/[^A-Za-z0-9_\/:=-]/.test(arg)) return arg.replace(/([$!'"();`?{}[\]<>&%#~@\\ ])/g, '\\$1')
	return arg
}

/** Expand the source glob for tasks and platforms without shell globbing. */
export function expandMain(main: string, cwd = process.cwd()): string[] {
	if (path.basename(main) !== '*.cr') return [main];
	const dir = path.dirname(main);
	const absolute = path.resolve(cwd, dir);
	if (!existsSync(absolute)) return [main];

	const files = readdirSync(absolute).filter(file => file.endsWith('.cr') && !file.startsWith('.'));
	return files.length ? files.map(file => path.join(dir, file)) : [main];
}

export function shellEscapeMain(main: string): string {
	if (process.platform === 'win32') return expandMain(main).map(shellEscape).join(' ');
	return shellEscape(main);
}

// Handle if the current file isn't in a workspace

/**
 * Wrapper for `workspace.getWorkspaceFolder` that returns the parent folder of the uri itself
 * if the file is not in a workspace folder.
 *
 * @export
 * @param {Uri} uri
 * @return {*}  {WorkspaceFolder}
 */
export function getWorkspaceFolder(uri: Uri): WorkspaceFolder {
	if (!uri) throw new Error("Undefined URI");

	const folder = workspace.getWorkspaceFolder(uri)
	if (folder) return folder;

	return {
		name: path.dirname(uri.fsPath),
		uri: Uri.file(path.dirname(uri.fsPath)),
		index: undefined
	}
}

/** Find a target that directly or transitively requires this file. */
export async function getShardTargetForFile(
	document: TextDocument,
	targets?: string[]
): Promise<{ response: string | undefined, error: unknown }> {
	const space = getWorkspaceFolder(document.uri);
	const dir = space.uri.fsPath;
	const files = (targets ?? shardTargets(readShard(dir)))
		.map(target => path.resolve(dir, target))
		.filter(existsSync);

	// A main file isn't in its own dependencies. Check all direct matches first.
	if (files.includes(document.uri.fsPath)) {
		return { response: document.uri.fsPath, error: undefined };
	}
	if (!files.length) return { response: undefined, error: true };

	const compiler = await getCompilerPath();
	const config = workspace.getConfiguration('crystal-lang');
	for (const file of files) {
		const cmd = `${shellEscape(compiler)} tool dependencies ${shellEscape(file)} -f flat --no-color ${config.get<string>('flags')}`;
		crystalOutputChannel.appendLine(`[Dependencies] ${space.name} $ ${cmd}`);
		try {
			const dependencies = await execAsync(cmd, dir, null);
			if (dependencies.split(/\r?\n/).some(line => path.resolve(dir, line.trim()) === document.uri.fsPath)) {
				return { response: file, error: undefined };
			}
		} catch (err) {
			// A broken target shouldn't prevent checking other targets.
			crystalOutputChannel.appendLine(`[Dependencies] error: ${err.stderr}`);
			if (config.get('problems')) await spawnProblemsTool(document, file);
		}
	}

	return { response: undefined, error: true };
}
