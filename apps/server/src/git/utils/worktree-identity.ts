import { lstat, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { nodeErrorCode, worktreeIdSchema } from '@workspace/contracts'
import * as v from 'valibot'
import type { GitRepositoryRunner } from '../service'
import { gitWorktreeErrors } from './worktree-errors'
import { verifyWorktreeAdministration } from './worktree-paths'

const markerName = 'fregat-checkout.json'
const markerSchema = v.object({
  worktreeId: worktreeIdSchema,
  token: v.pipe(v.string(), v.uuid()),
  checkout: v.string(),
  admin: v.string(),
})

async function directoryIdentity(directory: string) {
  const entry = await lstat(directory, { bigint: true })
  return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`
}

export async function markCreatedCheckout(
  runner: GitRepositoryRunner,
  checkout: string,
  worktreeId: v.InferOutput<typeof worktreeIdSchema>,
) {
  const location = await verifyWorktreeAdministration(runner, checkout)
  const token = crypto.randomUUID()
  const marker = {
    worktreeId,
    token,
    checkout: await directoryIdentity(checkout),
    admin: await directoryIdentity(location.administration),
  }
  await writeFile(path.join(location.administration, markerName), JSON.stringify(marker), {
    flag: 'wx',
  })
  return { ...location, token }
}

export async function readManagedCheckout(runner: GitRepositoryRunner, checkout: string) {
  const location = await verifyWorktreeAdministration(runner, checkout)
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
  try {
    if (!(await lstat(markerPath)).isFile()) return null
    return v.parse(markerSchema, JSON.parse(await readFile(markerPath, 'utf8')))
  } catch (error) {
    if (nodeErrorCode(error) === 'ENOENT') return null
    throw gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH({
      internal: { at: 'managed-marker', reason: 'unreadable-marker' },
    })
  }
}
