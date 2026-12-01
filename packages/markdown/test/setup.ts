import { beforeAll } from 'vitest'

import { initializeTreeSitterMarkdown } from '../src/utils/tree-sitter-session'

beforeAll(() => initializeTreeSitterMarkdown())
