import { randomUUID } from 'node:crypto'
import { nodeErrorCode } from '@workspace/contracts/error-fields'
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { open, rename, rm, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { fsyncPathSync, fsyncVia } from './fsync'

/**
 * `rename` only swaps the file in; `fsync-file` also flushes the bytes before the swap;
 * `fsync-all` also flushes the directory entry after it. Every caller names one.
 */
export type AtomicWriteDurability = 'rename' | 'fsync-file' | 'fsync-all'

export type StageHandle = Pick<FileHandle, 'chmod' | 'close' | 'sync' | 'writeFile'>

export type AtomicWriteDriver = {
  open(path: string, flags: string, mode?: number): Promise<StageHandle>
  rename(from: string, to: string): Promise<void>
  rm(path: string, options: { force: boolean; recursive: boolean }): Promise<void>
}

type AtomicWriteOptions = {
  readonly driver?: AtomicWriteDriver
  readonly durability: AtomicWriteDurability
}

type StageOptions = AtomicWriteOptions & {
  /** Applied with `fchmod` on the open descriptor so the result does not depend on the umask. */
  readonly mode?: number
}

const nodeDriver: AtomicWriteDriver = { open, rename, rm }

/** Beside the target, so the rename never crosses a filesystem. */
export function atomicTemporaryPath(target: string) {
  return path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`)
}

/**
 * Writes through a temporary file renamed over `target`, which is removed if the rename never
 * happens. Throws the raw node error.
 */
export async function writeFileAtomic(
  target: string,
  data: string | Uint8Array,
  options: StageOptions & { readonly temporary?: string },
) {
  const temporary = options.temporary ?? atomicTemporaryPath(target)
  await stageAtomicWrite(temporary, data, options)
  let committed = false
  try {
    await commitAtomicWrite(temporary, target, options)
    committed = true
  } finally {
    if (!committed) await removeTemporary(options.driver ?? nodeDriver, temporary)
  }
}

/** The first half, for a caller that checks a precondition between the write and the rename. */
export async function stageAtomicWrite(
  temporary: string,
  data: string | Uint8Array,
  options: StageOptions,
) {
  const driver = options.driver ?? nodeDriver
  let handle: StageHandle | null = null
  let created = false
  try {
    handle = await driver.open(temporary, 'wx', options.mode)
    created = true
    await handle.writeFile(data)
    if (options.mode !== undefined) await handle.chmod(options.mode)
    if (options.durability !== 'rename') await handle.sync()
    const toClose = handle
    handle = null
    await toClose.close()
  } catch (error) {
    await closeQuietly(handle)
    // An exclusive-create collision belongs to another writer.
    if (created || nodeErrorCode(error) !== 'EEXIST') await removeTemporary(driver, temporary)
    throw error
  }
}

export async function commitAtomicWrite(
  temporary: string,
  target: string,
  options: AtomicWriteOptions,
) {
  const driver = options.driver ?? nodeDriver
  await driver.rename(temporary, target)
  if (options.durability === 'fsync-all') await fsyncVia(driver.open, path.dirname(target))
}

export function writeFileAtomicSync(
  target: string,
  data: string | Uint8Array,
  options: Omit<StageOptions, 'driver'> & { readonly beforeCommit?: () => void },
) {
  const temporary = atomicTemporaryPath(target)
  let created = false
  let fd: number | null = null
  try {
    fd = openSync(temporary, 'wx', options.mode)
    created = true
    writeFileSync(fd, data)
    if (options.mode !== undefined) fchmodSync(fd, options.mode)
    if (options.durability !== 'rename') fsyncSync(fd)
    closeSync(fd)
    fd = null
    options.beforeCommit?.()
    renameSync(temporary, target)
  } catch (error) {
    if (fd !== null) closeSync(fd)
    if (created || nodeErrorCode(error) !== 'EEXIST') rmSync(temporary, { force: true })
    throw error
  }
  if (options.durability === 'fsync-all') fsyncPathSync(path.dirname(target))
}

async function closeQuietly(handle: StageHandle | null) {
  if (!handle) return
  await handle.close().catch(() => undefined)
}

// The write's own error is the one worth reporting; a failed cleanup must not replace it.
async function removeTemporary(driver: AtomicWriteDriver, temporary: string) {
  await driver.rm(temporary, { force: true, recursive: false }).catch(() => undefined)
}
