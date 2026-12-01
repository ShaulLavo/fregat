import { beforeAll } from 'vitest'

import { initializeTreeSitterMarkdown } from '../src/utils/tree-sitter-session'

// happy-dom leaves document.compatMode undefined, which KaTeX's import-time check treats as quirks mode.
if (typeof document !== 'undefined' && document.compatMode === undefined) {
  Object.defineProperty(document, 'compatMode', { value: 'CSS1Compat', configurable: true })
}

beforeAll(() => initializeTreeSitterMarkdown())
