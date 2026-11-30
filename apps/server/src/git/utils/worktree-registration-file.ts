import { readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { atomicTemporaryPath, stageAtomicWrite } from '../../fs/io/atomic-write'
import { fsyncPath } from '../../fs/io/fsync'
import { renameExclusive } from './rename-exclusive'
import { gitWorktreeErrors } from './worktree-errors'
import { maybeStat } from './worktree-paths'

export type InterruptedFile = { kind: 'missing' } | { kind: 'empty'; device: number; inode: number }
export type WrittenRegistrationFile = {
  kind: 'present'
  text: string
  device: number
  inode: number
}

export async function registrationFile(
  target: string,
): Promise<InterruptedFile | WrittenRegistrationFile | { kind: 'unknown' }> {
  const entry = await maybeStat(target)
  if (!entry) return { kind: 'missing' }
  if (!entry.isFile()) return { kind: 'unknown' }
  if (entry.size === 0) return { kind: 'empty', device: entry.dev, inode: entry.ino }
  return {
    kind: 'present',
    text: await readFile(target, 'utf8'),
    device: entry.dev,
    inode: entry.ino,
  }
}

export async function publishRegistrationLock(
  lock: string,
  target: string,
  expected: WrittenRegistrationFile,
) {
  const current = await registrationFile(lock)
  if (
    current.kind !== 'present' ||
    current.device !== expected.device ||
    current.inode !== expected.inode ||
    current.text !== expected.text
  )
    throw changedRegistration('ref-lock-changed')
  await fsyncPath(lock)
  if (!renameExclusive(lock, target)) throw changedRegistration('ref-already-published')
  await fsyncPath(path.dirname(target))
}

export async function repairRegistrationFile(
  target: string,
  expected: InterruptedFile,
  contents: string,
) {
  const staged = atomicTemporaryPath(target)
  await stageAtomicWrite(staged, contents, { durability: 'fsync-file' })
  try {
    if (expected.kind === 'empty') await replaceEmptyFile(staged, target, expected)
    if (expected.kind === 'missing' && !renameExclusive(staged, target))
      throw changedRegistration('metadata-occupied')
    await fsyncPath(path.dirname(target))
  } finally {
    await rm(staged, { force: true })
  }
}

async function replaceEmptyFile(
  staged: string,
  target: string,
  expected: Extract<InterruptedFile, { kind: 'empty' }>,
) {
  const current = await registrationFile(target)
  if (
    current.kind !== 'empty' ||
    current.device !== expected.device ||
    current.inode !== expected.inode
  )
    throw changedRegistration('metadata-changed')
  await rename(staged, target)
}

export function changedRegistration(reason: string) {
  return gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH({
    internal: { at: 'resume-registration', reason },
  })
}
