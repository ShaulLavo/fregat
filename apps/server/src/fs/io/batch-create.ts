import { constants as fsConstants, type Stats } from 'node:fs'
import type { chmod, copyFile, lstat, mkdir, rm, rmdir } from 'node:fs/promises'
import path from 'node:path'
import { nodeErrorCode, type BatchEditResultEntry } from '@workspace/contracts'
import { FsError } from '../errors'
import { statOptionalVia } from '../mutation-target'
import { isSameOrDescendant, toPosix } from '../path'
import { temporaryWritePath } from '../write'
import { commitAtomicWrite, stageAtomicWrite, type StageHandle } from './atomic-write'
import { fsyncVia } from './fsync'
import { fileVersion } from './version'

type FileIdentity = {
  readonly dev: number
  readonly ino: number
}

type FileIdentityAndMode = FileIdentity & {
  readonly mode: number
}

type CreatedDirectory = {
  readonly abs: string
  readonly identity: FileIdentity
  readonly relPath: string
}

export type ResidualDirectory = {
  readonly mtimeMs: number
  readonly path: string
}

type BatchCreateHandle = StageHandle & {
  stat(): Promise<Pick<Stats, 'dev' | 'ino'>>
}

export type BatchCreateDriver = {
  chmod: typeof chmod
  copyFile: typeof copyFile
  lstat: typeof lstat
  mkdir: typeof mkdir
  open(path: string, flags: string, mode?: number): Promise<BatchCreateHandle>
  rename(from: string, to: string): Promise<void>
  rm: typeof rm
  rmdir: typeof rmdir
}

function fileIdentity(stats: Pick<Stats, 'dev' | 'ino'>): FileIdentity {
  return { dev: stats.dev, ino: stats.ino }
}

function sameIdentity(stats: Pick<Stats, 'dev' | 'ino'>, expected: FileIdentity): boolean {
  return stats.dev === expected.dev && stats.ino === expected.ino
}

function assertSameIdentityAndMode(
  expected: FileIdentityAndMode,
  live: FileIdentityAndMode | null,
): void {
  if (!live || live.dev !== expected.dev || live.ino !== expected.ino) {
    throw new FsError('WORKSPACE_EDIT_STALE')
  }
  if ((live.mode & 0o777) !== (expected.mode & 0o777)) {
    throw new FsError('WORKSPACE_EDIT_STALE')
  }
}

export async function readFileIdentityAndMode(
  driver: Pick<BatchCreateDriver, 'lstat'>,
  targetAbs: string,
): Promise<FileIdentityAndMode> {
  const stats = await statOptionalVia(driver.lstat, targetAbs)
  if (!stats || !stats.isFile()) throw new FsError('WORKSPACE_EDIT_STALE')
  return { dev: stats.dev, ino: stats.ino, mode: stats.mode }
}

async function stageAndCommitTempFile(
  driver: BatchCreateDriver,
  targetAbs: string,
  stageTemp: (temp: string) => Promise<void>,
  beforeCommit: () => Promise<unknown>,
): Promise<void> {
  const temp = temporaryWritePath(targetAbs)
  let committed = false
  try {
    await stageTemp(temp)
    await beforeCommit()
    await commitAtomicWrite(temp, targetAbs, { driver, durability: 'rename' })
    committed = true
  } finally {
    if (!committed) {
      await driver.rm(temp, { force: true, recursive: false }).catch(() => undefined)
    }
  }
}

export async function stageAndCommitAtomicFile(
  driver: BatchCreateDriver,
  targetAbs: string,
  bytes: Buffer,
  expected: FileIdentityAndMode,
  recheck: () => Promise<FileIdentityAndMode | null>,
): Promise<void> {
  await stageAndCommitTempFile(
    driver,
    targetAbs,
    (temp) =>
      stageAtomicWrite(temp, bytes, {
        driver,
        durability: 'fsync-file',
        mode: expected.mode & 0o777,
      }),
    async () => {
      assertSameIdentityAndMode(expected, await recheck())
      const postRead = await statOptionalVia(driver.lstat, targetAbs)
      assertSameIdentityAndMode(expected, postRead?.isFile() ? postRead : null)
    },
  )
}

export async function stageAndCommitCopiedFile(
  driver: BatchCreateDriver,
  sourceAbs: string,
  targetAbs: string,
  beforeCommit: () => Promise<unknown>,
  mode?: number,
): Promise<void> {
  await stageAndCommitTempFile(
    driver,
    targetAbs,
    async (temp) => {
      await driver.copyFile(sourceAbs, temp, fsConstants.COPYFILE_EXCL)
      if (mode !== undefined) await driver.chmod(temp, mode & 0o777)
      await fsyncVia(driver.open, temp)
    },
    beforeCommit,
  )
}

export async function createExclusiveFile(
  driver: BatchCreateDriver,
  targetAbs: string,
  bytes: Buffer,
  recheck: () => Promise<unknown>,
  relativePath: string,
  onResidualFile: (entry: BatchEditResultEntry) => void,
): Promise<void> {
  await recheck()
  let handle: BatchCreateHandle | null = await driver.open(targetAbs, 'wx')
  let identity: FileIdentity | null = null
  try {
    identity = fileIdentity(await handle.stat())
    await handle.writeFile(bytes)
    await handle.sync()
    const toClose = handle
    handle = null
    await toClose.close()
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined)
    await cleanupExclusiveFile(driver, targetAbs, identity, relativePath, onResidualFile)
    throw error
  }
}

async function cleanupExclusiveFile(
  driver: BatchCreateDriver,
  targetAbs: string,
  identity: FileIdentity | null,
  relativePath: string,
  onResidualFile: (entry: BatchEditResultEntry) => void,
): Promise<void> {
  if (identity === null) {
    await cleanupUnstattedExclusiveFile(driver, targetAbs, relativePath, onResidualFile)
    return
  }
  const current = await statOptionalVia(driver.lstat, targetAbs).catch(() => null)
  if (!current || !sameIdentity(current, identity)) return
  try {
    await driver.rm(targetAbs, { force: true, recursive: false })
  } catch {
    const after = await statOptionalVia(driver.lstat, targetAbs).catch(() => current)
    if (!after || !sameIdentity(after, identity)) return
    onResidualFile(residualFileEntry(relativePath, after))
  }
}

// Without the descriptor identity, the path may already name another writer's file, so it is reported, never removed.
async function cleanupUnstattedExclusiveFile(
  driver: BatchCreateDriver,
  targetAbs: string,
  relativePath: string,
  onResidualFile: (entry: BatchEditResultEntry) => void,
): Promise<void> {
  const after = await readSurvivingExclusiveFile(driver, targetAbs, relativePath)
  if (after) onResidualFile(after)
}

async function readSurvivingExclusiveFile(
  driver: BatchCreateDriver,
  targetAbs: string,
  relativePath: string,
): Promise<BatchEditResultEntry | null> {
  try {
    const after = await statOptionalVia(driver.lstat, targetAbs)
    return after ? residualFileEntry(relativePath, after) : null
  } catch {
    return {
      exists: true,
      mtimeMs: 0,
      path: relativePath,
      size: 0,
      type: 'file',
      version: 'file:0:0',
    }
  }
}

function residualFileEntry(relativePath: string, stats: Stats): BatchEditResultEntry {
  return {
    exists: true,
    mtimeMs: stats.mtimeMs,
    path: relativePath,
    size: stats.size,
    type: 'file',
    version: fileVersion(stats),
  }
}

export async function ensureParentDirs(
  driver: BatchCreateDriver,
  workspaceAbs: string,
  targetAbs: string,
  residualDirs: ResidualDirectory[],
): Promise<CreatedDirectory[]> {
  const parentDir = path.dirname(targetAbs)
  if (parentDir === workspaceAbs) return []
  const created: CreatedDirectory[] = []
  try {
    for (const dir of ancestorDirsTopDown(workspaceAbs, parentDir)) {
      const entry = await createParentDirIfMissing(driver, workspaceAbs, dir)
      if (entry) created.push(entry)
    }
    return created
  } catch (error) {
    await cleanupCreatedParents(driver, created, residualDirs)
    throw error
  }
}

async function createParentDirIfMissing(
  driver: BatchCreateDriver,
  workspaceAbs: string,
  dir: string,
): Promise<CreatedDirectory | null> {
  const existing = await statOptionalVia(driver.lstat, dir)
  if (existing) {
    assertUsableParentDirectory(existing)
    return null
  }
  try {
    await driver.mkdir(dir)
    return {
      abs: dir,
      identity: fileIdentity(await driver.lstat(dir)),
      relPath: toPosix(path.relative(workspaceAbs, dir)),
    }
  } catch (error) {
    if (nodeErrorCode(error) !== 'EEXIST') throw error
    assertUsableParentDirectory(await statOptionalVia(driver.lstat, dir))
    return null
  }
}

export async function cleanupCreatedParents(
  driver: BatchCreateDriver,
  createdDirs: readonly CreatedDirectory[],
  residualDirs: ResidualDirectory[],
): Promise<void> {
  for (const dir of createdDirs.toReversed()) {
    const residual = await removeCreatedParent(driver, dir)
    if (residual) residualDirs.push(residual)
  }
}

async function removeCreatedParent(
  driver: BatchCreateDriver,
  dir: CreatedDirectory,
): Promise<ResidualDirectory | null> {
  const before = await statOptionalVia(driver.lstat, dir.abs).catch(() => null)
  if (!before || !before.isDirectory() || !sameIdentity(before, dir.identity)) return null
  try {
    await driver.rmdir(dir.abs)
    return null
  } catch (error) {
    if (nodeErrorCode(error) === 'ENOENT') return null
    const after = await statOptionalVia(driver.lstat, dir.abs).catch(() => before)
    if (!after || !after.isDirectory() || !sameIdentity(after, dir.identity)) return null
    return { mtimeMs: after.mtimeMs, path: dir.relPath }
  }
}

function assertUsableParentDirectory(stats: Stats | null): void {
  if (!stats || stats.isSymbolicLink()) throw new FsError('WORKSPACE_EDIT_INVALID')
  if (!stats.isDirectory()) throw new FsError('NOT_A_DIRECTORY')
}

function ancestorDirsTopDown(workspaceAbs: string, leafDir: string): string[] {
  const root = path.resolve(workspaceAbs)
  let current = path.resolve(leafDir)
  const dirs: string[] = []
  while (current !== root && isSameOrDescendant(root, current)) {
    dirs.push(current)
    const next = path.dirname(current)
    if (next === current) break
    current = next
  }
  dirs.reverse()
  return dirs
}
