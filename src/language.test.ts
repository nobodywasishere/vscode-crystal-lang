import { describe, expect, it, vi } from 'vitest';
import { CompletionItemKind, ExtensionContext, languages, Location, Position, SymbolKind } from 'vscode';
import { registerCompletion } from './completion';
import { registerSymbols } from './symbols';
import { crystalConfiguration } from './extension';

vi.mock('vscode-languageclient/node', () => ({}));
vi.mock('./tools', () => ({}));
vi.mock('./macro', () => ({}));
vi.mock('./tasks', () => ({}));
vi.mock('./spec', () => ({}));
vi.mock('vscode', () => ({
	languages: {
		registerDocumentSymbolProvider: vi.fn(),
		registerCompletionItemProvider: vi.fn(),
	},
	Position: class {
		constructor(public line: number, public character: number) {}
	},
	Range: class {},
	Location: class {
		constructor(public uri: string, public position: Position) {}
	},
	SymbolInformation: class {
		constructor(
			public name: string,
			public kind: SymbolKind,
			public containerName: string,
			public location: Location
		) {}
	},
	CompletionItem: class {
		constructor(public label: string, public kind: CompletionItemKind) {}
	},
	SymbolKind: {
		Class: 1,
		Struct: 2,
		Enum: 3,
		Module: 4,
		Function: 5,
		Method: 6,
		Constant: 7,
		Property: 8,
		Variable: 9,
	},
	CompletionItemKind: { Keyword: 1, Module: 2, Class: 3, Method: 4, Struct: 5 },
}));

const context = { subscriptions: [] } as ExtensionContext;

describe('Crystal editor configuration', () => {
	const { increaseIndentPattern, decreaseIndentPattern } = crystalConfiguration.indentationRules!;
	it.each([
		'select',
		'lib LibC',
		'private class Box',
		'if condition',
		'items.each do |item|',
		'def method(x)',
		'case value',
	])('indents after %s', line => {
		expect(line).toMatch(increaseIndentPattern);
	});
	it.each(['in Int32', 'else', 'when 1', 'rescue ex', 'ensure'])(
		'realigns a branch and indents its body for %s',
		line => {
			expect(line).toMatch(decreaseIndentPattern);
			expect(line).toMatch(increaseIndentPattern);
		}
	);
	it.each(['puts "we do things"', 'puts 1 if ok', '# if condition', 'index = 1', 'end'])(
		'does not add indentation after %s',
		line => {
			expect(line).not.toMatch(increaseIndentPattern);
		}
	);
	it.each(['@name', '@@count', 'empty?', 'save!', ':symbol', '10_u32'])('selects the whole word %s', word => {
		expect(crystalConfiguration.wordPattern!.exec(word)?.[0]).toBe(word);
	});
});

describe('document symbols', () => {
	function symbols(text: string, fileName = 'code.cr') {
		registerSymbols('crystal', context);
		const provider = vi.mocked(languages.registerDocumentSymbolProvider).mock.lastCall![1];
		return provider.provideDocumentSymbols(
			{ fileName, uri: fileName, getText: () => text } as any,
			undefined
		) as any[];
	}

	it('keeps sibling methods inside nested generic types across inner end statements', () => {
		const outline = symbols(
			[
				'module Example::CLI',
				'  class Box(T)',
				'    def first',
				'      if true',
				'        puts 1',
				'      end',
				'    end',
				'    private def second(value)',
				'    end',
				'  end',
				'  def self.run',
				'  end',
				'end',
				'def standalone',
				'end',
			].join('\r\n')
		);
		expect(outline.map(s => [s.name, s.kind, s.containerName, s.location.position.line])).toEqual([
			['Example::CLI', SymbolKind.Module, undefined, 0],
			['Box', SymbolKind.Class, 'Example::CLI', 1],
			['first', SymbolKind.Method, 'Box', 2],
			['second', SymbolKind.Method, 'Box', 7],
			['self.run', SymbolKind.Method, 'Example::CLI', 10],
			['standalone', SymbolKind.Function, undefined, 13],
		]);
	});

	it('recognizes declarations and ignores comments, blanks and template files', () => {
		const outline = symbols(
			[
				'# def fake',
				'',
				'alias NumberLike = Int32',
				'MAX = 4',
				'struct Label(T)',
				'  getter value : T',
				'  @state : T',
				'end',
				'enum Color',
				'end',
				'record Id, n : Int32',
				'macro announce',
				'end',
				'module Standalone; end',
				'item = 1',
			].join('\n')
		);
		expect(outline.map(s => [s.name, s.kind])).toEqual([
			['NumberLike', SymbolKind.Constant],
			['MAX', SymbolKind.Constant],
			['Label', SymbolKind.Struct],
			['value', SymbolKind.Method],
			['state', SymbolKind.Property],
			['Color', SymbolKind.Enum],
			['Id', SymbolKind.Struct],
			['announce', SymbolKind.Function],
			['Standalone', SymbolKind.Module],
			['item', SymbolKind.Variable],
		]);
		expect(outline[7].containerName).toBeUndefined();
		expect(outline[9].containerName).toBeUndefined();
		expect(symbols('class Fake', 'view.ecr')).toBeUndefined();
	});
});

describe('completions', () => {
	async function complete(text: string, triggerCharacter?: string) {
		registerCompletion('crystal', context);
		const provider = vi.mocked(languages.registerCompletionItemProvider).mock.lastCall![1];
		const document = {
			lineAt: () => ({ text }),
			getWordRangeAtPosition: () =>
				text.startsWith('foo') ? { start: new Position(0, 0), end: new Position(0, 3) } : undefined,
			getText: () => text,
		};
		return (await provider.provideCompletionItems(document as any, new Position(0, text.length), undefined, {
			triggerCharacter,
		} as any)) as any[];
	}

	it('suggests keywords and standard library types after a space', async () => {
		const items = await complete('x = ', ' ');
		expect(items.filter(i => i.label === 'in')).toHaveLength(1);
		for (const [label, kind] of [
			['in', CompletionItemKind.Keyword],
			['Array', CompletionItemKind.Class],
			['Int32', CompletionItemKind.Struct],
			['Math', CompletionItemKind.Module],
		]) {
			expect(items).toContainEqual(expect.objectContaining({ label, kind }));
		}
	});

	it('distinguishes pseudo-methods from top-level methods and leaves comments alone', async () => {
		const methods = await complete('foo.', '.');
		expect(methods.map(i => i.label)).toContain('nil?');
		expect(methods.map(i => i.label)).not.toContain('puts');
		expect(await complete('')).toContainEqual(
			expect.objectContaining({ label: 'puts', kind: CompletionItemKind.Method })
		);
		expect(await complete('\t# foo.', '.')).toEqual([]);
	});
});
