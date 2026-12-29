import {
	CancellationToken,
	CompletionContext,
	CompletionItem,
	CompletionItemKind,
	CompletionItemProvider,
	CompletionList,
	DocumentSelector,
	ExtensionContext,
	languages,
	Position,
	Range,
	TextDocument,
} from 'vscode';
import globals from './definitions/globals';
import methods from './definitions/methods';
import { KEYWORDS } from './definitions/index';

const COMPLETION_KEYWORDS: string[][] = KEYWORDS.map((kw) => [kw, ""])

class CrystalCompletionItemProvider implements CompletionItemProvider {
	private completions: CompletionItem[];

	async provideCompletionItems(
		document: TextDocument,
		position: Position,
		token: CancellationToken,
		context: CompletionContext
	): Promise<CompletionItem[] | CompletionList<CompletionItem>> {
		this.completions = [];

		const line = document.lineAt(position.line);
		if (!line || /^\s*#(?!\{)/.test(line.text)) return [];

		// TODO: These should be added where types or classes are appropriate
		if (context.triggerCharacter == " ") {
			this.push(COMPLETION_KEYWORDS, CompletionItemKind.Keyword);
			this.push(globals.CLASSES, CompletionItemKind.Class);
			this.push(globals.MODULES, CompletionItemKind.Module);
			this.push(globals.STRUCTS, CompletionItemKind.Struct);
		}

		const column = new Position(
			position.line,
			position.character > 2 ? position.character - 2 : 0
		);
		const dot = new Position(position.line, column.character + 1);
		const range =
			document.getWordRangeAtPosition(dot) ||
			document.getWordRangeAtPosition(column);
		// TODO: check symbols

		if (range) {
			const text = document.getText(
				new Range(
					range.start.line,
					range.start.character,
					range.end.line,
					range.end.character + 1
				)
			);

			if (text.endsWith('.')) {
				this.push(methods.PSEUDO, CompletionItemKind.Method);
			}
		} else {
			this.push(methods.TOP_LEVEL, CompletionItemKind.Method);
		}

		return this.completions;
	}

	private push(data: string[][], kind: CompletionItemKind): void {
		data.forEach(d => this.create(d, kind));
	}

	private create(data: string[], kind: CompletionItemKind): void {
		const comp = new CompletionItem(data[0], kind);
		comp.detail = data[1];
		comp.documentation = data[2];
		comp.sortText = ('0000' + this.completions.length).slice(-4);
		this.completions.push(comp);
	}
}

export function registerCompletion(
	selector: DocumentSelector,
	context: ExtensionContext
): void {
	context.subscriptions.push(
		languages.registerCompletionItemProvider(
			selector,
			new CrystalCompletionItemProvider(),
			'.',
			'::',
			' '
		)
	);
}
