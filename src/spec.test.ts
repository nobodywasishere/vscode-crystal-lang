import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import type { CancellationToken, TestItem, TestRunProfile, Uri, WorkspaceFolder } from 'vscode';
import { CrystalTestingProvider, spawnSpecTool } from './spec';
import { clearProblems, findProblems } from './tools';

class Items extends Map<string, TestItem> {
  add(item: TestItem) { this.set(item.id, item); }
}

const run = {
  started: vi.fn(), passed: vi.fn(), failed: vi.fn(), skipped: vi.fn(), end: vi.fn(),
};
const controller = {
  items: new Items(),
  createTestItem: (id: string, label: string, uri: Uri) => ({ id, label, uri, children: new Items() }),
  createTestRun: () => run,
  createRunProfile: (_name: string, _kind: number, runHandler: TestRunProfile['runHandler']) => ({ runHandler }),
  refreshHandler: undefined as () => Promise<void>,
};

const uri = (fsPath: string) => ({ fsPath, scheme: 'file' } as Uri);
let folders: WorkspaceFolder[] | undefined;
let save: (event: { uri: Uri }) => Promise<void>;
let changeFolders: (event: { added: WorkspaceFolder[], removed: WorkspaceFolder[] }) => Promise<void>;

vi.mock('vscode', () => ({
  tests: { createTestController: () => controller },
  TestRunProfileKind: { Run: 1 },
  Position: class { constructor(public line: number, public character: number) {} },
  Range: class { constructor(public start: unknown, public end: unknown) {} },
  TestMessage: class { constructor(public message: string) {} },
  Uri: { file: (file: string) => uri(file) },
  workspace: {
    get workspaceFolders() { return folders; },
    getConfiguration: () => ({ get: (key: string) => key === 'flags' ? '-Dtest' : '--tag fast' }),
    onDidSaveTextDocument: (listener: typeof save) => { save = listener; },
    onDidChangeWorkspaceFolders: (listener: typeof changeFolders) => { changeFolders = listener; },
  },
}));

const exec = vi.fn<(command: string) => Promise<void>>();
let version: { major: number, minor: number };
vi.mock('./tools', () => ({
  getCompilerPath: async () => 'crystal',
  getCrystalVersion: async () => version,
  getWorkspaceFolder: (file: Uri) => folders.find(f => file.fsPath.startsWith(f.uri.fsPath + path.sep)),
  execAsync: (cmd: string) => exec(cmd),
  shellEscape: (arg: string) => `"${arg}"`,
  setStatusBar: () => () => {},
  crystalOutputChannel: { appendLine: vi.fn() },
  clearProblems: vi.fn(),
  findProblems: vi.fn(),
}));

let provider: CrystalTestingProvider;
let root: string, file: string, other: string, xml: string;
let folder: WorkspaceFolder;
function execute(include?: TestItem[], exclude?: TestItem[], cancelled = false) {
  return provider.runProfile.runHandler(
    { include, exclude, profile: provider.runProfile },
    { isCancellationRequested: cancelled } as CancellationToken
  );
}

const outputFile = (cmd: string) => cmd.match(/--junit_output "([^"]+)"/)[1];

beforeEach(() => {
  vi.clearAllMocks();
  controller.items.clear();
  root = mkdtempSync(path.join(tmpdir(), 'crystal specs '));
  mkdirSync(path.join(root, 'spec', 'sub'), { recursive: true });
  writeFileSync(path.join(root, 'shard.yml'), 'name: sample');
  folder = { uri: uri(root), name: 'sample', index: 0 };
  file = path.join(root, 'spec', 'main_spec.cr');
  other = path.join(root, 'spec', 'sub', 'other_spec.cr');
  xml = `<testsuite tests="4">
    <testcase file="${file}" name="same" line="3" time="0.25"/>
    <testcase file="${file}" name="same" line="4" time="0.05"><failure message="oops">stack</failure></testcase>
    <testcase file="${file}" name="later" line="5" time="0"><skipped/></testcase>
    <testcase file="${other}" name="nested" line="8" time="0.1"><error message="boom"/></testcase>
  </testsuite>`;
  // Exercise the real XML parser and filesystem. Substitute only the compiler process.
  exec.mockImplementation(async cmd => writeFileSync(outputFile(cmd), xml));
  version = { major: 1, minor: 11 };
  folders = undefined;
  provider = new CrystalTestingProvider();
  folders = [folder];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('spec discovery', () => {
  it('accepts an empty window and discovers only shards with specs on folder changes', async () => {
    expect(exec).not.toHaveBeenCalled();
    const nonShard = { ...folder, uri: uri(path.join(root, 'unrelated')) };
    folders = [nonShard, folder];
    await changeFolders({ added: folders, removed: [] });
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec.mock.calls[0][0]).toContain('-Dtest --tag fast --dry-run');
    const top = path.join(root, 'spec', 'sub');
    expect(controller.items.get(top).children.get(other).children.size).toBe(1);
    folders = [];
    await changeFolders({ added: [], removed: [folder] });
    expect(controller.items.size).toBe(0);
  });

  it('preserves duplicate names at separate source lines', async () => {
    await controller.refreshHandler();
    const examples = Array.from(controller.items.get(file).children, ([, item]) => item);
    expect(examples.map(i => [i.label, i.range.start.line])).toEqual([
      ['same', 2], ['same', 3], ['later', 4],
    ]);
  });

  it('drops stale examples on refresh when the project is no longer a shard', async () => {
    await controller.refreshHandler();
    expect(controller.items.size).toBe(2);
    rmSync(path.join(root, 'shard.yml'));
    await controller.refreshHandler();
    expect(controller.items.size).toBe(0);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('refreshes a saved spec after the running suite completes', async () => {
    await controller.refreshHandler();
    const fileItem = controller.items.get(file);
    let finish: () => void;
    const running = new Promise<void>(resolve => { finish = resolve; });
    const started = new Promise<void>(resolve => {
      vi.spyOn(provider, 'execTestCases').mockImplementationOnce(async () => {
        resolve();
        await running;
      });
    });
    const pending = execute([fileItem]);
    await started;
    xml = `<testsuite tests="1"><testcase file="${file}" name="new" line="7"/></testsuite>`;
    const refreshed = save({ uri: uri(file) });
    const visibleDuringRun = controller.items.get(file);
    finish();
    await pending;
    await refreshed;
    expect(visibleDuringRun).toBe(fileItem);
    expect(exec.mock.calls[1][0]).toContain(`--dry-run "${file}"`);
    expect(controller.items.get(file).children.size).toBe(1);
    expect(Array.from(controller.items.get(file).children, ([, item]) => item.label)).toEqual(['new']);
    expect(controller.items.size).toBe(2);
  });

  it('ignores unrelated saves and preserves the tree on failed discovery', async () => {
    await controller.refreshHandler();
    await save({ uri: uri(path.join(root, 'source.cr')) });
    expect(exec).toHaveBeenCalledTimes(1);
    xml = '<broken>';
    await save({ uri: uri(file) });
    expect(controller.items.get(file).children.size).toBe(3);
    expect(existsSync(outputFile(exec.mock.calls[1][0]))).toBe(false);
    xml = '<testsuite tests="0"/>';
    await controller.refreshHandler();
    expect(controller.items.size).toBe(0);
  });

  it('omits --dry-run on older Crystal and removes the output after parsing', async () => {
    version = { major: 1, minor: 10 };
    await spawnSpecTool(folder, true);
    const cmd = exec.mock.calls[0][0];
    expect(cmd).not.toContain('--dry-run');
    expect(existsSync(outputFile(cmd))).toBe(false);
  });

  it('clears diagnostics from a failed spec build when compilation succeeds again', async () => {
    exec.mockRejectedValueOnce({ stderr: 'Syntax error in sample.cr:1:1' });
    await spawnSpecTool(folder, true);
    expect(findProblems).toHaveBeenCalledWith('Syntax error in sample.cr:1:1', folder.uri, root);
    expect(clearProblems).not.toHaveBeenCalled();
    await spawnSpecTool(folder);
    expect(clearProblems).toHaveBeenCalledExactlyOnceWith(root);
  });
});

describe('spec execution', () => {
  let main: TestItem, first: TestItem, failed: TestItem, pending: TestItem, sub: TestItem;

  beforeEach(async () => {
    await controller.refreshHandler();
    exec.mockClear();
    main = controller.items.get(file);
    [first, failed, pending] = Array.from(main.children, ([, item]) => item);
    sub = controller.items.get(path.dirname(other));
  });

  it('parses JUnit even on nonzero exit and reports each result to the right item', async () => {
    exec.mockImplementationOnce(async cmd => {
      writeFileSync(outputFile(cmd), xml);
      throw new Error('spec failed');
    });
    await execute();
    expect(exec.mock.calls[0][0]).not.toContain('--dry-run');
    expect(run.passed).toHaveBeenCalledExactlyOnceWith(first, 250);
    expect(run.skipped).toHaveBeenCalledExactlyOnceWith(pending);
    expect(run.failed).toHaveBeenCalledWith(failed, expect.objectContaining({ message: expect.stringContaining('oops') }), 50);
    expect(run.failed).toHaveBeenCalledWith(expect.objectContaining({ label: 'nested' }), expect.anything(), 100);
    expect(run.end).toHaveBeenCalledTimes(1);
  });

  it('selects a single example by one-based line', async () => {
    await execute([first]);
    expect(exec.mock.calls[0][0]).toMatch(/main_spec\.cr:3"$/);
    expect(run.started).toHaveBeenCalledExactlyOnceWith(first);
  });

  it('applies exclusions to both Run All and selected files', async () => {
    expect(provider.generateRunnerArgs(main, undefined, [failed])).toEqual([`${file}:3`, `${file}:5`]);
    expect(provider.generateRunnerArgs(sub, undefined, [sub])).toEqual([]);
    await execute([main], [failed]);
    expect(exec.mock.calls[0][0]).toContain(`"${file}:3" "${file}:5"`);
    expect(run.started).not.toHaveBeenCalledWith(failed);
    expect(run.failed).not.toHaveBeenCalledWith(failed, expect.anything(), expect.anything());
  });

  it('separates whole directories from line-filtered files', async () => {
    await execute([sub, first]);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec.mock.calls[0][0]).toContain(`"${path.dirname(other)}"`);
    expect(exec.mock.calls[1][0]).toContain(`"${file}:3"`);
  });

  it('ends a failed run once and releases the mutex for the next run', async () => {
    vi.spyOn(provider, 'execTestCases').mockRejectedValueOnce(new Error('compiler unavailable'));
    await execute([main]);
    expect(run.end).toHaveBeenCalledTimes(1);
    await execute([first]);
    expect(run.end).toHaveBeenCalledTimes(2);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('ignores late results and stops scheduling batches on cancellation', async () => {
    const token = { isCancellationRequested: false };
    exec.mockImplementationOnce(async cmd => {
      writeFileSync(outputFile(cmd), xml);
      token.isCancellationRequested = true;
    });
    await provider.runProfile.runHandler(
      { include: [sub, first], exclude: [], profile: provider.runProfile },
      token as CancellationToken
    );
    expect(exec).toHaveBeenCalledTimes(1);
    expect(run.passed).not.toHaveBeenCalled();
    expect(run.failed).not.toHaveBeenCalled();
    expect(run.end).toHaveBeenCalledTimes(1);
  });

  it('ends cancelled or empty runs without starting the compiler', async () => {
    await execute([main], [], true);
    await execute([]);
    await execute([main], [main]);
    expect(exec).not.toHaveBeenCalled();
    expect(run.started).not.toHaveBeenCalled();
    expect(run.end).toHaveBeenCalledTimes(3);
  });
});
