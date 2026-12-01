import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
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
      async open(filePath, flags) {
        const handle = await defaultBatchEditDriver.open(filePath, flags)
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
})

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
