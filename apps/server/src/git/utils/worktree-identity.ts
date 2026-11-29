import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import { nodeErrorCode, worktreeIdSchema } from '@workspace/contracts'
import * as v from 'valibot'
import type { GitRepositoryRunner } from '../service'
import { writeFileAtomic } from '../../fs/atomic-write'
import { gitWorktreeErrors } from './worktree-errors'
import { maybeStat, verifyWorktreeAdministration } from './worktree-paths'

const markerName = 'fregat-checkout.json'
const markerSchema = v.object({
  worktreeId: worktreeIdSchema,
  token: v.pipe(v.string(), v.uuid()),
  checkout: v.string(),
  admin: v.string(),
})
type Administration = Awaited<ReturnType<typeof verifyWorktreeAdministration>>

async function directoryIdentity(directory: string) {
  const entry = await lstat(directory, { bigint: true })
  return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`
}

export async function finishCheckoutIdentity(
  runner: GitRepositoryRunner,
  checkout: string,
  worktreeId: v.InferOutput<typeof worktreeIdSchema>,
  lockReason: string,
) {
  const location = await verifyWorktreeAdministration(runner, checkout)
  const lock = path.join(location.administration, 'locked')
  const ownsLock =
    (await maybeStat(lock))?.isFile() === true &&
    (await readFile(lock, 'utf8')).trimEnd() === lockReason
  const marker = await verifiedMarker(location, checkout)
  if (marker && marker.worktreeId !== worktreeId)
    throw gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH({
      internal: { at: 'resume-create', reason: 'worktree-id', worktreeId },
    })
  if (
    !marker &&
    (!ownsLock || !(await maybeStat(path.join(location.administration, 'index')))?.isFile())
  )
    throw gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH({
      internal: { at: 'resume-create', reason: 'unfinished-or-unowned-checkout', worktreeId },
    })
  const identity = marker ?? (await writeMarker(location, checkout, worktreeId))
  if (ownsLock) await runner.run(['worktree', 'unlock', '--', checkout])
  return { identity, unlocked: ownsLock }
}

async function writeMarker(
  location: Administration,
  checkout: string,
  worktreeId: v.InferOutput<typeof worktreeIdSchema>,
) {
  const token = crypto.randomUUID()
  const marker = {
    worktreeId,
    token,
    checkout: await directoryIdentity(checkout),
    admin: await directoryIdentity(location.administration),
  }
  await writeFileAtomic(path.join(location.administration, markerName), JSON.stringify(marker), {
    durability: 'fsync-all',
  })
  return { ...location, token }
}

export async function readManagedCheckout(runner: GitRepositoryRunner, checkout: string) {
  return verifiedMarker(await verifyWorktreeAdministration(runner, checkout), checkout)
}

async function verifiedMarker(location: Administration, checkout: string) {
  const markerPath = path.join(location.administration, markerName)
  const marker = await readMarker(markerPath)
  if (!marker) return null
  if (
    marker.checkout !== (await directoryIdentity(checkout)) ||
    marker.admin !== (await directoryIdentity(location.administration))
  )
    throw gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH({
      internal: { at: 'managed-marker', reason: 'directory-identity' },
    })
  return { ...location, token: marker.token, worktreeId: marker.worktreeId }
}

async function readMarker(markerPath: string) {
  const entry = await maybeStat(markerPath)
  if (!entry) return null
  try {
    if (entry.isFile()) return v.parse(markerSchema, JSON.parse(await readFile(markerPath, 'utf8')))
  } catch (error) {
    if (nodeErrorCode(error) === 'ENOENT') return null
  }
  throw gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH({
    internal: { at: 'managed-marker', reason: 'unreadable-marker' },
  })
}
