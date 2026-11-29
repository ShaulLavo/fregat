import path from 'node:path'
import type { GitRepositoryRunner } from '../service'
import { ownsProvisioningLock } from './worktree-identity'
import { maybeStat, worktreeBacklinks, type WorktreeAdministrationLink } from './worktree-paths'
import {
  checkoutDirectoryIdentity,
  CheckoutReservations,
  pendingCheckoutPaths,
  type CheckoutLease,
} from './worktree-reservation'
import {
  changedRegistration,
  registrationFile,
  repairRegistrationFile,
} from './worktree-registration-file'

export async function repairLinksBeforeListing(
  runner: GitRepositoryRunner,
  managedRoot: string,
  held?: CheckoutLease,
) {
  const paths = await pendingCheckoutPaths(managedRoot)
  if (!paths.length) return
  const byPointer = new Map<string, WorktreeAdministrationLink | null>()
  for (const link of await worktreeBacklinks(runner))
    byPointer.set(link.pointer, byPointer.has(link.pointer) ? null : link)
  for (const checkout of paths) {
    const link = byPointer.get(path.join(checkout, '.git'))
    if (!link) continue
    const common = await maybeStat(path.join(link.administration, 'commondir'))
    if (checkout !== held?.checkout && !(common?.isFile() && common.size === 0)) continue
    await repairLinks(runner, checkout, link, held)
  }
}

async function repairLinks(
  runner: GitRepositoryRunner,
  checkout: string,
  link: WorktreeAdministrationLink,
  held?: CheckoutLease,
) {
  if (!(await maybeStat(checkout))?.isDirectory()) return
  const reservations = new CheckoutReservations(checkout, path.basename(checkout))
  const reservation = await reservations.forExistingDirectory()
  if (!reservation || !(await ownsProvisioningLock(link.administration, reservation.token))) return
  const adminIdentity = await checkoutDirectoryIdentity(link.administration)
  const planned = await readLinks(checkout, link)
  if (!planned || !needsRepair(planned)) return
  const repair = async () => {
    const links = (await worktreeBacklinks(runner)).filter(
      (entry) => entry.pointer === path.join(checkout, '.git'),
    )
    const current = await reservations.forExistingDirectory()
    if (
      links.length !== 1 ||
      links[0]?.administration !== link.administration ||
      (await checkoutDirectoryIdentity(link.administration)) !== adminIdentity ||
      current?.token !== reservation.token ||
      !(await ownsProvisioningLock(link.administration, reservation.token))
    )
      throw changedRegistration('link-ownership-changed')
    const fields = await readLinks(checkout, link)
    if (!fields) throw changedRegistration('link-metadata-changed')
    if (fields.pointer.kind !== 'present')
      await repairRegistrationFile(
        fields.pointerPath,
        fields.pointer,
        `gitdir: ${link.administration}\n`,
      )
    if (fields.common.kind !== 'present')
      await repairRegistrationFile(
        fields.commonPath,
        fields.common,
        `${path.relative(link.administration, link.repository)}\n`,
      )
  }
  if (held?.checkout === checkout) await repair()
  else await reservations.withLease(repair)
}

async function readLinks(checkout: string, link: WorktreeAdministrationLink) {
  const pointerPath = path.join(checkout, '.git')
  const commonPath = path.join(link.administration, 'commondir')
  const [pointer, common] = await Promise.all([
    registrationFile(pointerPath),
    registrationFile(commonPath),
  ])
  if (pointer.kind === 'unknown' || common.kind === 'unknown') return null
  if (pointer.kind === 'present') {
    const target = /^gitdir: ([^\n]+)\n?$/.exec(pointer.text)?.[1]
    if (!target || path.resolve(checkout, target) !== link.administration) return null
  }
  if (
    common.kind === 'present' &&
    path.resolve(link.administration, common.text.trim()) !== link.repository
  )
    return null
  return { pointer, pointerPath, common, commonPath }
}

function needsRepair(fields: NonNullable<Awaited<ReturnType<typeof readLinks>>>) {
  return fields.pointer.kind !== 'present' || fields.common.kind !== 'present'
}
