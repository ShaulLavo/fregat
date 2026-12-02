import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readFileSync,
  statSync,
  type BigIntStats,
  type Stats,
} from 'node:fs'
import { open, stat, type FileHandle } from 'node:fs/promises'
import { nodeErrorCode } from '@workspace/contracts/error-fields'
import { FsError } from '../errors'

// O_NONBLOCK prevents open(2) from blocking on FIFOs; O_NOCTTY avoids acquiring a controlling tty.
const NONBLOCK_READ_FLAGS =
  fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOCTTY ?? 0)

function isSpecialFileOpenError(error: unknown): boolean {
  const code = nodeErrorCode(error)
  return code === 'ENXIO' || code === 'EOPNOTSUPP' || code === 'ENOTSUP' || code === 'EISDIR'
}

export async function openRegularFile(
  absolutePath: string,
): Promise<{ readonly handle: FileHandle; readonly stats: Stats }>
export async function openRegularFile(
  absolutePath: string,
  options: { readonly bigint: true },
): Promise<{ readonly handle: FileHandle; readonly stats: BigIntStats }>
export async function openRegularFile(
  absolutePath: string,
  options?: { readonly bigint?: boolean },
): Promise<{ readonly handle: FileHandle; readonly stats: Stats | BigIntStats }> {
  // Reject non-regular files before open(2) so device nodes do not run driver open hooks.
  const preStats = await stat(absolutePath)
  if (!preStats.isFile()) throw new FsError('NOT_A_FILE')

  const handle = await openNonBlocking(absolutePath)
  let retained = false
  try {
    const stats = options?.bigint ? await handle.stat({ bigint: true }) : await handle.stat()
    if (!stats.isFile()) throw new FsError('NOT_A_FILE')
    retained = true
    return { handle, stats }
  } finally {
    if (!retained) await handle.close()
  }
}

export async function readRegularFileBytes(absolutePath: string): Promise<Buffer> {
  const { handle } = await openRegularFile(absolutePath)
  try {
    return await handle.readFile()
  } finally {
    await handle.close()
  }
}

export function readRegularFileUtf8Sync(absolutePath: string): string {
  const preStats = statSync(absolutePath)
  if (!preStats.isFile()) throw new FsError('NOT_A_FILE')

  const fd = openNonBlockingSync(absolutePath)
  try {
    if (!fstatSync(fd).isFile()) throw new FsError('NOT_A_FILE')
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

async function openNonBlocking(absolutePath: string): Promise<FileHandle> {
  try {
    return await open(absolutePath, NONBLOCK_READ_FLAGS)
  } catch (error) {
    if (isSpecialFileOpenError(error)) throw new FsError('NOT_A_FILE', undefined, error)
    throw error
  }
}

function openNonBlockingSync(absolutePath: string): number {
  try {
    return openSync(absolutePath, NONBLOCK_READ_FLAGS)
  } catch (error) {
    if (isSpecialFileOpenError(error)) throw new FsError('NOT_A_FILE', undefined, error)
    throw error
  }
}
