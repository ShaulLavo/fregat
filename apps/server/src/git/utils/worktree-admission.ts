import { mkdir, realpath, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { GitRepositoryRunner } from '../service'
import type { GitWorktree } from '../types'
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
  checkoutRegistrationStarted,
  recordCheckoutRegistration,
  type CheckoutLease,
  type CheckoutReservation,
  type CheckoutReservations,
} from './worktree-reservation'
import {
  changedRegistration,
  publishRegistrationLock,
  registrationFile,
  repairRegistrationFile,
} from './worktree-registration-file'
import { validateInitialReftable } from './worktree-reftable'

type ProvenPartial = {
  kind: 'proven-partial'
  location: WorktreeAdministrationLink
  adminIdentity: string
  reservation: CheckoutReservation
  head: 'missing' | 'empty' | 'placeholder'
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
    const registered = existing !== undefined || (await hasWorktreeAdministration(runner, checkout))
    return { kind: registered ? 'unknown' : 'unregistered' }
  }
  const location = await readWorktreeAdministrationLink(runner, checkout)
  if (!(await hasWorktreeCommonDirectory(location))) return { kind: 'unknown' }
  const headPath = path.join(location.administration, 'HEAD')
  const head = await registrationFile(headPath)
  if (head.kind === 'unknown') return { kind: 'unknown' }
  if (head.kind === 'present' && existing?.commit && !/^0+$/.test(existing.commit))
    return { kind: 'complete' }
  if (head.kind === 'present' && head.text !== REFTABLE_HEAD) return { kind: 'complete' }

  const reservation = await reservations.forExistingDirectory()
  if (!reservation || !(await ownsProvisioningLock(location.administration, reservation.token)))
    return { kind: 'unknown' }
  const adminIdentity = await checkoutDirectoryIdentity(location.administration)
  if (!adminIdentity) return { kind: 'unknown' }
  const storage = await runner.run(['config', '--local', '--get', 'extensions.refStorage'], {
    allowFailure: true,
  })
  if (storage.exitCode > 1) return { kind: 'unknown' }
  const format = storage.exitCode === 1 ? 'files' : storage.stdout.trim()
  if (format !== 'files' && format !== 'reftable') return { kind: 'unknown' }
  if (head.kind === 'present' && format !== 'reftable') return { kind: 'unknown' }
  return {
    kind: 'proven-partial',
    location,
    adminIdentity,
    reservation,
    head: head.kind === 'present' ? 'placeholder' : head.kind,
    format,
  }
}

export async function finishPartialRegistration(
  runner: GitRepositoryRunner,
  lease: CheckoutLease,
  partial: ProvenPartial,
  branch: string,
) {
  await verifyPartialRegistration(runner, lease.checkout, partial)
  const headPath = path.join(partial.location.administration, 'HEAD')
  const head = await registrationFile(headPath)
  const phase = head.kind === 'present' && head.text === REFTABLE_HEAD ? 'placeholder' : head.kind
  if (phase !== partial.head || head.kind === 'unknown') throw changedRegistration('head-changed')
  const ref = `refs/heads/${branch}`
  if (partial.format === 'reftable')
    return finishReftableRegistration(runner, lease, partial, headPath, head, ref)
  if (head.kind === 'present') throw changedRegistration('head-published')
  const written = await recoverableRefLock(`${headPath}.lock`, partial.reservation)
  if (!written) return repairRegistrationFile(headPath, head, `ref: ${ref}\n`)
  if (written.text !== `ref: ${ref}\n`) throw changedRegistration('unexpected-head-ref')
  await publishRegistrationLock(`${headPath}.lock`, headPath, written)
}

async function verifyPartialRegistration(
  runner: GitRepositoryRunner,
  checkout: string,
  partial: ProvenPartial,
) {
  const { administration, repository } = partial.location
  const current = await readWorktreeAdministrationLink(runner, checkout)
  if (
    current.repository !== repository ||
    current.administration !== administration ||
    (await checkoutDirectoryIdentity(administration)) !== partial.adminIdentity ||
    (await checkoutDirectoryIdentity(checkout)) !== partial.reservation.directory ||
    !(await ownsProvisioningLock(administration, partial.reservation.token)) ||
    !(await hasWorktreeCommonDirectory(current))
  )
    throw changedRegistration('ownership-changed')
}

async function finishReftableRegistration(
  runner: GitRepositoryRunner,
  lease: CheckoutLease,
  partial: ProvenPartial,
  headPath: string,
  head: Exclude<Awaited<ReturnType<typeof registrationFile>>, { kind: 'unknown' }>,
  ref: string,
) {
  if (head.kind === 'present') await requireUnpublishedHead(runner, lease.checkout)
  // Reftable uses a placeholder HEAD to recognize the worktree. Git writes the real symref to its table.
  const tables = path.join(partial.location.administration, 'reftable')
  await mkdir(tables, { recursive: true })
  if ((await realpath(tables)) !== tables) throw changedRegistration('reftable-path')
  const tableList = path.join(tables, 'tables.list')
  const lock = `${tableList}.lock`
  const written = await recoverableRefLock(lock, partial.reservation)
  if (written) {
    if (await maybeStat(tableList)) throw changedRegistration('ref-already-published')
    await validateInitialReftable(runner, tables, written.text, ref, partial.reservation, lease)
  }
  if (head.kind !== 'present') await repairRegistrationFile(headPath, head, REFTABLE_HEAD)
  if (written) return publishRegistrationLock(lock, tableList, written)
  if (head.kind !== 'present') await requireUnpublishedHead(runner, lease.checkout)
  await recordCheckoutRegistration(partial.reservation)
  await runner.run(['-C', lease.checkout, 'symbolic-ref', 'HEAD', ref], { processLease: lease })
}

async function requireUnpublishedHead(runner: GitRepositoryRunner, checkout: string) {
  const symbolic = await runner.run(['-C', checkout, 'symbolic-ref', '--quiet', 'HEAD'], {
    allowFailure: true,
  })
  const commit = await runner.run(['-C', checkout, 'rev-parse', '--verify', 'HEAD'], {
    allowFailure: true,
  })
  if (symbolic.exitCode === 0 || commit.exitCode === 0) throw changedRegistration('head-published')
}

async function recoverableRefLock(target: string, reservation: CheckoutReservation) {
  const lock = await registrationFile(target)
  if (lock.kind === 'missing') return null
  if (lock.kind === 'unknown' || !(await checkoutRegistrationStarted(reservation)))
    throw changedRegistration('unproven-ref-lock')
  if (lock.kind === 'present') return lock
  const current = await registrationFile(target)
  if (current.kind !== 'empty' || current.device !== lock.device || current.inode !== lock.inode)
    throw changedRegistration('ref-lock-changed')
  await unlink(target)
  return null
}
