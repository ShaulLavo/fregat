import { randomUUID } from 'node:crypto'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { BatchEditOperation, WatchServerMessage } from '@workspace/contracts'
import { defaultBatchEditDriver, type BatchEditDriver } from '../batch-edit'
import { FsError } from '../errors'
import { textFileVersion } from '../io/version'
import { FileSystemService } from '../service'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })))
})

describe('batch edit service', () => {
  it('applies write, create, rename, copy, and delete in one call with prior chains', async () => {
    const fixture = await createFixture()
    try {
      const existingPath = path.join(fixture.root, 'existing.txt')
      await writeFile(existingPath, 'before')
      const existingStat = await lstat(existingPath)
      const writeId = randomUUID()

      const result = await fixture.service.batchEdit({
        operations: [
          {
            expected: {
              kind: 'snapshot',
              mtimeMs: existingStat.mtimeMs,
              version: textFileVersion('before'),
            },
            index: 0,
            kind: 'write',
            path: 'existing.txt',
            text: 'after',
          },
          {
            destination: { kind: 'missing' },
            folder: true,
            ignoreIfExists: false,
            index: 1,
            kind: 'create',
            overwrite: false,
            path: 'dir',
          },
          {
            content: 'hello',
            destination: { kind: 'missing' },
            ignoreIfExists: false,
            index: 2,
            kind: 'create',
            overwrite: false,
            path: 'dir/created.txt',
          },
          {
            expected: { kind: 'prior', operationIndex: 2 },
            index: 3,
            kind: 'write',
            path: 'dir/created.txt',
            text: 'updated',
          },
          {
            destination: { kind: 'missing' },
            index: 4,
            kind: 'copy',
            newPath: 'dir/copied.txt',
            oldPath: 'dir/created.txt',
            source: { kind: 'prior', operationIndex: 3 },
          },
          {
            destination: { kind: 'missing' },
            ignoreIfExists: false,
            index: 5,
            kind: 'rename',
            newPath: 'dir/moved.txt',
            oldPath: 'dir/created.txt',
            overwrite: false,
            source: { kind: 'prior', operationIndex: 4 },
          },
          {
            expected: { kind: 'prior', operationIndex: 4 },
            ignoreIfNotExists: false,
            index: 6,
            kind: 'delete',
            path: 'dir/copied.txt',
            recursive: false,
          },
        ],
        workspace: '',
        writeId,
      })

      expect(result.status).toBe('applied')
      expect(result.writeId).toBe(writeId)
      expect(result.applied).toHaveLength(7)
      expect(await readFile(path.join(fixture.root, 'existing.txt'), 'utf8')).toBe('after')
      expect(await readFile(path.join(fixture.root, 'dir/moved.txt'), 'utf8')).toBe('updated')
      await expect(lstat(path.join(fixture.root, 'dir/created.txt'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
      await expect(lstat(path.join(fixture.root, 'dir/copied.txt'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
      expect(await tempFileNames(fixture.root)).toEqual([])
      expect(await tempFileNames(path.join(fixture.root, 'dir'))).toEqual([])
    } finally {
      await fixture.close()
    }
  })

  it('handles no-op ignoreIfExists, ignoreIfNotExists, and self-rename cleanly', async () => {
    const fixture = await createFixture()
    try {
      const target = path.join(fixture.root, 'keep.txt')
      await writeFile(target, 'keep')
      const stat = await lstat(target)

      const result = await fixture.service.batchEdit({
        operations: [
          {
            content: 'ignored',
            destination: { kind: 'present', type: 'file' },
            ignoreIfExists: true,
            index: 0,
            kind: 'create',
            overwrite: false,
            path: 'keep.txt',
          },
          {
            expected: { kind: 'missing' },
            ignoreIfNotExists: true,
            index: 1,
            kind: 'delete',
            path: 'missing.txt',
            recursive: false,
          },
          {
            destination: { kind: 'prior', operationIndex: 0 },
            ignoreIfExists: false,
            index: 2,
            kind: 'rename',
            newPath: 'keep.txt',
            oldPath: 'keep.txt',
            overwrite: false,
            source: { kind: 'prior', operationIndex: 0 },
          },
        ],
        workspace: '',
        writeId: randomUUID(),
      })

      expect(result.status).toBe('applied')
      expect(result.applied.every((item) => item.ignored === true)).toBe(true)
      expect(await readFile(target, 'utf8')).toBe('keep')
      expect((await lstat(target)).mtimeMs).toBe(stat.mtimeMs)
    } finally {
      await fixture.close()
    }
  })

  it('deletes an empty directory with empty: true and refuses a non-empty directory upfront', async () => {
    const fixture = await createFixture()
    try {
      await mkdir(path.join(fixture.root, 'empty-dir'))
      await mkdir(path.join(fixture.root, 'non-empty-dir'))
      await writeFile(path.join(fixture.root, 'non-empty-dir/child.txt'), 'child')

      await expect(
        fixture.service.batchEdit({
          operations: [
            {
              expected: { empty: true, kind: 'present', type: 'directory' },
              ignoreIfNotExists: false,
              index: 0,
              kind: 'delete',
              path: 'non-empty-dir',
              recursive: false,
            },
          ],
          workspace: '',
          writeId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'WORKSPACE_EDIT_STALE', statusCode: 409 })

      expect(await readFile(path.join(fixture.root, 'non-empty-dir/child.txt'), 'utf8')).toBe(
        'child',
      )

      const deleted = await fixture.service.batchEdit({
        operations: [
          {
            expected: { empty: true, kind: 'present', type: 'directory' },
            ignoreIfNotExists: false,
            index: 0,
            kind: 'delete',
            path: 'empty-dir',
            recursive: false,
          },
        ],
        workspace: '',
        writeId: randomUUID(),
      })

      expect(deleted.status).toBe('applied')
      await expect(lstat(path.join(fixture.root, 'empty-dir'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
    } finally {
      await fixture.close()
    }
  })

  it('rejects upfront stale preflight with zero target writes and zero leftover temp files', async () => {
    const fixture = await createFixture()
    try {
      const firstPath = path.join(fixture.root, 'a.txt')
      const secondPath = path.join(fixture.root, 'b.txt')
      const thirdPath = path.join(fixture.root, 'c.txt')
      await writeFile(firstPath, 'a-before')
      await writeFile(secondPath, 'b-before')
      await writeFile(thirdPath, 'c-before')
      const [firstStat, secondStat, thirdStat] = await Promise.all([
        lstat(firstPath),
        lstat(secondPath),
        lstat(thirdPath),
      ])

      await writeFile(secondPath, 'b-external')

      await expect(
        fixture.service.batchEdit({
          operations: [
            writeOp(0, 'a.txt', 'a-before', 'a-after', firstStat.mtimeMs),
            writeOp(1, 'b.txt', 'b-before', 'b-after', secondStat.mtimeMs),
            writeOp(2, 'c.txt', 'c-before', 'c-after', thirdStat.mtimeMs),
          ],
          workspace: '',
          writeId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'WORKSPACE_EDIT_STALE', statusCode: 409 })

      expect(await readFile(firstPath, 'utf8')).toBe('a-before')
      expect(await readFile(secondPath, 'utf8')).toBe('b-external')
      expect(await readFile(thirdPath, 'utf8')).toBe('c-before')
      expect(await tempFileNames(fixture.root)).toEqual([])
    } finally {
      await fixture.close()
    }
  })

  it('rejects upfront symlink escape and moved ancestor without touching disk', async () => {
    const fixture = await createFixture()
    try {
      const outside = await mkdtemp(path.join(tmpdir(), 'platform-batch-outside-'))
      roots.push(outside)
      await writeFile(path.join(outside, 'secret.txt'), 'secret')
      await symlink(path.join(outside, 'secret.txt'), path.join(fixture.root, 'escape.txt'))
      await mkdir(path.join(fixture.root, 'folder'))
      await writeFile(path.join(fixture.root, 'folder/inside.txt'), 'inside')
      const insideStat = await lstat(path.join(fixture.root, 'folder/inside.txt'))

      await expect(
        fixture.service.batchEdit({
          operations: [
            {
              content: 'new',
              destination: { kind: 'missing' },
              ignoreIfExists: false,
              index: 0,
              kind: 'create',
              overwrite: false,
              path: 'good.txt',
            },
            {
              content: 'pwn',
              destination: { kind: 'missing' },
              ignoreIfExists: false,
              index: 1,
              kind: 'create',
              overwrite: true,
              path: 'escape.txt',
            },
          ],
          workspace: '',
          writeId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'PATH_OUTSIDE_WORKSPACE', statusCode: 403 })

      await expect(lstat(path.join(fixture.root, 'good.txt'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
      expect(await readFile(path.join(outside, 'secret.txt'), 'utf8')).toBe('secret')

      await expect(
        fixture.service.batchEdit({
          operations: [
            {
              destination: { kind: 'missing' },
              ignoreIfExists: false,
              index: 0,
              kind: 'rename',
              newPath: 'moved-folder',
              oldPath: 'folder',
              overwrite: false,
              source: { kind: 'present', type: 'directory' },
            },
            writeOp(1, 'folder/inside.txt', 'inside', 'after', insideStat.mtimeMs),
          ],
          workspace: '',
          writeId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'WORKSPACE_EDIT_INVALID', statusCode: 400 })

      expect(await readFile(path.join(fixture.root, 'folder/inside.txt'), 'utf8')).toBe('inside')
    } finally {
      await fixture.close()
    }
  })

  it('returns an accurate typed partial result when a later atomic rename fails', async () => {
    const failTarget = 'second.txt'
    const driver: BatchEditDriver = {
      ...defaultBatchEditDriver,
      async rename(from, to) {
        if (path.basename(String(to)) === failTarget) {
          throw new FsError('OPERATION_FAILED')
        }
        return defaultBatchEditDriver.rename(from, to)
      },
    }
    const fixture = await createFixture({ driver })
    try {
      const aPath = path.join(fixture.root, 'first.txt')
      const bPath = path.join(fixture.root, 'second.txt')
      const cPath = path.join(fixture.root, 'third.txt')
      await writeFile(aPath, 'a-before')
      await writeFile(bPath, 'b-before')
      await writeFile(cPath, 'c-before')
      const [aStat, bStat, cStat] = await Promise.all([lstat(aPath), lstat(bPath), lstat(cPath)])
      const writeId = randomUUID()

      const result = await fixture.service.batchEdit({
        operations: [
          writeOp(0, 'first.txt', 'a-before', 'a-after', aStat.mtimeMs),
          writeOp(1, 'second.txt', 'b-before', 'b-after', bStat.mtimeMs),
          writeOp(2, 'third.txt', 'c-before', 'c-after', cStat.mtimeMs),
        ],
        workspace: '',
        writeId,
      })

      expect(result.status).toBe('partial')
      if (result.status !== 'partial') return
      expect(result.writeId).toBe(writeId)
      expect(result.applied).toEqual([
        expect.objectContaining({ index: 0, kind: 'write', path: 'first.txt' }),
      ])
      expect(result.failed).toMatchObject({
        code: 'OPERATION_FAILED',
        index: 1,
        kind: 'write',
        path: 'second.txt',
      })
      expect(result.unattempted).toEqual([2])
      expect(result.entries).toEqual([
        expect.objectContaining({
          exists: true,
          path: 'first.txt',
          type: 'file',
          version: textFileVersion('a-after'),
        }),
      ])
      expect(await readFile(aPath, 'utf8')).toBe('a-after')
      expect(await readFile(bPath, 'utf8')).toBe('b-before')
      expect(await readFile(cPath, 'utf8')).toBe('c-before')
      expect(await tempFileNames(fixture.root)).toEqual([])
    } finally {
      await fixture.close()
    }
  })

  it('rejects last-target drift after staging and returns a typed partial result without clobbering', async () => {
    let targetToDrift = ''
    let stagedCount = 0
    const driver: BatchEditDriver = {
      ...defaultBatchEditDriver,
      async open(filePath, flags, mode) {
        const handle = await defaultBatchEditDriver.open(filePath, flags, mode)
        if (String(filePath).includes('.platform-write-')) {
          stagedCount += 1
          if (stagedCount === 2 && targetToDrift) {
            await writeFile(targetToDrift, 'external-drift')
          }
        }
        return handle
      },
    }
    const fixture = await createFixture({ driver })
    try {
      const aPath = path.join(fixture.root, 'a.txt')
      const bPath = path.join(fixture.root, 'b.txt')
      const cPath = path.join(fixture.root, 'c.txt')
      targetToDrift = bPath
      await writeFile(aPath, 'a-before')
      await writeFile(bPath, 'b-before')
      await writeFile(cPath, 'c-before')
      const [aStat, bStat, cStat] = await Promise.all([lstat(aPath), lstat(bPath), lstat(cPath)])

      const result = await fixture.service.batchEdit({
        operations: [
          writeOp(0, 'a.txt', 'a-before', 'a-after', aStat.mtimeMs),
          writeOp(1, 'b.txt', 'b-before', 'b-after', bStat.mtimeMs),
          writeOp(2, 'c.txt', 'c-before', 'c-after', cStat.mtimeMs),
        ],
        workspace: '',
        writeId: randomUUID(),
      })

      expect(result.status).toBe('partial')
      if (result.status !== 'partial') return
      expect(result.applied).toHaveLength(1)
      expect(result.applied[0]?.path).toBe('a.txt')
      expect(result.failed).toMatchObject({
        code: 'WORKSPACE_EDIT_STALE',
        index: 1,
        path: 'b.txt',
      })
      expect(result.unattempted).toEqual([2])
      expect(await readFile(aPath, 'utf8')).toBe('a-after')
      expect(await readFile(bPath, 'utf8')).toBe('external-drift')
      expect(await readFile(cPath, 'utf8')).toBe('c-before')
      expect(await tempFileNames(fixture.root)).toEqual([])
    } finally {
      await fixture.close()
    }
  })

  it('rejects cross-device rename with WORKSPACE_EDIT_DEVICE_UNSUPPORTED without fallback', async () => {
    const driver: BatchEditDriver = {
      ...defaultBatchEditDriver,
      async rename() {
        const error = Object.assign(new TypeError('cross-device link'), { code: 'EXDEV' })
        throw error
      },
    }
    const fixture = await createFixture({ driver })
    try {
      const sourcePath = path.join(fixture.root, 'from.txt')
      await writeFile(sourcePath, 'content')

      await expect(
        fixture.service.batchEdit({
          operations: [
            {
              destination: { kind: 'missing' },
              ignoreIfExists: false,
              index: 0,
              kind: 'rename',
              newPath: 'to.txt',
              oldPath: 'from.txt',
              overwrite: false,
              source: { kind: 'present', type: 'file' },
            },
          ],
          workspace: '',
          writeId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'WORKSPACE_EDIT_DEVICE_UNSUPPORTED', statusCode: 409 })

      expect(await readFile(sourcePath, 'utf8')).toBe('content')
      await expect(lstat(path.join(fixture.root, 'to.txt'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
    } finally {
      await fixture.close()
    }
  })

  it('returns typed partial failure when recursive directory copy fails mid-tree', async () => {
    const driver: BatchEditDriver = {
      ...defaultBatchEditDriver,
      async cp(from, to, options) {
        const destination = String(to)
        await mkdir(destination, { recursive: true })
        await writeFile(path.join(destination, 'partial.txt'), 'copied')
        void from
        void options
        throw new FsError('OPERATION_FAILED')
      },
    }
    const fixture = await createFixture({ driver })
    try {
      await mkdir(path.join(fixture.root, 'src-dir'))
      await writeFile(path.join(fixture.root, 'src-dir/a.txt'), 'a')
      await writeFile(path.join(fixture.root, 'before.txt'), 'before')
      const beforeStat = await lstat(path.join(fixture.root, 'before.txt'))

      const result = await fixture.service.batchEdit({
        operations: [
          writeOp(0, 'before.txt', 'before', 'after', beforeStat.mtimeMs),
          {
            destination: { kind: 'missing' },
            index: 1,
            kind: 'copy',
            newPath: 'dst-dir',
            oldPath: 'src-dir',
            recursive: true,
            source: { kind: 'present', type: 'directory' },
          },
        ],
        workspace: '',
        writeId: randomUUID(),
      })

      expect(result.status).toBe('partial')
      if (result.status !== 'partial') return
      expect(result.applied).toHaveLength(1)
      expect(result.failed).toMatchObject({
        code: 'OPERATION_FAILED',
        index: 1,
        kind: 'copy',
        newPath: 'dst-dir',
        oldPath: 'src-dir',
        path: 'dst-dir',
      })
      expect(result.unattempted).toEqual([])
    } finally {
      await fixture.close()
    }
  })

  it('publishes watch events stamped with writeId and origin for applied changes only', async () => {
    const fixture = await createFixture()
    const abort = new AbortController()
    const events: WatchServerMessage[] = []
    const stream = fixture.service.events([''], abort.signal)[Symbol.asyncIterator]()
    expect((await stream.next()).value).toMatchObject({ type: 'ready' })
    const collect = (async () => {
      for await (const event of { [Symbol.asyncIterator]: () => stream }) {
        events.push(event)
      }
    })()

    try {
      const filePath = path.join(fixture.root, 'watched.txt')
      await writeFile(filePath, 'v1')
      const stat = await lstat(filePath)
      const writeId = randomUUID()

      const result = await fixture.service.batchEdit({
        operations: [writeOp(0, 'watched.txt', 'v1', 'v2', stat.mtimeMs)],
        workspace: '',
        writeId,
      })

      expect(result.status).toBe('applied')
      await expect
        .poll(() =>
          events.some(
            (event) =>
              event.type === 'changed' &&
              event.path === 'watched.txt' &&
              event.writeId === writeId &&
              event.origin === 'workspace-edit',
          ),
        )
        .toBe(true)

      expect(
        events.some(
          (event) =>
            'path' in event && typeof event.path === 'string' && event.path.includes('.tmp'),
        ),
      ).toBe(false)
    } finally {
      abort.abort()
      await collect
      await stream.return?.(undefined)
      await fixture.close()
    }
  })

  it('rejects nonempty directory rename-overwrite upfront and leaves empty destination untouched on EXDEV', async () => {
    const fixture = await createFixture()
    try {
      await mkdir(path.join(fixture.root, 'src-dir'))
      await writeFile(path.join(fixture.root, 'src-dir/file.txt'), 'from-src')
      await mkdir(path.join(fixture.root, 'nonempty-dest'))
      await writeFile(path.join(fixture.root, 'nonempty-dest/keep.txt'), 'keep')

      await expect(
        fixture.service.batchEdit({
          operations: [
            {
              destination: { kind: 'present', type: 'directory' },
              ignoreIfExists: false,
              index: 0,
              kind: 'rename',
              newPath: 'nonempty-dest',
              oldPath: 'src-dir',
              overwrite: true,
              source: { kind: 'present', type: 'directory' },
            },
          ],
          workspace: '',
          writeId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'WORKSPACE_EDIT_STALE', statusCode: 409 })

      expect(await readFile(path.join(fixture.root, 'src-dir/file.txt'), 'utf8')).toBe('from-src')
      expect(await readFile(path.join(fixture.root, 'nonempty-dest/keep.txt'), 'utf8')).toBe('keep')
    } finally {
      await fixture.close()
    }

    const exdevFixture = await createFixture({
      driver: {
        ...defaultBatchEditDriver,
        rename: async () => {
          throw Object.assign(new Error('EXDEV: cross-device link not permitted'), {
            code: 'EXDEV',
          })
        },
      },
    })
    try {
      await mkdir(path.join(exdevFixture.root, 'src-dir'))
      await writeFile(path.join(exdevFixture.root, 'src-dir/file.txt'), 'from-src')
      await mkdir(path.join(exdevFixture.root, 'empty-dest'))

      await expect(
        exdevFixture.service.batchEdit({
          operations: [
            {
              destination: { kind: 'present', type: 'directory' },
              ignoreIfExists: false,
              index: 0,
              kind: 'rename',
              newPath: 'empty-dest',
              oldPath: 'src-dir',
              overwrite: true,
              source: { kind: 'present', type: 'directory' },
            },
          ],
          workspace: '',
          writeId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'WORKSPACE_EDIT_DEVICE_UNSUPPORTED', statusCode: 409 })

      expect((await lstat(path.join(exdevFixture.root, 'empty-dest'))).isDirectory()).toBe(true)
      expect(await readFile(path.join(exdevFixture.root, 'src-dir/file.txt'), 'utf8')).toBe(
        'from-src',
      )
    } finally {
      await exdevFixture.close()
    }
  })

  it('rechecks chained prior write output version at runtime before committing the second write', async () => {
    let stageWrites = 0
    let targetFile = ''
    const fixture = await createFixture({
      driver: {
        ...defaultBatchEditDriver,
        open: async (filePath, flags, mode) => {
          const handle = await defaultBatchEditDriver.open(filePath, flags, mode)
          if (typeof filePath === 'string' && filePath.includes('.tmp')) {
            stageWrites += 1
            if (stageWrites === 2) {
              // External edit lands while op 1 is staging its temp file.
              await writeFile(targetFile, 'external-between-chained-writes')
            }
          }
          return handle
        },
      },
    })
    try {
      targetFile = path.join(fixture.root, 'chained.txt')
      await writeFile(targetFile, 'v0')
      const initialStat = await lstat(targetFile)

      const result = await fixture.service.batchEdit({
        operations: [
          writeOp(0, 'chained.txt', 'v0', 'v1', initialStat.mtimeMs),
          {
            expected: { kind: 'prior', operationIndex: 0 },
            index: 1,
            kind: 'write',
            path: 'chained.txt',
            text: 'v2',
          },
        ],
        workspace: '',
        writeId: randomUUID(),
      })

      expect(result.status).toBe('partial')
      if (result.status !== 'partial') return
      expect(result.applied.map((item) => item.index)).toEqual([0])
      expect(result.failed).toMatchObject({
        code: 'WORKSPACE_EDIT_STALE',
        index: 1,
        path: 'chained.txt',
      })
      expect(await readFile(targetFile, 'utf8')).toBe('external-between-chained-writes')
    } finally {
      await fixture.close()
    }
  })

  it('rejects structurally impossible file-then-child batches upfront with zero writes', async () => {
    const fixture = await createFixture()
    try {
      await expect(
        fixture.service.batchEdit({
          operations: [
            {
              content: 'hello',
              destination: { kind: 'missing' },
              ignoreIfExists: false,
              index: 0,
              kind: 'create',
              overwrite: false,
              path: 'file',
            },
            {
              content: 'child',
              destination: { kind: 'missing' },
              ignoreIfExists: false,
              index: 1,
              kind: 'create',
              overwrite: false,
              path: 'file/child',
            },
          ],
          workspace: '',
          writeId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'NOT_A_DIRECTORY', statusCode: 400 })

      await expect(lstat(path.join(fixture.root, 'file'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
    } finally {
      await fixture.close()
    }
  })

  it('reports and publishes a landed write when post-rename lstat fails', async () => {
    let renamedFirst = false
    let failedPostLstat = false
    let firstFile = ''
    const fixture = await createFixture({
      driver: {
        ...defaultBatchEditDriver,
        lstat: (async (...args: Parameters<typeof lstat>) => {
          const [target] = args
          if (renamedFirst && !failedPostLstat && target === firstFile) {
            failedPostLstat = true
            throw Object.assign(new Error('EIO: post-rename stat failed'), { code: 'EIO' })
          }
          return defaultBatchEditDriver.lstat(...args)
        }) as typeof lstat,
        rename: async (from, to) => {
          await defaultBatchEditDriver.rename(from, to)
          if (to === firstFile) renamedFirst = true
        },
      },
    })
    const events: WatchServerMessage[] = []
    const abort = new AbortController()
    const stream = fixture.service.changes.stream([''], abort.signal)[Symbol.asyncIterator]()
    expect((await stream.next()).value).toMatchObject({ type: 'ready' })
    const collect = (async () => {
      for await (const event of { [Symbol.asyncIterator]: () => stream }) events.push(event)
    })()

    try {
      firstFile = path.join(fixture.root, 'first.txt')
      const secondFile = path.join(fixture.root, 'second.txt')
      await writeFile(firstFile, 'a1')
      await writeFile(secondFile, 'b1')
      const [firstStat, secondStat] = await Promise.all([lstat(firstFile), lstat(secondFile)])
      const writeId = randomUUID()

      const result = await fixture.service.batchEdit({
        operations: [
          writeOp(0, 'first.txt', 'a1', 'a2', firstStat.mtimeMs),
          writeOp(1, 'second.txt', 'b1', 'b2', secondStat.mtimeMs),
        ],
        workspace: '',
        writeId,
      })

      expect(result.status).toBe('partial')
      if (result.status !== 'partial') return
      expect(result.applied.map((item) => item.index)).toEqual([0])
      expect(result.failed).toMatchObject({ index: 0, path: 'first.txt' })
      expect(result.unattempted).toEqual([1])
      expect(await readFile(firstFile, 'utf8')).toBe('a2')
      expect(await readFile(secondFile, 'utf8')).toBe('b1')
      await expect
        .poll(() =>
          events.some(
            (event) =>
              event.type === 'changed' &&
              event.path === 'first.txt' &&
              event.writeId === writeId &&
              event.origin === 'workspace-edit',
          ),
        )
        .toBe(true)
    } finally {
      abort.abort()
      await collect
      await stream.return?.(undefined)
      await fixture.close()
    }
  })

  it('allows deleting a binary file with a sha256 guard and streams single-file copies without readFile', async () => {
    let readFileCalls = 0
    let copyFileCalls = 0
    const fixture = await createFixture({
      driver: {
        ...defaultBatchEditDriver,
        copyFile: async (src, dest, mode) => {
          copyFileCalls += 1
          return defaultBatchEditDriver.copyFile(src, dest, mode)
        },
        readFile: async (filePath) => {
          readFileCalls += 1
          return defaultBatchEditDriver.readFile(filePath)
        },
      },
    })
    try {
      const binBytes = Buffer.from([0x00, 0xff, 0x80, 0xfe, 0x01])
      const srcPath = path.join(fixture.root, 'icon.bin')
      await writeFile(srcPath, binBytes)

      const copied = await fixture.service.batchEdit({
        operations: [
          {
            destination: { kind: 'missing' },
            index: 0,
            kind: 'copy',
            newPath: 'icon-copy.bin',
            oldPath: 'icon.bin',
            source: { kind: 'present', type: 'file' },
          },
        ],
        workspace: '',
        writeId: randomUUID(),
      })

      expect(copied.status).toBe('applied')
      expect(copyFileCalls).toBe(1)
      expect(readFileCalls).toBe(0)
      expect(copied.entries.map((entry) => entry.path).toSorted()).toEqual([
        'icon-copy.bin',
        'icon.bin',
      ])

      const copyStat = await lstat(path.join(fixture.root, 'icon-copy.bin'))
      const deleted = await fixture.service.batchEdit({
        operations: [
          {
            expected: {
              kind: 'snapshot',
              mtimeMs: copyStat.mtimeMs,
              version: textFileVersion(binBytes),
            },
            ignoreIfNotExists: false,
            index: 0,
            kind: 'delete',
            path: 'icon-copy.bin',
            recursive: false,
          },
        ],
        workspace: '',
        writeId: randomUUID(),
      })

      expect(deleted.status).toBe('applied')
      await expect(lstat(path.join(fixture.root, 'icon-copy.bin'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
    } finally {
      await fixture.close()
    }
  })

  it('does not block a write in workspace B behind an in-flight batch edit in workspace A', async () => {
    const releaseBatch = Promise.withResolvers<void>()
    const enteredBatch = Promise.withResolvers<void>()
    const fixture = await createFixture({
      driver: {
        ...defaultBatchEditDriver,
        copyFile: async (src, dest, mode) => {
          enteredBatch.resolve()
          await releaseBatch.promise
          return defaultBatchEditDriver.copyFile(src, dest, mode)
        },
      },
    })
    try {
      await mkdir(path.join(fixture.root, 'ws-a'))
      await mkdir(path.join(fixture.root, 'ws-b'))
      await writeFile(path.join(fixture.root, 'ws-a/src.txt'), 'a')
      await writeFile(path.join(fixture.root, 'ws-b/note.txt'), 'before')

      const slowBatch = fixture.service.batchEdit({
        operations: [
          {
            destination: { kind: 'missing' },
            index: 0,
            kind: 'copy',
            newPath: 'dst.txt',
            oldPath: 'src.txt',
            source: { kind: 'present', type: 'file' },
          },
        ],
        workspace: 'ws-a',
        writeId: randomUUID(),
      })
      await enteredBatch.promise

      // Write in disjoint workspace B completes while workspace A batch is still blocked.
      await fixture.service.write({ path: 'ws-b/note.txt', content: 'after' })
      expect(await readFile(path.join(fixture.root, 'ws-b/note.txt'), 'utf8')).toBe('after')

      releaseBatch.resolve()
      await expect(slowBatch).resolves.toMatchObject({ status: 'applied' })
    } finally {
      releaseBatch.resolve()
      await fixture.close()
    }
  })

  it('does not overwrite a rename destination created during parent setup', async () => {
    let destFile = ''
    let injected = false
    const fixture = await createFixture({
      driver: {
        ...defaultBatchEditDriver,
        mkdir: (async (...args: Parameters<typeof mkdir>) => {
          const result = await defaultBatchEditDriver.mkdir(...args)
          const [target] = args
          if (!injected && destFile && target === path.dirname(destFile)) {
            injected = true
            await writeFile(destFile, 'competing-writer')
          }
          return result
        }) as typeof mkdir,
      },
    })
    try {
      const srcFile = path.join(fixture.root, 'src.txt')
      destFile = path.join(fixture.root, 'nested/dest.txt')
      await writeFile(srcFile, 'source-content')

      await expect(
        fixture.service.batchEdit({
          operations: [
            {
              destination: { kind: 'missing' },
              ignoreIfExists: false,
              index: 0,
              kind: 'rename',
              newPath: 'nested/dest.txt',
              oldPath: 'src.txt',
              overwrite: false,
              source: { kind: 'present', type: 'file' },
            },
          ],
          workspace: '',
          writeId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'WORKSPACE_EDIT_STALE' })

      expect(await readFile(srcFile, 'utf8')).toBe('source-content')
      expect(await readFile(destFile, 'utf8')).toBe('competing-writer')
    } finally {
      await fixture.close()
    }
  })

  it('rejects directory overwrite upfront when an earlier op in the batch populates the destination', async () => {
    const fixture = await createFixture()
    try {
      await mkdir(path.join(fixture.root, 'src'))
      await writeFile(path.join(fixture.root, 'src/item.txt'), 'keep')

      await expect(
        fixture.service.batchEdit({
          operations: [
            {
              destination: { kind: 'missing' },
              folder: true,
              ignoreIfExists: false,
              index: 0,
              kind: 'create',
              overwrite: false,
              path: 'dest',
            },
            {
              content: 'child',
              destination: { kind: 'missing' },
              folder: false,
              ignoreIfExists: false,
              index: 1,
              kind: 'create',
              overwrite: false,
              path: 'dest/child.txt',
            },
            {
              destination: { kind: 'prior', operationIndex: 0 },
              ignoreIfExists: false,
              index: 2,
              kind: 'rename',
              newPath: 'dest',
              oldPath: 'src',
              overwrite: true,
              source: { kind: 'present', type: 'directory' },
            },
          ],
          workspace: '',
          writeId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'WORKSPACE_EDIT_STALE' })

      await expect(lstat(path.join(fixture.root, 'dest'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
      expect(await readFile(path.join(fixture.root, 'src/item.txt'), 'utf8')).toBe('keep')
    } finally {
      await fixture.close()
    }
  })

  it('rejects an external edit before an ignored op instead of adopting it for a chained write', async () => {
    let targetFile = ''
    let injected = false
    const fixture = await createFixture({
      driver: {
        ...defaultBatchEditDriver,
        rename: async (from, to) => {
          await defaultBatchEditDriver.rename(from, to)
          if (!injected && to === targetFile) {
            injected = true
            await writeFile(targetFile, 'external-edit')
          }
        },
      },
    })
    try {
      targetFile = path.join(fixture.root, 'a.txt')
      await writeFile(targetFile, 'v1')
      const initialStat = await lstat(targetFile)

      const result = await fixture.service.batchEdit({
        operations: [
          writeOp(0, 'a.txt', 'v1', 'v2', initialStat.mtimeMs),
          {
            content: 'unused',
            destination: { kind: 'prior', operationIndex: 0 },
            folder: false,
            ignoreIfExists: true,
            index: 1,
            kind: 'create',
            overwrite: false,
            path: 'a.txt',
          },
          {
            expected: { kind: 'prior', operationIndex: 1 },
            index: 2,
            kind: 'write',
            path: 'a.txt',
            text: 'v3',
          },
        ],
        workspace: '',
        writeId: randomUUID(),
      })

      expect(result.status).toBe('partial')
      if (result.status === 'partial') {
        expect(result.applied.map((item) => item.index)).toEqual([0])
        expect(result.failed).toMatchObject({ code: 'WORKSPACE_EDIT_STALE', index: 1 })
        expect(result.unattempted).toEqual([2])
      }
      expect(await readFile(targetFile, 'utf8')).toBe('external-edit')
    } finally {
      await fixture.close()
    }
  })

  it('returns a typed partial result when an ignored op hits lstat EIO after earlier writes landed', async () => {
    let targetFile = ''
    let firstWriteLanded = false
    let postWriteStatsSeen = 0
    const fixture = await createFixture({
      driver: {
        ...defaultBatchEditDriver,
        lstat: (async (...args: Parameters<typeof lstat>) => {
          const [target] = args
          if (firstWriteLanded && target === targetFile) {
            postWriteStatsSeen += 1
            // First post-rename lstat belongs to op 0 finalization; second belongs to op 1 (ignored).
            if (postWriteStatsSeen === 2) {
              throw Object.assign(new Error('EIO: ignored op stat failed'), { code: 'EIO' })
            }
          }
          return defaultBatchEditDriver.lstat(...args)
        }) as typeof lstat,
        rename: async (from, to) => {
          await defaultBatchEditDriver.rename(from, to)
          if (to === targetFile) firstWriteLanded = true
        },
      },
    })
    try {
      targetFile = path.join(fixture.root, 'a.txt')
      const secondFile = path.join(fixture.root, 'b.txt')
      await writeFile(targetFile, 'v1')
      await writeFile(secondFile, 'b1')
      const [aStat, bStat] = await Promise.all([lstat(targetFile), lstat(secondFile)])

      const result = await fixture.service.batchEdit({
        operations: [
          writeOp(0, 'a.txt', 'v1', 'v2', aStat.mtimeMs),
          {
            content: 'unused',
            destination: { kind: 'prior', operationIndex: 0 },
            folder: false,
            ignoreIfExists: true,
            index: 1,
            kind: 'create',
            overwrite: false,
            path: 'a.txt',
          },
          writeOp(2, 'b.txt', 'b1', 'b2', bStat.mtimeMs),
        ],
        workspace: '',
        writeId: randomUUID(),
      })

      expect(result.status).toBe('partial')
      if (result.status === 'partial') {
        expect(result.applied.map((item) => item.index)).toEqual([0])
        expect(result.failed.index).toBe(1)
        expect(result.unattempted).toEqual([2])
      }
      expect(await readFile(targetFile, 'utf8')).toBe('v2')
      expect(await readFile(secondFile, 'utf8')).toBe('b1')
    } finally {
      await fixture.close()
    }
  })

  it('copies a readable 0444 file via streamed copy and preserves its read-only mode', async () => {
    const fixture = await createFixture()
    const sourcePath = path.join(fixture.root, 'readonly.bin')
    const copyPath = path.join(fixture.root, 'readonly-copy.bin')
    try {
      const bytes = Buffer.from([0x00, 0x01, 0x02, 0xff])
      await writeFile(sourcePath, bytes)
      await chmod(sourcePath, 0o444)

      const result = await fixture.service.batchEdit({
        operations: [
          {
            destination: { kind: 'missing' },
            index: 0,
            kind: 'copy',
            newPath: 'readonly-copy.bin',
            oldPath: 'readonly.bin',
            source: { kind: 'present', type: 'file' },
          },
        ],
        workspace: '',
        writeId: randomUUID(),
      })

      expect(result.status).toBe('applied')
      expect(Buffer.from(await readFile(copyPath))).toEqual(bytes)
      expect((await lstat(copyPath)).mode & 0o777).toBe(0o444)
    } finally {
      await chmod(sourcePath, 0o644).catch(() => undefined)
      await chmod(copyPath, 0o644).catch(() => undefined)
      await fixture.close()
    }
  })

  it('rejects copy when source changes during staging and stamps pre-stage source bytes across post-commit drift', async () => {
    // Part A: source changes right after copyFile (before commit).
    let srcA = ''
    let mutatedDuringStage = false
    const fixtureA = await createFixture({
      driver: {
        ...defaultBatchEditDriver,
        copyFile: async (src, dest, mode) => {
          await defaultBatchEditDriver.copyFile(src, dest, mode)
          if (!mutatedDuringStage && src === srcA) {
            mutatedDuringStage = true
            await writeFile(srcA, 'v2-during-stage')
          }
        },
      },
    })
    try {
      srcA = path.join(fixtureA.root, 'source.txt')
      await writeFile(srcA, 'v1')

      await expect(
        fixtureA.service.batchEdit({
          operations: [
            {
              destination: { kind: 'missing' },
              index: 0,
              kind: 'copy',
              newPath: 'copy.txt',
              oldPath: 'source.txt',
              source: { kind: 'present', type: 'file' },
            },
          ],
          workspace: '',
          writeId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'WORKSPACE_EDIT_STALE' })

      await expect(lstat(path.join(fixtureA.root, 'copy.txt'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
    } finally {
      await fixtureA.close()
    }

    // Part B: source changes immediately after commitAtomicWrite; returned source entry keeps v1 stamp.
    let srcB = ''
    let dstB = ''
    let mutatedPostCommit = false
    const fixtureB = await createFixture({
      driver: {
        ...defaultBatchEditDriver,
        rename: async (from, to) => {
          await defaultBatchEditDriver.rename(from, to)
          if (!mutatedPostCommit && to === dstB) {
            mutatedPostCommit = true
            await writeFile(srcB, 'v2-post-commit')
          }
        },
      },
    })
    try {
      srcB = path.join(fixtureB.root, 'source.txt')
      dstB = path.join(fixtureB.root, 'copy.txt')
      await writeFile(srcB, 'v1')

      const copied = await fixtureB.service.batchEdit({
        operations: [
          {
            destination: { kind: 'missing' },
            index: 0,
            kind: 'copy',
            newPath: 'copy.txt',
            oldPath: 'source.txt',
            source: { kind: 'present', type: 'file' },
          },
        ],
        workspace: '',
        writeId: randomUUID(),
      })

      expect(copied.status).toBe('applied')
      expect(await readFile(dstB, 'utf8')).toBe('v1')
      const sourceEntry = copied.entries.find((entry) => entry.path === 'source.txt')
      expect(sourceEntry).toMatchObject({ exists: true, size: 2, type: 'file' })

      // A redo copy guarded by the returned source stamp must fail instead of copying v2-post-commit.
      if (sourceEntry?.exists && sourceEntry.type === 'file') {
        await expect(
          fixtureB.service.batchEdit({
            operations: [
              {
                destination: { kind: 'missing' },
                index: 0,
                kind: 'copy',
                newPath: 'copy2.txt',
                oldPath: 'source.txt',
                source: {
                  kind: 'snapshot',
                  mtimeMs: sourceEntry.mtimeMs,
                  version: sourceEntry.version,
                },
              },
            ],
            workspace: '',
            writeId: randomUUID(),
          }),
        ).rejects.toMatchObject({ code: 'WORKSPACE_EDIT_STALE' })
      }
    } finally {
      await fixtureB.close()
    }
  })

  it('serializes a direct write through a symlink alias behind an in-flight batch in the real directory', async () => {
    const releaseBatch = Promise.withResolvers<void>()
    const enteredBatch = Promise.withResolvers<void>()
    const fixture = await createFixture({
      driver: {
        ...defaultBatchEditDriver,
        copyFile: async (src, dest, mode) => {
          enteredBatch.resolve()
          await releaseBatch.promise
          return defaultBatchEditDriver.copyFile(src, dest, mode)
        },
      },
    })
    try {
      await mkdir(path.join(fixture.root, 'real'))
      await writeFile(path.join(fixture.root, 'real/src.txt'), 'before')
      await symlink(path.join(fixture.root, 'real'), path.join(fixture.root, 'alias'))

      const slowBatch = fixture.service.batchEdit({
        operations: [
          {
            destination: { kind: 'missing' },
            index: 0,
            kind: 'copy',
            newPath: 'dst.txt',
            oldPath: 'src.txt',
            source: { kind: 'present', type: 'file' },
          },
        ],
        workspace: 'real',
        writeId: randomUUID(),
      })
      await enteredBatch.promise

      let aliasWriteDone = false
      const aliasWrite = fixture.service
        .write({ content: 'via-alias', path: 'alias/src.txt' })
        .then(() => {
          aliasWriteDone = true
        })

      // Give the alias write a chance to run if exclusion failed.
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(aliasWriteDone).toBe(false)

      releaseBatch.resolve()
      await expect(slowBatch).resolves.toMatchObject({ status: 'applied' })
      await aliasWrite
      expect(aliasWriteDone).toBe(true)
      expect(await readFile(path.join(fixture.root, 'real/dst.txt'), 'utf8')).toBe('before')
      expect(await readFile(path.join(fixture.root, 'real/src.txt'), 'utf8')).toBe('via-alias')
    } finally {
      releaseBatch.resolve()
      await fixture.close()
    }
  })

  it('rejects creating an implicitly created parent directory with a missing guard upfront', async () => {
    const fixture = await createFixture()
    try {
      await expect(
        fixture.service.batchEdit({
          operations: [
            {
              content: 'child',
              destination: { kind: 'missing' },
              folder: false,
              ignoreIfExists: false,
              index: 0,
              kind: 'create',
              overwrite: false,
              path: 'dest/child.txt',
            },
            {
              destination: { kind: 'missing' },
              folder: true,
              ignoreIfExists: false,
              index: 1,
              kind: 'create',
              overwrite: false,
              path: 'dest',
            },
          ],
          workspace: '',
          writeId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'WORKSPACE_EDIT_STALE' })

      await expect(lstat(path.join(fixture.root, 'dest'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
    } finally {
      await fixture.close()
    }
  })

  it('validates the destination guard on an ignored self-rename in preflight and at runtime', async () => {
    const fixture = await createFixture()
    try {
      const samePath = path.join(fixture.root, 'same.txt')
      await writeFile(samePath, 'v1')
      const sameStat = await lstat(samePath)

      await expect(
        fixture.service.batchEdit({
          operations: [
            {
              destination: {
                kind: 'snapshot',
                mtimeMs: sameStat.mtimeMs,
                version: textFileVersion('stale'),
              },
              ignoreIfExists: false,
              index: 0,
              kind: 'rename',
              newPath: 'same.txt',
              oldPath: 'same.txt',
              overwrite: false,
              source: { kind: 'present', type: 'file' },
            },
          ],
          workspace: '',
          writeId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'WORKSPACE_EDIT_STALE' })
    } finally {
      await fixture.close()
    }

    // Runtime check: destination drifts after an earlier op lands, before the self-rename executes.
    let sameFile = ''
    let otherFile = ''
    let injected = false
    const runtimeFixture = await createFixture({
      driver: {
        ...defaultBatchEditDriver,
        rename: async (from, to) => {
          await defaultBatchEditDriver.rename(from, to)
          if (!injected && to === otherFile) {
            injected = true
            await writeFile(sameFile, 'v2-external')
          }
        },
      },
    })
    try {
      sameFile = path.join(runtimeFixture.root, 'same.txt')
      otherFile = path.join(runtimeFixture.root, 'other.txt')
      await writeFile(sameFile, 'v1')
      await writeFile(otherFile, 'o1')
      const [sameStat, otherStat] = await Promise.all([lstat(sameFile), lstat(otherFile)])

      const result = await runtimeFixture.service.batchEdit({
        operations: [
          writeOp(0, 'other.txt', 'o1', 'o2', otherStat.mtimeMs),
          {
            destination: {
              kind: 'snapshot',
              mtimeMs: sameStat.mtimeMs,
              version: textFileVersion('v1'),
            },
            ignoreIfExists: false,
            index: 1,
            kind: 'rename',
            newPath: 'same.txt',
            oldPath: 'same.txt',
            overwrite: false,
            source: { kind: 'present', type: 'file' },
          },
        ],
        workspace: '',
        writeId: randomUUID(),
      })

      expect(result.status).toBe('partial')
      if (result.status === 'partial') {
        expect(result.applied.map((item) => item.index)).toEqual([0])
        expect(result.failed).toMatchObject({ code: 'WORKSPACE_EDIT_STALE', index: 1 })
      }
    } finally {
      await runtimeFixture.close()
    }
  })

  it('leaves no partial destination or empty parent dirs when missing-file create fails mid-write', async () => {
    let failFirstWrite = true
    const fixture = await createFixture({
      driver: {
        ...defaultBatchEditDriver,
        open: async (filePath, flags, mode) => {
          const handle = await defaultBatchEditDriver.open(filePath, flags, mode)
          if (failFirstWrite && flags === 'wx') {
            failFirstWrite = false
            return failingWriteHandle(handle, 'partial', 'ENOSPC')
          }
          return handle
        },
      },
    })
    try {
      const request = {
        operations: [
          {
            content: 'complete-payload',
            destination: { kind: 'missing' as const },
            ignoreIfExists: false,
            index: 0,
            kind: 'create' as const,
            overwrite: false,
            path: 'nested/dir/new.txt',
          },
        ],
        workspace: '',
        writeId: randomUUID(),
      }

      await expect(fixture.service.batchEdit(request)).rejects.toMatchObject({
        code: 'OPERATION_FAILED',
      })

      await expect(lstat(path.join(fixture.root, 'nested/dir/new.txt'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
      await expect(lstat(path.join(fixture.root, 'nested'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
      expect(await tempFileNames(fixture.root)).toEqual([])

      const retried = await fixture.service.batchEdit({ ...request, writeId: randomUUID() })
      expect(retried.status).toBe('applied')
      expect(await readFile(path.join(fixture.root, 'nested/dir/new.txt'), 'utf8')).toBe(
        'complete-payload',
      )
      expect(await tempFileNames(path.join(fixture.root, 'nested/dir'))).toEqual([])
    } finally {
      await fixture.close()
    }
  })

  it('refuses to clobber a file created concurrently before exclusive create or during failed-write cleanup', async () => {
    let targetFile = ''
    let injected = false
    const raceFixture = await createFixture({
      driver: {
        ...defaultBatchEditDriver,
        open: async (filePath, flags, mode) => {
          if (!injected && flags === 'wx' && filePath === targetFile) {
            injected = true
            await writeFile(targetFile, 'racing-writer')
          }
          return defaultBatchEditDriver.open(filePath, flags, mode)
        },
      },
    })
    try {
      targetFile = path.join(raceFixture.root, 'raced.txt')
      await expect(
        raceFixture.service.batchEdit({
          operations: [
            {
              content: 'our-content',
              destination: { kind: 'missing' },
              ignoreIfExists: false,
              index: 0,
              kind: 'create',
              overwrite: false,
              path: 'raced.txt',
            },
          ],
          workspace: '',
          writeId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'ALREADY_EXISTS', statusCode: 409 })

      expect(await readFile(targetFile, 'utf8')).toBe('racing-writer')
    } finally {
      await raceFixture.close()
    }

    let replacedTarget = ''
    const replaceFixture = await createFixture({
      driver: {
        ...defaultBatchEditDriver,
        open: async (filePath, flags, mode) => {
          const handle = await defaultBatchEditDriver.open(filePath, flags, mode)
          if (flags === 'wx' && filePath === replacedTarget) {
            return {
              chmod: (nextMode) => handle.chmod(nextMode),
              close: () => handle.close(),
              stat: () => handle.stat(),
              sync: () => handle.sync(),
              writeFile: async () => {
                await handle.writeFile('partial')
                await rm(replacedTarget)
                await writeFile(replacedTarget, 'independent-replacement')
                throw Object.assign(new Error('ENOSPC: no space left on device'), {
                  code: 'ENOSPC',
                })
              },
            }
          }
          return handle
        },
      },
    })
    try {
      replacedTarget = path.join(replaceFixture.root, 'swapped.txt')
      await expect(
        replaceFixture.service.batchEdit({
          operations: [
            {
              content: 'our-content',
              destination: { kind: 'missing' },
              ignoreIfExists: false,
              index: 0,
              kind: 'create',
              overwrite: false,
              path: 'swapped.txt',
            },
          ],
          workspace: '',
          writeId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'OPERATION_FAILED' })

      expect(await readFile(replacedTarget, 'utf8')).toBe('independent-replacement')
    } finally {
      await replaceFixture.close()
    }
  })

  it('preserves an independently created empty parent directory on create rollback', async () => {
    let externalParent = ''
    let childParent = ''
    let injectedExternal = false
    const fixture = await createFixture({
      driver: {
        ...defaultBatchEditDriver,
        mkdir: (async (...args: Parameters<typeof mkdir>) => {
          const [target] = args
          if (!injectedExternal && target === externalParent) {
            injectedExternal = true
            await mkdir(externalParent)
          }
          return defaultBatchEditDriver.mkdir(...args)
        }) as typeof mkdir,
        open: async (filePath, flags, mode) => {
          const handle = await defaultBatchEditDriver.open(filePath, flags, mode)
          if (flags === 'wx') {
            return failingWriteHandle(handle, 'partial', 'ENOSPC')
          }
          return handle
        },
      },
    })
    try {
      externalParent = path.join(fixture.root, 'nested')
      childParent = path.join(fixture.root, 'nested/dir')

      await expect(
        fixture.service.batchEdit({
          operations: [
            {
              content: 'payload',
              destination: { kind: 'missing' },
              ignoreIfExists: false,
              index: 0,
              kind: 'create',
              overwrite: false,
              path: 'nested/dir/new.txt',
            },
          ],
          workspace: '',
          writeId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'OPERATION_FAILED' })

      expect((await lstat(externalParent)).isDirectory()).toBe(true)
      await expect(lstat(childParent)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(lstat(path.join(childParent, 'new.txt'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
    } finally {
      await fixture.close()
    }
  })

  it('reports partial status with only surviving created parent dirs when rollback rmdir fails', async () => {
    let externalParent = ''
    let injectedExternal = false
    const fixture = await createFixture({
      driver: {
        ...defaultBatchEditDriver,
        mkdir: (async (...args: Parameters<typeof mkdir>) => {
          const [target] = args
          if (!injectedExternal && target === externalParent) {
            injectedExternal = true
            await mkdir(externalParent)
          }
          return defaultBatchEditDriver.mkdir(...args)
        }) as typeof mkdir,
        open: async (filePath, flags, mode) => {
          const handle = await defaultBatchEditDriver.open(filePath, flags, mode)
          if (flags === 'wx') {
            return failingWriteHandle(handle, 'partial', 'ENOSPC')
          }
          return handle
        },
        rmdir: async (dirPath) => {
          if (String(dirPath).endsWith(path.join('nested', 'dir'))) {
            throw Object.assign(new Error('EIO: rmdir failed'), { code: 'EIO' })
          }
          return defaultBatchEditDriver.rmdir(dirPath)
        },
      },
    })
    try {
      externalParent = path.join(fixture.root, 'nested')
      const result = await fixture.service.batchEdit({
        operations: [
          {
            content: 'payload',
            destination: { kind: 'missing' },
            ignoreIfExists: false,
            index: 0,
            kind: 'create',
            overwrite: false,
            path: 'nested/dir/new.txt',
          },
        ],
        workspace: '',
        writeId: randomUUID(),
      })

      expect(result.status).toBe('partial')
      if (result.status !== 'partial') return
      expect(result.applied).toEqual([])
      expect(result.failed).toMatchObject({
        code: 'OPERATION_FAILED',
        index: 0,
        kind: 'create',
        path: 'nested/dir/new.txt',
      })
      expect(result.entries).toEqual([
        expect.objectContaining({ exists: true, path: 'nested/dir', type: 'directory' }),
      ])
      await expect(lstat(path.join(fixture.root, 'nested/dir/new.txt'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
      expect(await tempFileNames(path.join(fixture.root, 'nested/dir'))).toEqual([])
    } finally {
      await fixture.close()
    }
  })

  it.skipIf(process.platform === 'win32')(
    'preserves 0600, 0755, and write-only 0200 modes across batch create overwrite and chained writes',
    async () => {
      const fixture = await createFixture()
      const writeOnlyPath = path.join(fixture.root, 'write-only.txt')
      try {
        const secretPath = path.join(fixture.root, 'secret.txt')
        const secretChainedPath = path.join(fixture.root, 'secret-chained.txt')
        const scriptPath = path.join(fixture.root, 'run.sh')
        const scriptChainedPath = path.join(fixture.root, 'run-chained.sh')
        await Promise.all([
          writeFile(secretPath, 'old-secret'),
          writeFile(secretChainedPath, 'old-secret-chained'),
          writeFile(scriptPath, '#!/bin/sh\necho old\n'),
          writeFile(scriptChainedPath, '#!/bin/sh\necho old-chained\n'),
          writeFile(writeOnlyPath, 'old-write-only'),
        ])
        await Promise.all([
          chmod(secretPath, 0o600),
          chmod(secretChainedPath, 0o600),
          chmod(scriptPath, 0o755),
          chmod(scriptChainedPath, 0o755),
          chmod(writeOnlyPath, 0o200),
        ])

        const result = await fixture.service.batchEdit({
          operations: [
            {
              content: 'new-secret',
              destination: { kind: 'present', type: 'file' },
              ignoreIfExists: false,
              index: 0,
              kind: 'create',
              overwrite: true,
              path: 'secret.txt',
            },
            {
              content: 'step1-secret',
              destination: { kind: 'present', type: 'file' },
              ignoreIfExists: false,
              index: 1,
              kind: 'create',
              overwrite: true,
              path: 'secret-chained.txt',
            },
            {
              expected: { kind: 'prior', operationIndex: 1 },
              index: 2,
              kind: 'write',
              path: 'secret-chained.txt',
              text: 'step2-secret',
            },
            {
              content: '#!/bin/sh\necho new\n',
              destination: { kind: 'present', type: 'file' },
              ignoreIfExists: false,
              index: 3,
              kind: 'create',
              overwrite: true,
              path: 'run.sh',
            },
            {
              content: '#!/bin/sh\necho step1\n',
              destination: { kind: 'present', type: 'file' },
              ignoreIfExists: false,
              index: 4,
              kind: 'create',
              overwrite: true,
              path: 'run-chained.sh',
            },
            {
              expected: { kind: 'prior', operationIndex: 4 },
              index: 5,
              kind: 'write',
              path: 'run-chained.sh',
              text: '#!/bin/sh\necho step2\n',
            },
            {
              content: 'new-write-only',
              destination: { kind: 'present', type: 'file' },
              ignoreIfExists: false,
              index: 6,
              kind: 'create',
              overwrite: true,
              path: 'write-only.txt',
            },
          ],
          workspace: '',
          writeId: randomUUID(),
        })

        expect(result.status).toBe('applied')
        expect((await lstat(secretPath)).mode & 0o777).toBe(0o600)
        expect((await lstat(secretChainedPath)).mode & 0o777).toBe(0o600)
        expect((await lstat(scriptPath)).mode & 0o777).toBe(0o755)
        expect((await lstat(scriptChainedPath)).mode & 0o777).toBe(0o755)
        expect((await lstat(writeOnlyPath)).mode & 0o777).toBe(0o200)
        expect(await readFile(secretChainedPath, 'utf8')).toBe('step2-secret')
        expect(await readFile(scriptChainedPath, 'utf8')).toBe('#!/bin/sh\necho step2\n')
        await chmod(writeOnlyPath, 0o600)
        expect(await readFile(writeOnlyPath, 'utf8')).toBe('new-write-only')
      } finally {
        await chmod(writeOnlyPath, 0o600).catch(() => undefined)
        await fixture.close()
      }
    },
  )

  it.skipIf(process.platform === 'win32')(
    'rejects overwrite and chained write when target permissions tighten during staging',
    async () => {
      let overwriteTarget = ''
      let tightenedOverwrite = false
      const overwriteFixture = await createFixture({
        driver: {
          ...defaultBatchEditDriver,
          open: async (filePath, flags, mode) => {
            const handle = await defaultBatchEditDriver.open(filePath, flags, mode)
            if (!tightenedOverwrite && String(filePath).includes('.tmp')) {
              tightenedOverwrite = true
              await chmod(overwriteTarget, 0o600)
            }
            return handle
          },
        },
      })
      try {
        overwriteTarget = path.join(overwriteFixture.root, 'tightened.txt')
        await writeFile(overwriteTarget, 'before')
        await chmod(overwriteTarget, 0o644)

        await expect(
          overwriteFixture.service.batchEdit({
            operations: [
              {
                content: 'after',
                destination: { kind: 'present', type: 'file' },
                ignoreIfExists: false,
                index: 0,
                kind: 'create',
                overwrite: true,
                path: 'tightened.txt',
              },
            ],
            workspace: '',
            writeId: randomUUID(),
          }),
        ).rejects.toMatchObject({ code: 'WORKSPACE_EDIT_STALE', statusCode: 409 })

        expect((await lstat(overwriteTarget)).mode & 0o777).toBe(0o600)
        expect(await readFile(overwriteTarget, 'utf8')).toBe('before')
        expect(await tempFileNames(overwriteFixture.root)).toEqual([])
      } finally {
        await overwriteFixture.close()
      }

      let chainedTarget = ''
      let stagedOpens = 0
      const chainedFixture = await createFixture({
        driver: {
          ...defaultBatchEditDriver,
          open: async (filePath, flags, mode) => {
            const handle = await defaultBatchEditDriver.open(filePath, flags, mode)
            if (String(filePath).includes('.tmp')) {
              stagedOpens += 1
              if (stagedOpens === 2) {
                await chmod(chainedTarget, 0o600)
              }
            }
            return handle
          },
        },
      })
      try {
        chainedTarget = path.join(chainedFixture.root, 'chained-tightened.txt')
        await writeFile(chainedTarget, 'v0')
        await chmod(chainedTarget, 0o644)

        const result = await chainedFixture.service.batchEdit({
          operations: [
            {
              content: 'v1',
              destination: { kind: 'present', type: 'file' },
              ignoreIfExists: false,
              index: 0,
              kind: 'create',
              overwrite: true,
              path: 'chained-tightened.txt',
            },
            {
              expected: { kind: 'prior', operationIndex: 0 },
              index: 1,
              kind: 'write',
              path: 'chained-tightened.txt',
              text: 'v2',
            },
          ],
          workspace: '',
          writeId: randomUUID(),
        })

        expect(result.status).toBe('partial')
        if (result.status === 'partial') {
          expect(result.applied.map((item) => item.index)).toEqual([0])
          expect(result.failed).toMatchObject({ code: 'WORKSPACE_EDIT_STALE', index: 1 })
        }
        expect((await lstat(chainedTarget)).mode & 0o777).toBe(0o600)
        expect(await readFile(chainedTarget, 'utf8')).toBe('v1')
        expect(await tempFileNames(chainedFixture.root)).toEqual([])
      } finally {
        await chainedFixture.close()
      }
    },
  )

  it('removes or reports the destination when exclusive create descriptor stat or rollback unlink fails', async () => {
    const statCleanFixture = await createFixture({
      driver: {
        ...defaultBatchEditDriver,
        open: async (filePath, flags, mode) => {
          const handle = await defaultBatchEditDriver.open(filePath, flags, mode)
          if (flags !== 'wx') return handle
          return {
            chmod: (nextMode) => handle.chmod(nextMode),
            close: () => handle.close(),
            stat: async () => {
              throw Object.assign(new Error('EIO: fstat failed'), { code: 'EIO' })
            },
            sync: () => handle.sync(),
            writeFile: (data) => handle.writeFile(data),
          }
        },
      },
    })
    try {
      await expect(
        statCleanFixture.service.batchEdit({
          operations: [
            {
              content: 'payload',
              destination: { kind: 'missing' },
              ignoreIfExists: false,
              index: 0,
              kind: 'create',
              overwrite: false,
              path: 'fstat-cleaned.txt',
            },
          ],
          workspace: '',
          writeId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'OPERATION_FAILED' })

      await expect(
        lstat(path.join(statCleanFixture.root, 'fstat-cleaned.txt')),
      ).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await statCleanFixture.close()
    }

    let unstattedFile = ''
    const statSurviveFixture = await createFixture({
      driver: {
        ...defaultBatchEditDriver,
        open: async (filePath, flags, mode) => {
          const handle = await defaultBatchEditDriver.open(filePath, flags, mode)
          if (flags !== 'wx') return handle
          return {
            chmod: (nextMode) => handle.chmod(nextMode),
            close: () => handle.close(),
            stat: async () => {
              throw Object.assign(new Error('EIO: fstat failed'), { code: 'EIO' })
            },
            sync: () => handle.sync(),
            writeFile: (data) => handle.writeFile(data),
          }
        },
        rm: async (target, options) => {
          if (target === unstattedFile) {
            throw Object.assign(new Error('EIO: unlink failed'), { code: 'EIO' })
          }
          return defaultBatchEditDriver.rm(target, options)
        },
      },
    })
    try {
      unstattedFile = path.join(statSurviveFixture.root, 'fstat-survived.txt')
      const result = await statSurviveFixture.service.batchEdit({
        operations: [
          {
            content: 'payload',
            destination: { kind: 'missing' },
            ignoreIfExists: false,
            index: 0,
            kind: 'create',
            overwrite: false,
            path: 'fstat-survived.txt',
          },
        ],
        workspace: '',
        writeId: randomUUID(),
      })

      expect(result.status).toBe('partial')
      if (result.status !== 'partial') return
      expect(result.applied).toEqual([])
      expect(result.entries).toEqual([
        expect.objectContaining({
          exists: true,
          path: 'fstat-survived.txt',
          size: 0,
          type: 'file',
        }),
      ])
    } finally {
      await statSurviveFixture.close()
    }

    let partialFile = ''
    const unlinkFailFixture = await createFixture({
      driver: {
        ...defaultBatchEditDriver,
        open: async (filePath, flags, mode) => {
          const handle = await defaultBatchEditDriver.open(filePath, flags, mode)
          if (flags === 'wx') return failingWriteHandle(handle, 'partial', 'ENOSPC')
          return handle
        },
        rm: async (target, options) => {
          if (target === partialFile) {
            throw Object.assign(new Error('EIO: unlink failed'), { code: 'EIO' })
          }
          return defaultBatchEditDriver.rm(target, options)
        },
      },
    })
    try {
      partialFile = path.join(unlinkFailFixture.root, 'partial-survived.txt')
      const result = await unlinkFailFixture.service.batchEdit({
        operations: [
          {
            content: 'complete-payload',
            destination: { kind: 'missing' },
            ignoreIfExists: false,
            index: 0,
            kind: 'create',
            overwrite: false,
            path: 'partial-survived.txt',
          },
        ],
        workspace: '',
        writeId: randomUUID(),
      })

      expect(result.status).toBe('partial')
      if (result.status !== 'partial') return
      expect(result.applied).toEqual([])
      expect(result.entries).toEqual([
        expect.objectContaining({
          exists: true,
          path: 'partial-survived.txt',
          size: 7,
          type: 'file',
        }),
      ])
    } finally {
      await unlinkFailFixture.close()
    }
  })

  it.skipIf(process.platform === 'win32')(
    'rejects a write when permissions tighten inside the final content read and skips redundant pre-stage reads',
    async () => {
      let targetFile = ''
      let readCount = 0
      const fixture = await createFixture({
        driver: {
          ...defaultBatchEditDriver,
          readFile: async (filePath) => {
            const bytes = await defaultBatchEditDriver.readFile(filePath)
            if (filePath === targetFile) {
              readCount += 1
              // Read 1 is preflight; read 2 is the final beforeCommit content check.
              if (readCount === 2) {
                await chmod(targetFile, 0o600)
              }
            }
            return bytes
          },
        },
      })
      try {
        targetFile = path.join(fixture.root, 'tightened-in-read.txt')
        await writeFile(targetFile, 'before')
        await chmod(targetFile, 0o644)
        const initialStat = await lstat(targetFile)

        await expect(
          fixture.service.batchEdit({
            operations: [
              writeOp(0, 'tightened-in-read.txt', 'before', 'after', initialStat.mtimeMs),
            ],
            workspace: '',
            writeId: randomUUID(),
          }),
        ).rejects.toMatchObject({ code: 'WORKSPACE_EDIT_STALE', statusCode: 409 })

        expect(readCount).toBe(2)
        expect((await lstat(targetFile)).mode & 0o777).toBe(0o600)
        expect(await readFile(targetFile, 'utf8')).toBe('before')
        expect(await tempFileNames(fixture.root)).toEqual([])
      } finally {
        await fixture.close()
      }
    },
  )
})

function failingWriteHandle(
  handle: Awaited<ReturnType<BatchEditDriver['open']>>,
  partial: string,
  code: string,
): Awaited<ReturnType<BatchEditDriver['open']>> {
  return {
    chmod: (mode) => handle.chmod(mode),
    close: () => handle.close(),
    stat: () => handle.stat(),
    sync: () => handle.sync(),
    writeFile: async () => {
      await handle.writeFile(partial)
      throw Object.assign(new Error(`${code}: simulated write failure`), { code })
    },
  }
}

async function createFixture(options: { driver?: BatchEditDriver } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-batch-edit-'))
  roots.push(root)
  const service = new FileSystemService({
    batchEditDriver: options.driver,
    metadataDatabasePath: ':memory:',
    watch: false,
    workspaceRoot: root,
  })
  return {
    root,
    service,
    close: () => service.close(),
  }
}

function writeOp(
  index: number,
  filePath: string,
  before: string,
  after: string,
  mtimeMs: number,
): BatchEditOperation {
  return {
    expected: { kind: 'snapshot', mtimeMs, version: textFileVersion(before) },
    index,
    kind: 'write',
    path: filePath,
    text: after,
  }
}

async function tempFileNames(dir: string) {
  const entries = await readdir(dir)
  return entries.filter((name) => name.includes('.fregat-') || name.includes('.tmp'))
}
