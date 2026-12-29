import {
	CancellationToken,
	DocumentSelector,
	DocumentSymbol,
	DocumentSymbolProvider,
	ExtensionContext,
	languages,
	Location,
	Position,
	ProviderResult,
	SymbolKind,
	SymbolInformation,
	TextDocument,
} from 'vscode';

const TYPE_PATTERN =
	/^\s*(?:private\s+)?(?:abstract\s+)?(module|lib|class|struct|record|enum|union)\s+(\w+(?:::\w+)*)\b/;
const TYPE_KINDS = {
	module: SymbolKind.Module,
	lib: SymbolKind.Module,
	class: SymbolKind.Class,
	struct: SymbolKind.Struct,
	record: SymbolKind.Struct,
	enum: SymbolKind.Enum,
	union: SymbolKind.Enum,
};
const MACRO_PATTERN =
	/^\s*(?:private\s+)?macro\s+(\w+)(?:[\w\(\)\*,_]+)?[\r\n;]?$/;
const CONSTANT_PATTERN =
	/^\s*(?:private\s+)?(?:(?:alias|type)\s+)?([A-Z]\w*)\s*=(?!=|>)/;
const DEF_PATTERN =
	/^\s*(abstract\s+)?(?:(?:private|protected)\s+)?(def|fun)\s+([^\s(;]+)/;
const PROPERTY_PATTERN =
	/^\s*(?:(?:private|protected)\s+)?(?:class_)?(?:property|getter|setter)(?:!|\?)?\s+(\w+)(?:(?:\s+:\s+\w+)?(?:\s*=.+)?)?(?:,\s*)?[\r\n;]?/;
const IVAR_PATTERN = /^\s*@(\w+)\s+[:=].+[\r\n;]?$/;
const CLASS_IVAR_PATTERN = /^\s*@@(\w+)\s+[:=].+[\r\n;]?$/;
const VARIABLE_PATTERN = /^\s*(\w+)\s+[:=].+[\r\n;]?$/;

class CrystalDocumentSymbolProvider implements DocumentSymbolProvider {
	private symbols: SymbolInformation[];
	private containers: { name: string; indent: number }[];

	provideDocumentSymbols(
		document: TextDocument,
		token: CancellationToken
	): ProviderResult<SymbolInformation[] | DocumentSymbol[]> {
		this.symbols = [];
		this.containers = [];

		if (document.fileName.endsWith(".ecr")) return;

		const lines = document
			.getText()
			.split(/\r?\n/);
		let matches: RegExpExecArray;

		for (let [index, line] of lines.entries()) {
			if (/^\s*#.*/.test(line)) continue;

			// Only a matching dedent closes the enclosing type. Inner methods and
			// control flow have their own ends and do not create type containers.
			const indent = line.search(/\S/);
			if (/^\s*end\b/.test(line)) {
				while (this.containers.length && this.containers[this.containers.length - 1].indent >= indent) {
					this.containers.pop();
				}
				continue;
			}

			matches = DEF_PATTERN.exec(line);
			if (matches && matches.length) {
				this.create(
					matches[3],
					this.containers.length ? SymbolKind.Method : SymbolKind.Function,
					document,
					index
				);
				continue;
			}

			matches = MACRO_PATTERN.exec(line);
			if (matches && matches.length) {
				this.create(matches[1], SymbolKind.Function, document, index);
				continue;
			}

			matches = TYPE_PATTERN.exec(line);
			if (matches) {
				const [, type, name] = matches;
				this.create(name, TYPE_KINDS[type], document, index);
				const opensBlock = type !== 'record' || /\bdo\s*(?:#.*)?$/.test(line);
				if (opensBlock && !/;\s*end\s*(?:#.*)?$/.test(line)) {
					this.containers.push({ name, indent });
				}
				continue;
			}

			matches = PROPERTY_PATTERN.exec(line);
			if (matches && matches.length) {
				this.create(matches[1], SymbolKind.Method, document, index);
				continue;
			}

			matches = CONSTANT_PATTERN.exec(line);
			if (matches && matches.length) {
				this.create(matches[1], SymbolKind.Constant, document, index);
				continue;
			}

			matches = IVAR_PATTERN.exec(line);
			if (matches && matches.length) {
				this.create(matches[1], SymbolKind.Property, document, index);
				continue;
			}

			matches = CLASS_IVAR_PATTERN.exec(line);
			if (matches && matches.length) {
				this.create(matches[1], SymbolKind.Property, document, index);
				continue;
			}

			matches = VARIABLE_PATTERN.exec(line);
			if (matches && matches.length) {
				this.create(matches[1], SymbolKind.Variable, document, index);
				continue;
			}
		}

		return this.symbols;
	}

	private create(
		name: string,
		kind: SymbolKind,
		{ uri }: TextDocument,
		index: number
	): void {
		const loc = new Location(uri, new Position(index, 0));
		this.symbols.push(
			new SymbolInformation(name, kind, this.containers[this.containers.length - 1]?.name, loc)
		);
	}
}

export function registerSymbols(
	selector: DocumentSelector,
	context: ExtensionContext
): void {
	context.subscriptions.push(
		languages.registerDocumentSymbolProvider(
			selector,
			new CrystalDocumentSymbolProvider()
		)
	);
}
