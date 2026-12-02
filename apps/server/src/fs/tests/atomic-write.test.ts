import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  atomicTemporaryPath,
  commitAtomicWrite,
  stageAtomicWrite,
  writeFileAtomic,
  writeFileAtomicSync,
  type AtomicWriteDriver,
  type AtomicWriteDurability,
} from '../io/atomic-write'

const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })))
})

describe('atomic write', () => {
  it.each([
    ['rename', []],
    ['fsync-file', ['temporary']],
    ['fsync-all', ['temporary', 'directory']],
  ] as const)('%s flushes %j', async (durability, flushed) => {
    const target = path.join(await temporaryDirectory(), 'file.json')
    const { driver, synced } = recordingDriver(target)

    await writeFileAtomic(target, 'next', { driver, durability })

    expect(synced).toEqual(flushed)
    expect(await readFile(target, 'utf8')).toBe('next')
    expect(await readdir(path.dirname(target))).toEqual(['file.json'])
  })

  it.each(['rename', 'fsync-file', 'fsync-all'] as const)(
    'writes synchronously at %s',
    async (durability: AtomicWriteDurability) => {
      const target = path.join(await temporaryDirectory(), 'file.json')
      await writeFile(target, 'previous')

      writeFileAtomicSync(target, 'next', { durability })

      expect(await readFile(target, 'utf8')).toBe('next')
      expect(await readdir(path.dirname(target))).toEqual(['file.json'])
    },
  )

  it('checks a synchronous precondition after staging and before replacing the target', async () => {
    const directory = await temporaryDirectory()
    const target = path.join(directory, 'file.json')
    await writeFile(target, 'previous')
    let checked = false
    writeFileAtomicSync(target, 'next', {
      durability: 'fsync-all',
      beforeCommit: () => {
        const staged = readdirSync(directory).find((entry) => entry !== 'file.json')
        expect(staged).toBeDefined()
        expect(readFileSync(path.join(directory, staged!), 'utf8')).toBe('next')
        expect(readFileSync(target, 'utf8')).toBe('previous')
        checked = true
      },
    })
    expect(checked).toBe(true)
    expect(await readFile(target, 'utf8')).toBe('next')
  })

  it('discards synchronous staged bytes when a precondition rejects an external change', async () => {
    const directory = await temporaryDirectory()
    const target = path.join(directory, 'file.json')
    await writeFile(target, 'previous')
    const failure = { code: 'TEST_PRECONDITION' }
    let caught: unknown
    try {
      writeFileAtomicSync(target, 'next', {
        durability: 'fsync-all',
        beforeCommit: () => {
          writeFileSync(target, 'external')
          throw failure
        },
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(failure)
    expect(await readFile(target, 'utf8')).toBe('external')
    expect(await readdir(directory)).toEqual(['file.json'])
  })

  // A umask of 022 or 002 would drop write bits from 0o666 without the chmod.
  it('applies the requested mode exactly', async () => {
    const directory = await temporaryDirectory()
    const asyncTarget = path.join(directory, 'async')
    const syncTarget = path.join(directory, 'sync')

    await writeFileAtomic(asyncTarget, 'x', { durability: 'rename', mode: 0o666 })
    writeFileAtomicSync(syncTarget, 'x', { durability: 'rename', mode: 0o666 })

    expect((await stat(asyncTarget)).mode & 0o777).toBe(0o666)
    expect((await stat(syncTarget)).mode & 0o777).toBe(0o666)
  })

  it.skipIf(process.platform === 'win32')(
    'flushes and commits a write-only 0200 target without reopening for read',
    async () => {
      const directory = await temporaryDirectory()
      const asyncTarget = path.join(directory, 'async-wonly')
      const syncTarget = path.join(directory, 'sync-wonly')

      await writeFileAtomic(asyncTarget, 'secret-async', {
        durability: 'fsync-all',
        mode: 0o200,
      })
      writeFileAtomicSync(syncTarget, 'secret-sync', {
        durability: 'fsync-all',
        mode: 0o200,
      })

      expect((await stat(asyncTarget)).mode & 0o777).toBe(0o200)
      expect((await stat(syncTarget)).mode & 0o777).toBe(0o200)
      await chmod(asyncTarget, 0o600)
      await chmod(syncTarget, 0o600)
      expect(await readFile(asyncTarget, 'utf8')).toBe('secret-async')
      expect(await readFile(syncTarget, 'utf8')).toBe('secret-sync')
    },
  )

  it('removes the temporary file and throws the raw error when the rename fails', async () => {
    const directory = await temporaryDirectory()
    const target = path.join(directory, 'occupied')
    await mkdir(target)

    await expect(
      writeFileAtomic(target, 'next', { durability: 'fsync-all' }),
    ).rejects.toMatchObject({ code: 'EISDIR' })
    expect(() => writeFileAtomicSync(target, 'next', { durability: 'fsync-all' })).toThrow(
      expect.objectContaining({ code: 'EISDIR' }),
    )
    expect(await readdir(directory)).toEqual(['occupied'])
  })

  it.each(['stage', 'write'] as const)(
    '%s preserves a staging path it did not create',
    async (kind) => {
      const target = path.join(await temporaryDirectory(), 'file.json')
      const temporary = atomicTemporaryPath(target)
      await writeFile(target, 'previous target')
      await writeFile(temporary, 'another pending write')

      const pending =
        kind === 'stage'
          ? stageAtomicWrite(temporary, 'next', { durability: 'fsync-all' })
          : writeFileAtomic(target, 'next', { durability: 'fsync-all', temporary })
      await expect(pending).rejects.toMatchObject({ code: 'EEXIST' })
      expect(await readFile(temporary, 'utf8')).toBe('another pending write')
      expect(await readFile(target, 'utf8')).toBe('previous target')
    },
  )

  it('removes its partial staging file when writing fails', async () => {
    const target = path.join(await temporaryDirectory(), 'file.json')
    const temporary = atomicTemporaryPath(target)
    const failure = Object.assign(new Error('Fixture disk failure'), { code: 'EIO' })
    const { driver } = recordingDriver(target)
    const baseOpen = driver.open
    driver.open = async (file, flags, mode) => {
      const handle = await baseOpen(file, flags, mode)
      return {
        chmod: (nextMode) => handle.chmod(nextMode),
        close: () => handle.close(),
        sync: () => handle.sync(),
        writeFile: async () => {
          await handle.writeFile('partial bytes')
          throw failure
        },
      }
    }

    await expect(
      stageAtomicWrite(temporary, 'next', { driver, durability: 'fsync-all' }),
    ).rejects.toBe(failure)
    expect(await readdir(path.dirname(target))).toEqual([])
  })

  it('removes the temporary file and preserves the original error when staging close fails', async () => {
    const directory = await temporaryDirectory()
    const target = path.join(directory, 'file.json')
    const closeError = Object.assign(new Error('Fixture close failure'), { code: 'EIO' })
    const { driver } = recordingDriver(target)
    const baseOpen = driver.open
    driver.open = async (file, flags, mode) => {
      const handle = await baseOpen(file, flags, mode)
      return {
        chmod: (nextMode) => handle.chmod(nextMode),
        close: async () => {
          await handle.close()
          throw closeError
        },
        sync: () => handle.sync(),
        writeFile: (data) => handle.writeFile(data),
      }
    }

    await expect(writeFileAtomic(target, 'next', { driver, durability: 'fsync-all' })).rejects.toBe(
      closeError,
    )
    expect(await readdir(directory)).toEqual([])

    const writeError = Object.assign(new Error('Fixture write failure'), { code: 'ENOSPC' })
    driver.open = async (file, flags, mode) => {
      const handle = await baseOpen(file, flags, mode)
      return {
        chmod: (nextMode) => handle.chmod(nextMode),
        close: async () => {
          await handle.close()
          throw closeError
        },
        sync: () => handle.sync(),
        writeFile: async () => {
          await handle.writeFile('partial')
          throw writeError
        },
      }
    }

    await expect(
      stageAtomicWrite(atomicTemporaryPath(target), 'next', { driver, durability: 'fsync-file' }),
    ).rejects.toBe(writeError)
    expect(await readdir(directory)).toEqual([])
  })

  it('leaves the target untouched between stage and commit', async () => {
    const target = path.join(await temporaryDirectory(), 'file.json')
    await writeFile(target, 'previous')
    const temporary = atomicTemporaryPath(target)

    await stageAtomicWrite(temporary, 'next', { durability: 'fsync-all' })
    expect(await readFile(target, 'utf8')).toBe('previous')

    await commitAtomicWrite(temporary, target, { durability: 'fsync-all' })
    expect(await readFile(target, 'utf8')).toBe('next')
    expect(await readdir(path.dirname(target))).toEqual(['file.json'])
  })
})

function recordingDriver(target: string) {
  const synced: string[] = []
  const driver: AtomicWriteDriver = {
    async open(openedPath, flags, mode) {
      const handle = await open(openedPath, flags, mode)
      return {
        chmod: (nextMode) => handle.chmod(nextMode),
        close: () => handle.close(),
        sync: async () => {
          synced.push(openedPath === path.dirname(target) ? 'directory' : 'temporary')
          await handle.sync()
        },
        writeFile: (data) => handle.writeFile(data),
      }
    },
    rename,
    rm,
  }
  return { driver, synced }
}

async function temporaryDirectory() {
  const directory = await mkdtemp(path.join(tmpdir(), 'platform-atomic-write-'))
  directories.push(directory)
  return directory
}
