import { mkdir, readFile, realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import { atomicTemporaryPath, stageAtomicWrite } from '../../fs/atomic-write'
import { fsyncPath } from '../../fs/fsync'
import type { GitRepositoryRunner } from '../service'
import type { GitWorktree } from '../types'
import { renameExclusive } from './rename-exclusive'
import { gitWorktreeErrors } from './worktree-errors'
import { ownsProvisioningLock } from './worktree-identity'
import {
  hasWorktreeAdministration,
  hasWorktreeCommonDirectory,
  maybeStat,
  readWorktreeAdministrationLink,
  type WorktreeAdministrationLink,
} from './worktree-paths'
import {
  checkoutDirectoryIdentity,
  type CheckoutReservation,
  type CheckoutReservations,
} from './worktree-reservation'

type ProvenPartial = {
  kind: 'proven-partial'
  location: WorktreeAdministrationLink
  adminIdentity: string
  reservation: CheckoutReservation
  hasCommonDirectory: boolean
  headExists: boolean
  format: 'files' | 'reftable'
}

type Admission = ProvenPartial | { kind: 'complete' | 'unregistered' | 'unknown' }
const REFTABLE_HEAD = 'ref: refs/heads/.invalid\n'

export async function admitCheckout(
  runner: GitRepositoryRunner,
  checkout: string,
  existing: GitWorktree | undefined,
  reservations: CheckoutReservations,
): Promise<Admission> {
  if (!(await maybeStat(path.join(checkout, '.git')))) {
    const registered = existing || (await hasWorktreeAdministration(runner, checkout))
    return { kind: registered ? 'unknown' : 'unregistered' }
  }
  const location = await readWorktreeAdministrationLink(runner, checkout)
  const hasCommonDirectory = await hasWorktreeCommonDirectory(location)
  const headPath = path.join(location.administration, 'HEAD')
  const head = await maybeStat(headPath)
  if (head && (!head.isFile() || !hasCommonDirectory)) return { kind: 'unknown' }
  if (head && existing?.commit && !/^0+$/.test(existing.commit)) return { kind: 'complete' }
  if (head && (await readFile(headPath, 'utf8')) !== REFTABLE_HEAD) return { kind: 'complete' }

  const reservation = await reservations.forExistingDirectory()
  if (!reservation || !(await ownsProvisioningLock(location.administration, reservation.token)))
    return { kind: 'unknown' }
  const adminIdentity = await checkoutDirectoryIdentity(location.administration)
  if (!adminIdentity) return { kind: 'unknown' }
  if (await maybeStat(`${headPath}.lock`)) return { kind: 'unknown' }
  const storage = await runner.run(['config', '--local', '--get', 'extensions.refStorage'], {
    allowFailure: true,
  })
  if (storage.exitCode > 1) return { kind: 'unknown' }
  const format = storage.exitCode === 1 ? 'files' : storage.stdout.trim()
  if (format !== 'files' && format !== 'reftable') return { kind: 'unknown' }
  if (head && format !== 'reftable') return { kind: 'unknown' }
  return {
    kind: 'proven-partial',
    location,
    adminIdentity,
    reservation,
    hasCommonDirectory,
    headExists: Boolean(head),
    format,
  }
}

export async function finishPartialRegistration(
  runner: GitRepositoryRunner,
  checkout: string,
  partial: ProvenPartial,
  branch: string,
) {
  const { administration, repository } = partial.location
  const current = await readWorktreeAdministrationLink(runner, checkout)
  if (
    current.repository !== repository ||
    current.administration !== administration ||
    (await checkoutDirectoryIdentity(administration)) !== partial.adminIdentity ||
    (await checkoutDirectoryIdentity(checkout)) !== partial.reservation.directory ||
    !(await ownsProvisioningLock(administration, partial.reservation.token))
  )
    throw changedRegistration('ownership-changed')
  if (!partial.hasCommonDirectory)
    await publishMissingFile(
      path.join(administration, 'commondir'),
      `${path.relative(administration, repository)}\n`,
    )
  const headPath = path.join(administration, 'HEAD')
  const ref = `refs/heads/${branch}`
  if (partial.format === 'files') return publishMissingFile(headPath, `ref: ${ref}\n`)

  // Reftable uses a placeholder HEAD to recognize the worktree. Git writes the real symref to its table.
  const tables = path.join(administration, 'reftable')
  await mkdir(tables, { recursive: true })
  if ((await realpath(tables)) !== tables) throw changedRegistration('reftable-path')
  if (!partial.headExists) await publishMissingFile(headPath, REFTABLE_HEAD)
  await runner.run(['-C', checkout, 'symbolic-ref', 'HEAD', ref])
}

async function publishMissingFile(target: string, contents: string) {
  const staged = atomicTemporaryPath(target)
  await stageAtomicWrite(staged, contents, { durability: 'fsync-file' })
  try {
    if (!renameExclusive(staged, target)) throw changedRegistration('metadata-occupied')
    await fsyncPath(path.dirname(target))
  } finally {
    await rm(staged, { force: true })
  }
}

function changedRegistration(reason: string) {
  return gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH({
    internal: { at: 'resume-registration', reason },
  })
}
