import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

import { FsError } from '../errors'
import { createWorkspacePaths, isIgnoredPath, localFilesystemPath, toPosix } from '../path'

describe('workspace paths', () => {
  it('follows native links before interpreting parent segments', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'platform-native-paths-'))
    try {
      const paths = createWorkspacePaths(root)
      const child = path.join(root, 'nested', 'child')
      const link = path.join(root, 'link')
      await mkdir(child, { recursive: true })
      await symlink(child, link, 'dir')
      await writeFile(path.join(root, 'target.ts'), 'decoy')
      await writeFile(path.join(root, 'nested', 'target.ts'), 'actual')

      await expect(localFilesystemPath(paths, { path: `${link}/../target.ts` })).resolves.toBe(
        'nested/target.ts',
      )
      await expect(
        localFilesystemPath(paths, {
          path: '../target.ts',
          directoryUri: pathToFileURL(link).href,
        }),
      ).resolves.toBe('nested/target.ts')
      await expect(localFilesystemPath(paths, { path: path.dirname(root) })).rejects.toMatchObject({
        code: 'PATH_OUTSIDE_WORKSPACE',
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('normalizes client paths while keeping resolution inside the workspace', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'platform-paths-'))
    const paths = createWorkspacePaths(root)

    expect(paths.resolve('src/../README.md')).toEqual({
      absolutePath: path.join(root, 'README.md'),
      relativePath: 'README.md',
    })
    expect(paths.toRelative(path.join(root, 'src/index.ts'))).toBe('src/index.ts')
  })

  it('rejects absolute, parent, Windows, and NUL paths', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'platform-paths-'))
    const paths = createWorkspacePaths(root)

    for (const input of ['/tmp/file', '../secret', 'C:/secret', 'a\\b', 'a\0b']) {
      expect(() => paths.resolve(input)).toThrow(FsError)
    }
  })

  it('detects ignored path segments and converts platform separators', () => {
    expect(isIgnoredPath('src/node_modules/pkg/index.js')).toBe(true)
    expect(isIgnoredPath('.evlog/logs/2026-05-25.jsonl')).toBe(true)
    expect(isIgnoredPath('apps/server/logs/2026-05-25.jsonl')).toBe(true)
    expect(isIgnoredPath('src/components/button.tsx')).toBe(false)
    expect(toPosix(['src', 'file.ts'].join(path.sep))).toBe('src/file.ts')
  })
})
