import { readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  nodeErrorCode,
  worktreeIdSchema,
  type ManagedCheckoutEvidence,
  type ManagedCheckoutIdentity,
  type WorktreeId,
} from '@workspace/contracts'
import * as v from 'valibot'
import type { GitRepositoryRunner } from '../service'
import { writeFileAtomic } from '../../fs/io/atomic-write'
import { gitWorktreeErrors } from './worktree-errors'
import { maybeStat, verifyWorktreeAdministration } from './worktree-paths'
import {
  checkoutDirectoryIdentity,
  type CheckoutLease,
  type CheckoutReservation,
} from './worktree-reservation'
import { finishCheckoutIndex } from './worktree-index'

const markerName = 'fregat-checkout.json'
const markerSchema = v.object({
  worktreeId: worktreeIdSchema,
  token: v.pipe(v.string(), v.uuid()),
  checkout: v.string(),
  admin: v.string(),
})
type Administration = Awaited<ReturnType<typeof verifyWorktreeAdministration>>

export function provisioningLock(token: string) {
  return `Fregat provisioning ${token}`
}

export async function finishCheckoutIdentity(
  runner: GitRepositoryRunner,
  checkout: string,
  worktreeId: WorktreeId,
  reservation: CheckoutReservation,
  lease: CheckoutLease,
) {
  const location = await verifyWorktreeAdministration(runner, checkout)
  const admin = await checkoutDirectoryIdentity(location.administration)
  if (
    !admin ||
    (await checkoutDirectoryIdentity(checkout)) !== reservation.directory ||
    !(await ownsProvisioningLock(location.administration, reservation.token))
  )
    throw gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH({
      internal: { at: 'finish-checkout', reason: 'invalid-reservation', worktreeId },
    })
  await finishCheckoutIndex(runner, checkout, location.administration, reservation.index, lease)
  if (
    (await checkoutDirectoryIdentity(checkout)) !== reservation.directory ||
    (await checkoutDirectoryIdentity(location.administration)) !== admin
  )
    throw gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH({
      internal: { at: 'finish-checkout', reason: 'directory-replaced', worktreeId },
    })
  const { token } = reservation
  const marker = { worktreeId, token, checkout: reservation.directory, admin }
  await writeFileAtomic(path.join(location.administration, markerName), JSON.stringify(marker), {
    durability: 'fsync-all',
  })
  return { ...location, token }
}

export async function unlockCreatedCheckout(
  runner: GitRepositoryRunner,
  lease: CheckoutLease,
  identity: ManagedCheckoutIdentity,
) {
  if (!(await ownsProvisioningLock(identity.administration, identity.token))) return false
  await runner.run(['worktree', 'unlock', '--', lease.checkout], { processLease: lease })
  return true
}

export async function ownsProvisioningLock(administration: string, token: string) {
  const lock = path.join(administration, 'locked')
  return (
    (await maybeStat(lock))?.isFile() === true &&
    (await readFile(lock, 'utf8')).trimEnd() === provisioningLock(token)
  )
}

export async function readManagedCheckout(runner: GitRepositoryRunner, checkout: string) {
  return verifiedMarker(await verifyWorktreeAdministration(runner, checkout), checkout)
}

export async function verifyManagedCheckoutEvidence(
  runner: GitRepositoryRunner,
  target: {
    readonly canonicalPath: string
    readonly worktreeId: WorktreeId
    readonly registrationGeneration: number
    readonly evidence: ManagedCheckoutEvidence | null | undefined
  },
) {
  const { canonicalPath, worktreeId, registrationGeneration, evidence } = target
  if (
    !evidence ||
    evidence.worktreeId !== worktreeId ||
    evidence.registrationGeneration !== registrationGeneration ||
    evidence.canonicalPath !== canonicalPath
  )
    throw gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH({
      internal: { at: 'verify-target', reason: 'registration', worktreeId },
    })

  const observed = await readManagedCheckout(runner, canonicalPath)
  if (
    !observed ||
    observed.worktreeId !== evidence.worktreeId ||
    observed.repository !== evidence.repository ||
    observed.administration !== evidence.administration ||
    observed.token !== evidence.token
  )
    throw gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH({
      internal: { at: 'verify-target', reason: 'git-administration', worktreeId },
    })
}

async function verifiedMarker(location: Administration, checkout: string) {
  const markerPath = path.join(location.administration, markerName)
  const marker = await readMarker(markerPath)
  if (!marker) return null
  if (
    marker.checkout !== (await checkoutDirectoryIdentity(checkout)) ||
    marker.admin !== (await checkoutDirectoryIdentity(location.administration))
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
