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
  withCheckoutRegistration,
  type CheckoutReservation,
  type CheckoutReservations,
} from './worktree-reservation'
import {
  changedRegistration,
  registrationFile,
  repairRegistrationFile,
} from './worktree-registration-file'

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
    const registered = existing || (await hasWorktreeAdministration(runner, checkout))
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
  checkout: string,
  partial: ProvenPartial,
  branch: string,
) {
  await withCheckoutRegistration(partial.reservation, async (lease) => {
    await verifyPartialRegistration(runner, checkout, partial)
    const headPath = path.join(partial.location.administration, 'HEAD')
    const head = await registrationFile(headPath)
    const phase = head.kind === 'present' && head.text === REFTABLE_HEAD ? 'placeholder' : head.kind
    if (phase !== partial.head || head.kind === 'unknown') throw changedRegistration('head-changed')
    const ref = `refs/heads/${branch}`
    if (partial.format === 'files' && head.kind !== 'present') {
      await clearAbandonedRefLock(`${headPath}.lock`, partial.reservation)
      return repairRegistrationFile(headPath, head, `ref: ${ref}\n`)
    }
    await finishReftableRegistration(runner, checkout, partial, headPath, head, ref, lease.fd)
  })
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
  checkout: string,
  partial: ProvenPartial,
  headPath: string,
  head: Exclude<Awaited<ReturnType<typeof registrationFile>>, { kind: 'unknown' }>,
  ref: string,
  inheritedFd: number,
) {
  if (head.kind === 'present') await requireUnpublishedHead(runner, checkout)
  // Reftable uses a placeholder HEAD to recognize the worktree. Git writes the real symref to its table.
  const tables = path.join(partial.location.administration, 'reftable')
  await mkdir(tables, { recursive: true })
  if ((await realpath(tables)) !== tables) throw changedRegistration('reftable-path')
  await clearAbandonedRefLock(path.join(tables, 'tables.list.lock'), partial.reservation)
  if (head.kind !== 'present') await repairRegistrationFile(headPath, head, REFTABLE_HEAD)
  await recordCheckoutRegistration(partial.reservation)
  await runner.run(['-C', checkout, 'symbolic-ref', 'HEAD', ref], { inheritedFd })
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

async function clearAbandonedRefLock(target: string, reservation: CheckoutReservation) {
  const lock = await maybeStat(target)
  if (!lock) return
  if (!lock.isFile() || lock.size !== 0 || !(await checkoutRegistrationStarted(reservation)))
    throw changedRegistration('unproven-ref-lock')
  await unlink(target)
}
