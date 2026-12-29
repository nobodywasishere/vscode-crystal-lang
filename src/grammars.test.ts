import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import * as onig from 'vscode-oniguruma';
import { INITIAL, Registry, parseRawGrammar } from 'vscode-textmate';
import { SnippetParser } from 'vscode-snippet-parser';

const { grammars, snippets, languages } = require('../package.json').contributes;
const read = (file: string) => readFileSync(join(__dirname, '..', file), 'utf8');

describe('TextMate grammars', () => {
	let registry: Registry;
	beforeAll(async () => {
		const wasm = readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm'));
		await onig.loadWASM(Uint8Array.from(wasm).buffer);
		registry = new Registry({
			onigLib: Promise.resolve(onig),
			getInjections: scope => grammars.filter(g => g.injectTo?.includes(scope)).map(g => g.scopeName),
			loadGrammar: async scope => {
				const grammar = grammars.find(g => g.scopeName === scope);
				if (grammar) return parseRawGrammar(read(grammar.path), grammar.path);

				// Only model the host scopes we inject into. No VS Code install required.
				if (scope !== 'text.html.markdown' && scope !== 'text.html.basic') return null;
				const patterns = scope === 'text.html.basic'
					? [{ begin: '"', end: '"', name: 'string.quoted.double.html' }]
					: [];
				return parseRawGrammar(JSON.stringify({ scopeName: scope, patterns }), 'host.json');
			},
		});
		return () => registry.dispose();
	});

	// Preserve the rule stack between lines and inspect a token on the last line.
	async function scopes(scope: string, source: string, token: string) {
		const grammar = await registry.loadGrammar(scope);
		const lines = source.split('\n');
		const last = lines.pop()!;
		let state = INITIAL;
		for (const line of lines) state = grammar.tokenizeLine(line, state).ruleStack;
		const offset = last.indexOf(token);
		expect(offset).toBeGreaterThanOrEqual(0);
		return grammar.tokenizeLine(last, state).tokens.find(t => t.startIndex <= offset && offset < t.endIndex)!
			.scopes;
	}

	it.each([
		['puts "hello #{42}"', '42', 'constant.numeric'],
		['puts "# literal"', '#', 'string.quoted'],
		['values = %w(one two)', 'one', 'string.quoted'],
		['if ready?', 'if', 'keyword.control'],
		['{% if flag?(:linux) %}', '{%', 'keyword.operator.macro'],
		['n = 6 / 2', '/', 'keyword.operator.arithmetic'],
		['p /abc/', 'abc', 'string.regexp'],
	])('highlights %s', async (source, token, scope) => {
		expect(await scopes('source.crystal', source, token)).toContainEqual(expect.stringContaining(scope));
	});

	it.each(['STR', "'STR'", 'HTML'])('requires a standalone heredoc terminator for %s', async marker => {
		const end = marker.replace(/'/g, '');
		const text = `s = <<-${marker}\n  A ${end} example\n  ${end} is still text\n  if 42`;
		expect(await scopes('source.crystal', text, 'if')).toContainEqual(
			expect.stringContaining('string.unquoted')
		);
		expect(await scopes('source.crystal', text + '\n  ' + end + '\nputs s', 'puts')).toContain(
			'support.function.kernel.crystal'
		);
	});

	it('embeds Crystal in ECR tags and quoted attributes, and leaves comments and escapes alone', async () => {
		for (const source of ['<%= 42 %>', '<input value="<%= 42 %>">']) {
			expect(await scopes('text.ecr', source, '42')).toContain('constant.numeric.integer.decimal.crystal');
		}
		expect(await scopes('text.ecr', '<%%= 42 %>', '42')).not.toContain('source.embed.crystal');
		expect(await scopes('text.ecr', '<%# 42 %>', '42')).toContain('comment.block.ecr');
		expect(await scopes('text.ecr', '<%# comment %>\n<div>', 'div')).toEqual(['text.ecr']);
	});

	it('highlights Slang filters, expressions, interpolation and comments', async () => {
		for (const source of ['crystal:\n  x = 42', '  p= 42', '  div #{42}']) {
			expect(await scopes('text.slang', source, '42')).toContain('constant.numeric.integer.decimal.crystal');
		}
		expect(await scopes('text.slang', '/ note\n  text', 'text')).toContainEqual(
			expect.stringContaining('comment.block')
		);
	});

	it.each([
		['```crystal', '```'],
		['~~~cr', '~~~~'],
		['```CRYSTAL', '````'],
	])('injects Crystal only within %s fences', async (open, close) => {
		const source = open + '\nputs 42';
		expect(await scopes('text.html.markdown', source, '42')).toContain(
			'constant.numeric.integer.decimal.crystal'
		);
		expect(await scopes('text.html.markdown', source + '\n' + close + '\n# title', 'title')).toEqual([
			'text.html.markdown',
		]);
	});
});

describe('language contributions', () => {
	it.each([
		['crystal', '.cr'],
		['slang', '.slang'],
		['ecr', '.ecr'],
	])('loads %s settings and expands every snippet', (id, ext) => {
		const language = languages.find(l => l.id === id);
		expect(language.extensions).toContain(ext);
		const config = JSON.parse(read(language.configuration));
		expect(config.brackets).toContainEqual(['(', ')']);
		expect(config.comments).toBeDefined();

		const items = JSON.parse(read(snippets.find(s => s.language === id).path));
		const expand = (name: string) => new SnippetParser().parse(items[name].body.join('\n')).toString();
		for (const name of Object.keys(items)) {
			expect(items[name].prefix, name).toBeTruthy();
			expect(expand(name), name).toBeTruthy();
			expect(expand(name), name).not.toContain('${');
		}
		for (const name of ['if elsif', 'if elsif else']) {
			expect(expand(name)).toContain('elsif bar');
		}
		if (id === 'crystal') expect(expand('inline block')).toMatch(/^\{ \|variable\|\s*\}$/);
		// ECR would emit a write between case and its first when for any intervening whitespace.
		if (id === 'ecr') expect(expand('case')).toContain('<% case exp %><% when value %>');
	});
});
