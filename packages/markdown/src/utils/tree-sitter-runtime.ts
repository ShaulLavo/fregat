import parser from 'web-tree-sitter/web-tree-sitter.wasm?url'
import grammar from 'tree-sitter-md/tree-sitter-markdown.wasm?url'
import mathGrammar from 'tree-sitter-md/tree-sitter-markdown-math.wasm?url'
import resolver from 'tree-sitter-md/tree-sitter-md.wasm?url'

export { memoryBytes } from 'tree-sitter-md'

export const treeSitterMarkdownAssets = { parser, grammar, mathGrammar, resolver }
