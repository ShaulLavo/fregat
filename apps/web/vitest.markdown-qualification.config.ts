import { existsSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { defineConfig } from 'vitest/config'

import { createScriptError } from '../../scripts/structured-errors.ts'
import base from './vitest.browser.config.ts'

const require = createRequire(import.meta.url)
const markdownRequire = createRequire(
  require.resolve('@workspace/markdown/utils/tree-sitter-runtime'),
)
const parserRoots = ['tree-sitter-md', 'web-tree-sitter'].map(parserPackageRoot)

function parserPackageRoot(name: string): string {
  let directory = path.dirname(realpathSync(markdownRequire.resolve(name)))
  while (!existsSync(path.join(directory, 'package.json'))) {
    const parent = path.dirname(directory)
    if (parent === directory)
      throw createScriptError('A parser package has no package root.', {
        internal: { package: name },
      })
    directory = parent
  }
  return directory
}

export default defineConfig(({ mode }) => {
  const browser = mode === 'webkit' ? 'webkit' : 'chromium'
  return {
    ...base,
    root: import.meta.dirname,
    server: {
      ...base.server,
      fs: { ...base.server?.fs, allow: (base.server?.fs?.allow ?? []).concat(parserRoots) },
    },
    optimizeDeps: {
      ...base.optimizeDeps,
      exclude: (base.optimizeDeps?.exclude ?? []).concat(['tree-sitter-md', 'web-tree-sitter']),
    },
    test: {
      ...base.test,
      name: `markdown-${browser}`,
      include: ['src/features/chat/tests/qualification*.browser.tsx'],
      exclude: [],
      browser: {
        ...base.test?.browser,
        instances: [{ browser, viewport: { height: 700, width: 900 } }],
      },
    },
  }
})
