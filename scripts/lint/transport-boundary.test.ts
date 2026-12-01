import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { findTransportBoundaryViolations, scanSourceForServerImports } from './transport-boundary'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function createCleanFixtureRepo() {
  const root = mkdtempSync(path.join(tmpdir(), 'transport-boundary-'))
  tempDirs.push(root)

  writeJson(root, 'packages/contracts/package.json', {
    name: '@workspace/contracts',
    dependencies: { valibot: '^1.5.0' },
  })
  writeJson(root, 'packages/utils/package.json', {
    name: '@workspace/utils',
    dependencies: {},
  })
  writeJson(root, 'packages/client-core/package.json', {
    name: '@workspace/client-core',
    dependencies: {
      '@workspace/contracts': 'workspace:*',
      '@workspace/utils': 'workspace:*',
    },
    devDependencies: { server: 'workspace:*' },
  })
  writeJson(root, 'apps/web/package.json', {
    name: 'web',
    dependencies: { '@workspace/client-core': 'workspace:*' },
    devDependencies: { server: 'workspace:*' },
  })
  writeJson(root, 'apps/tui/package.json', {
    name: 'tui',
    dependencies: { '@workspace/client-core': 'workspace:*' },
    devDependencies: { server: 'workspace:*' },
  })
  writeJson(root, 'apps/server/package.json', {
    name: 'server',
    exports: { './testing': './src/testing.ts' },
  })
  writeJson(root, 'turbo.json', {
    tasks: {
      build: { dependsOn: ['^build'] },
      typecheck: { dependsOn: ['^typecheck'] },
      '@workspace/client-core#build': { dependsOn: ['@workspace/contracts#build'] },
      '@workspace/client-core#typecheck': { dependsOn: ['@workspace/contracts#typecheck'] },
      'web#build': { dependsOn: ['@workspace/client-core#build'] },
      'web#typecheck': { dependsOn: ['@workspace/client-core#typecheck'] },
      'tui#build': { dependsOn: ['@workspace/client-core#build'] },
      'tui#typecheck': { dependsOn: ['@workspace/client-core#typecheck'] },
    },
  })
  writeFile(
    root,
    'packages/client-core/src/transport/client.ts',
    "import type { PlatformTransportRoutes } from '@workspace/contracts/transport'\nexport type Routes = PlatformTransportRoutes\n",
  )
  return root
}

function writeJson(root: string, relativePath: string, value: unknown) {
  writeFile(root, relativePath, JSON.stringify(value, null, 2))
}

function writeFile(root: string, relativePath: string, content: string) {
  const fullPath = path.join(root, relativePath)
  mkdirSync(path.dirname(fullPath), { recursive: true })
  writeFileSync(fullPath, content)
}

describe('transport-boundary', () => {
  it('passes on a clean workspace graph', () => {
    const root = createCleanFixtureRepo()
    expect(findTransportBoundaryViolations(root)).toEqual([])
  })

  it('flags production manifest, retired client-contract, Turbo edge, and source imports', () => {
    const root = createCleanFixtureRepo()
    writeJson(root, 'packages/client-core/package.json', {
      name: '@workspace/client-core',
      dependencies: { server: 'workspace:*' },
    })
    writeJson(root, 'apps/server/package.json', {
      name: 'server',
      exports: { './client-contract': './src/client-contract.ts' },
    })
    writeFile(root, 'apps/server/src/client-contract.ts', 'export type App = {}\n')
    writeJson(root, 'turbo.json', {
      tasks: {
        '@workspace/client-core#build': { dependsOn: ['^build'] },
        '@workspace/client-core#typecheck': { dependsOn: ['server#typecheck'] },
        'web#build': { dependsOn: ['@workspace/client-core#build'] },
        'web#typecheck': { dependsOn: ['@workspace/client-core#typecheck'] },
        'tui#build': { dependsOn: ['@workspace/client-core#build'] },
        'tui#typecheck': { dependsOn: ['@workspace/client-core#typecheck'] },
      },
    })
    writeFile(
      root,
      'apps/web/src/bad.ts',
      "import type { App } from 'server/client-contract'\nexport type X = App\n",
    )
    writeFile(
      root,
      'apps/tui/src/relative.ts',
      "export { createApp } from '../../../apps/server/src/app'\n",
    )
    // Test files are allowed to import `server/testing`.
    writeFile(
      root,
      'apps/web/src/features/demo/tests/fixture.test.ts',
      "import { createApp } from 'server/testing'\nexport const app = createApp\n",
    )

    const findings = findTransportBoundaryViolations(root)
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('packages/client-core/package.json'),
        expect.stringContaining('apps/server/src/client-contract.ts'),
        expect.stringContaining('./client-contract'),
        expect.stringContaining('@workspace/client-core#build'),
        expect.stringContaining('@workspace/client-core#typecheck'),
        expect.stringContaining('apps/web/src/bad.ts:1'),
        expect.stringContaining('apps/tui/src/relative.ts:1'),
      ]),
    )
    expect(findings.some((item) => item.includes('fixture.test.ts'))).toBe(false)
  })

  it('catches TypeScript import() type queries, dynamic imports, and require while ignoring comments', () => {
    const source = [
      "// import { App } from 'server/client-contract'",
      "const note = 'from server/testing'",
      "export type App = import('server/testing').App",
      "export type ServerModule = typeof import('server/testing')",
      "const loader = () => import('server/testing')",
      "const required = require('server/testing')",
      'export { note, loader, required }',
    ].join('\n')

    expect(scanSourceForServerImports(source, 'apps/web/src/type-query.ts')).toEqual([
      'apps/web/src/type-query.ts:3: production code must not import "server/testing"',
      'apps/web/src/type-query.ts:4: production code must not import "server/testing"',
      'apps/web/src/type-query.ts:5: production code must not import "server/testing"',
      'apps/web/src/type-query.ts:6: production code must not import "server/testing"',
    ])
  })

  it('flags transitive manifest dependencies on server through intermediate workspaces', () => {
    const root = createCleanFixtureRepo()
    writeJson(root, 'packages/utils/package.json', {
      name: '@workspace/utils',
      dependencies: { server: 'workspace:*' },
    })

    const findings = findTransportBoundaryViolations(root)
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          'packages/client-core/package.json: transitive production dependency reaches "server" via @workspace/client-core -> @workspace/utils -> server',
        ),
        expect.stringContaining(
          'apps/web/package.json: transitive production dependency reaches "server" via web -> @workspace/client-core -> @workspace/utils -> server',
        ),
        expect.stringContaining(
          'apps/tui/package.json: transitive production dependency reaches "server" via tui -> @workspace/client-core -> @workspace/utils -> server',
        ),
      ]),
    )
  })

  it('flags transitive Turbo task dependencies reaching server directly or via caret expansion', () => {
    const root = createCleanFixtureRepo()
    writeJson(root, 'packages/utils/package.json', {
      name: '@workspace/utils',
      devDependencies: { server: 'workspace:*' },
    })
    writeJson(root, 'packages/contracts/package.json', {
      name: '@workspace/contracts',
      dependencies: { '@workspace/utils': 'workspace:*' },
    })
    writeJson(root, 'turbo.json', {
      tasks: {
        build: { dependsOn: ['^build'] },
        typecheck: { dependsOn: ['^typecheck'] },
        '@workspace/utils#typecheck': { dependsOn: ['server#typecheck'] },
        '@workspace/client-core#build': { dependsOn: ['@workspace/contracts#build'] },
        '@workspace/client-core#typecheck': { dependsOn: ['@workspace/utils#typecheck'] },
        'web#build': { dependsOn: ['@workspace/client-core#build'] },
        'web#typecheck': { dependsOn: ['@workspace/client-core#typecheck'] },
        'tui#build': { dependsOn: ['@workspace/client-core#build'] },
        'tui#typecheck': { dependsOn: ['@workspace/client-core#typecheck'] },
      },
    })

    const findings = findTransportBoundaryViolations(root)
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          'turbo.json: "@workspace/client-core#build" transitively depends on "server#build"',
        ),
        expect.stringContaining(
          'turbo.json: "web#typecheck" must not depend on "server#typecheck"',
        ),
      ]),
    )
  })

  it('flags workspace-level turbo.json task overrides that introduce server edges', () => {
    const root = createCleanFixtureRepo()
    writeJson(root, 'packages/contracts/turbo.json', {
      extends: ['//'],
      tasks: {
        build: { dependsOn: ['server#build'] },
      },
    })

    const findings = findTransportBoundaryViolations(root)
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          'turbo.json: "web#build" must not depend on "server#build" (via web#build -> @workspace/client-core#build -> @workspace/contracts#build -> server#build)',
        ),
        expect.stringContaining(
          'turbo.json: "tui#build" must not depend on "server#build" (via tui#build -> @workspace/client-core#build -> @workspace/contracts#build -> server#build)',
        ),
        expect.stringContaining(
          'turbo.json: "@workspace/client-core#build" must not depend on "server#build"',
        ),
      ]),
    )
  })

  it('expands $TURBO_EXTENDS$ in workspace turbo.json overrides so inherited edges stay checked', () => {
    const root = createCleanFixtureRepo()
    writeJson(root, 'packages/client-core/turbo.json', {
      extends: ['//'],
      tasks: {
        build: { dependsOn: ['$TURBO_EXTENDS$'] },
      },
    })
    writeJson(root, 'packages/contracts/turbo.json', {
      extends: ['//'],
      tasks: {
        build: { dependsOn: ['$TURBO_EXTENDS$', 'server#build'] },
      },
    })

    const findings = findTransportBoundaryViolations(root)
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          'turbo.json: "web#build" must not depend on "server#build" (via web#build -> @workspace/client-core#build -> @workspace/contracts#build -> server#build)',
        ),
      ]),
    )
  })

  it('flags production tsconfigs that pull apps/server files into the TypeScript program', () => {
    const root = createCleanFixtureRepo()
    writeFile(root, 'apps/server/src/testing.ts', 'export const marker = 1\n')
    writeFile(
      root,
      'packages/client-core/src/leaked.test.ts',
      "import { marker } from '../../../apps/server/src/testing'\nexport const value = marker\n",
    )
    writeJson(root, 'packages/client-core/tsconfig.json', {
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        moduleResolution: 'bundler',
        noEmit: true,
        skipLibCheck: true,
      },
      include: ['src'],
    })

    const findings = findTransportBoundaryViolations(root)
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          'packages/client-core/tsconfig.json: production TypeScript program includes 1 apps/server file(s)',
        ),
      ]),
    )
  })
})
