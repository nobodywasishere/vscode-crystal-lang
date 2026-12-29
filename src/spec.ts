import { tests, TestItem, Range, Position, Uri, WorkspaceFolder, workspace, TestRunProfileKind, TestMessage, TestRun, TestRunRequest } from "vscode";
import * as junit2json from 'junit2json';
import * as path from 'path';
import { setStatusBar, crystalOutputChannel, getWorkspaceFolder, execAsync, clearProblems, findProblems, getCompilerPath, shellEscape, getCrystalVersion } from "./tools";
import { existsSync, promises as fs } from "fs";
import { Mutex } from "async-mutex";
import temp = require("temp");

const spec_runner_mutex = new Mutex();

// Crystal's JUnit output can contain multiple examples with the same name.
function testId(test: TestCase): string {
  return `${test.file}:${test.line ?? ''} ${test.name}`;
}

export class CrystalTestingProvider {
  private workspaceFolders: WorkspaceFolder[] = []
  private controller = tests.createTestController(
    'crystalSpecs',
    'Crystal Specs'
  )

  constructor() {
    this.refreshSpecWorkspaceFolders()
    this.refreshTestCases()

    workspace.onDidSaveTextDocument(e => {
      if (e.uri.scheme === "file" && this.isSpecFile(e.uri.fsPath)) {
        return this.getTestCases(getWorkspaceFolder(e.uri), [e.uri.fsPath])
      }
    });

    workspace.onDidChangeWorkspaceFolders(async (event) => {
      this.refreshSpecWorkspaceFolders()
      for (const folder of event.added) {
        if (this.workspaceFolders.includes(folder)) await this.getTestCases(folder);
      }
    });

    this.controller.refreshHandler = async () => {
      this.refreshSpecWorkspaceFolders()
      await this.refreshTestCases()
    }
  }

  isSpecFile(file: string): boolean {
    return file.endsWith('_spec.cr') &&
      this.workspaceFolders.includes(getWorkspaceFolder(Uri.file(file)))
  }

  refreshSpecWorkspaceFolders(): void {
    const folders = workspace.workspaceFolders?.filter(folder =>
      existsSync(path.join(folder.uri.fsPath, 'shard.yml')) &&
      existsSync(path.join(folder.uri.fsPath, 'spec'))
    ) ?? [];
    for (const previous of this.workspaceFolders) {
      if (!folders.includes(previous)) this.deleteWorkspaceChildren(previous);
    }
    this.workspaceFolders = folders;
  }

  async refreshTestCases(): Promise<void> {
    for (const folder of this.workspaceFolders) {
      await this.getTestCases(folder)
    }
  }

  async getTestCases(folder: WorkspaceFolder, paths?: string[]): Promise<void> {
    // Wait for a running spec instead of discarding saves. Keep the old tree
    // visible until the compiler has returned an updated suite.
    await spec_runner_mutex.runExclusive(async () => {
      const dispose = setStatusBar('searching for specs...');
      try {
        const suite = await spawnSpecTool(folder, true, paths);
        if (!suite || !this.workspaceFolders.includes(folder)) return;
        if (paths) paths.forEach(file => this.deleteTestItem(file));
        else this.deleteWorkspaceChildren(folder);
        this.convertJunitTestcases(suite);
      } catch (err) {
        crystalOutputChannel.appendLine(`[Spec] Error: ${err.message}`);
      } finally {
        dispose();
      }
    });
  }

  async execTestCases(workspace: WorkspaceFolder, paths?: string[]): Promise<junit2json.TestSuite | void> {
    return spawnSpecTool(workspace, false, paths)
  }

  private deleteTestItem(id: string) {
    this.controller.items.forEach((child) => {
      var item = this.getChild(id, child);
      if (item !== undefined) {
        item.children.forEach((c) => {
          item.children.delete(c.id);
        });
      } else if (child.id === id) {
        this.controller.items.delete(id)
      }
    });
  }

  runProfile = this.controller.createRunProfile('Run', TestRunProfileKind.Run,
    async (request, token) => {
      const release = await spec_runner_mutex.acquire();
      const run = this.controller.createTestRun(request);
      const start = Date.now();

      try {
        if (token.isCancellationRequested) return;

        const groups = new Map<WorkspaceFolder, { files: string[], lines: string[] }>();
        this.controller.items.forEach(item => {
          const args = this.generateRunnerArgs(item, request.include, request.exclude);
          if (!args.length) return;
          const folder = getWorkspaceFolder(item.uri);
          if (!groups.has(folder)) groups.set(folder, { files: [], lines: [] });
          const { files, lines } = groups.get(folder);
          for (const arg of args) {
            if (/:\d+$/.test(arg)) lines.push(arg);
            else files.push(arg);
          }
        });

        request.include?.forEach(item => this.markTestsAsStarted(run, item, request.exclude));

        for (const [folder, { files, lines }] of groups) {
          // Crystal applies location filters to the entire invocation. Mixed
          // selections would silently drop every file without a line number.
          for (const args of [files, lines]) {
            if (token.isCancellationRequested) return;
            if (!args.length) continue;
            const result = await this.execTestCases(folder, [...new Set(args)]);
            if (token.isCancellationRequested) return;
            if (result) this.parseTestCaseResults(result, request, run);
          }
        }
      } catch (err) {
        crystalOutputChannel.appendLine("[Spec] Error: " + err.message)
      } finally {
        release();
        crystalOutputChannel.appendLine(`Finished execution in ${Date.now() - start}ms`)
        run.end();
      }

    }
  );

  private parseTestCaseResults(result: TestSuite, request: TestRunRequest, run: TestRun) {
    result.testcase?.forEach((testcase: TestCase) => {
      let item: TestItem;
      this.controller.items.forEach(child => {
        if (!item) item = this.getChild(testId(testcase), child);
      });
      if (!item || request.exclude?.includes(item)) return;

      const errors = testcase.error ?? testcase.failure;
      const duration = testcase.time * 1000;
      if (testcase.skipped) {
        run.skipped(item);
      } else if (errors) {
        const message = errors.map(error => this.formatErrorMessage(error)).join("\n\n\n");
        run.failed(item, new TestMessage(message), duration);
      } else {
        run.passed(item, duration);
      }
    });
  }

  private formatErrorMessage(v: junit2json.Details): string {
    return `\n  ${(v.message ?? "").replace("\n", "\n  ")}\n\n${v.inner ?? ""}`
  }

  /**
   * Recursively mark a test item and its children as started
   */
  private markTestsAsStarted(run: TestRun, item: TestItem, excludes?: readonly TestItem[]): void {
    if (excludes?.includes(item)) return;
    run.started(item);
    item.children.forEach(child => this.markTestsAsStarted(run, child, excludes));
  }

  generateRunnerArgs(item: TestItem, includes?: readonly TestItem[], excludes: readonly TestItem[] = []): string[] {
    if (excludes.includes(item)) return [];

    const selected = !includes || includes.includes(item);
    const file = item.uri.fsPath;
    if (selected) {
      if (item.range) return [`${file}:${item.range.start.line + 1}`];
      // Use the compact file or directory argument unless it would also
      // cause Crystal to run one of the excluded examples.
      if (!excludes.some(ex => ex.uri.fsPath === file || ex.uri.fsPath.startsWith(file + path.sep))) {
        return [file];
      }
    }

    const args: string[] = [];
    item.children.forEach(child => {
      args.push(...this.generateRunnerArgs(child, selected ? undefined : includes, excludes));
    });
    return args;
  }

  private deleteWorkspaceChildren(workspace: WorkspaceFolder) {
    this.controller.items.forEach((child) => {
      if (child.uri.fsPath.startsWith(workspace.uri.fsPath + path.sep)) {
        this.controller.items.delete(child.id)
      }
    })
  }

  getChild(id: string, parent: TestItem): TestItem | undefined {
    let foundChild = parent.children.get(id)
    if (foundChild) {
      return foundChild
    }
    parent.children.forEach((child) => {
      if (foundChild === undefined) {
        foundChild = this.getChild(id, child)
      }
    })
    return foundChild
  }

  convertJunitTestcases(testsuite: TestSuite): void {
    testsuite.testcase?.forEach((testcase: TestCase) => {
      const uri = Uri.file(testcase.file);
      const item = this.controller.createTestItem(testId(testcase), testcase.name, uri);
      if (testcase.line) {
        const start = new Position(testcase.line - 1, 0);
        item.range = new Range(start, start);
      }

      let dir = path.join(getWorkspaceFolder(uri).uri.fsPath, 'spec');
      let items = this.controller.items;
      for (const node of path.relative(dir, uri.fsPath).split(path.sep)) {
        dir = path.join(dir, node);
        let parent = items.get(dir);
        if (!parent) {
          parent = this.controller.createTestItem(dir, node, Uri.file(dir));
          items.add(parent);
        }
        items = parent.children;
      }
      items.add(item);
    });
  }
}

export type TestSuite = junit2json.TestSuite & {
  tests?: number;
  skipped?: number;
  errors?: number;
  failures?: number;
  time?: number;
  timestamp?: string;
  hostname?: string;
  testcase?: TestCase[];
}

export type TestCase = junit2json.TestCase & {
  file?: string;
  classname?: string;
  name?: string;
  line?: number;
  time?: number;
}

// Runs `crystal spec --junit temp_file`
export async function spawnSpecTool(
  space: WorkspaceFolder,
  dry_run: boolean = false,
  paths?: string[]
): Promise<TestSuite | void> {
  // Get compiler stuff
  const compiler = await getCompilerPath();
  const compiler_version = await getCrystalVersion();
  const config = workspace.getConfiguration('crystal-lang');

  // create a tempfile
  const tempFile = temp.path({ suffix: ".xml" })

  // execute crystal spec
  var cmd = `${shellEscape(compiler)} spec --junit_output ${shellEscape(tempFile)} --no-color ${config.get<string>("flags")} ${config.get<string>("spec-tags")}`;
  // Only valid for Crystal >= 1.11
  if (dry_run && (compiler_version.major > 1 || compiler_version.minor > 10)) {
    cmd += ` --dry-run`
  }
  if (paths) {
    cmd += ` ${paths.map((i) => shellEscape(i)).join(" ")}`
  }
  crystalOutputChannel.appendLine(`[Spec] (${space.name}) $ ` + cmd);

  await execAsync(cmd, space.uri.fsPath, `crystal-${path.basename(space.uri.fsPath)}-specs`).catch((err) => {
    if (err.stderr) {
      findProblems(err.stderr, space.uri, space.uri.fsPath)
    } else if (err.message) {
      crystalOutputChannel.appendLine(`[Spec] Error: ${err.message}`)
    } else {
      crystalOutputChannel.appendLine(`[Spec] Error: ${err.stdout}`)
    }
  });

  try {
    const suite = await junit2json.parse(await fs.readFile(tempFile)) as TestSuite;
    // A valid report means compilation succeeded, even when examples failed.
    clearProblems(space.uri.fsPath);
    return suite;
  } catch (err) {
    crystalOutputChannel.appendLine(`[Spec] Error: ${err.message}`);
  } finally {
    await fs.rm(tempFile, { force: true });
  }
}
