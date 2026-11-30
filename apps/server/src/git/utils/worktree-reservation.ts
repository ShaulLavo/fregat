import { lstat, mkdir, readdir, readFile, realpath, rm, rmdir } from 'node:fs/promises'
import path from 'node:path'
import { worktreeIdSchema } from '@workspace/contracts'
import * as v from 'valibot'
import { writeFileAtomic } from '../../fs/io/atomic-write'
import { fsyncPath } from '../../fs/io/fsync'
import { tryFileLock } from '../../system/file-lock'
import { renameExclusive } from './rename-exclusive'
import { gitWorktreeErrors } from './worktree-errors'
import { maybeStat } from './worktree-paths'
import type { GitProcessLease } from './process'

const claimSchema = v.object({ token: v.pipe(v.string(), v.uuid()), directory: v.string() })
type Claim = v.InferOutput<typeof claimSchema>
export type CheckoutReservation = Claim & { index: string; registrationLock: string }
export type CheckoutLease = GitProcessLease & {
  readonly checkout: string
  reserve: () => Promise<CheckoutReservation>
  releaseReservation: (token: string) => Promise<void>
}

export async function pendingCheckoutPaths(managedRoot: string) {
  const root = path.join(managedRoot, '.reservations')
  const state = await maybeStat(root)
  if (!state) return []
  if (!state.isDirectory() || (await realpath(root)) !== root)
    throw identityChanged('reservation-root')
  const paths: string[] = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const parsed = v.safeParse(worktreeIdSchema, entry.name.slice(0, -5))
    if (parsed.success) paths.push(path.join(managedRoot, parsed.output))
  }
  return paths
}

export async function recordCheckoutRegistration(reservation: CheckoutReservation) {
  await writeFileAtomic(registrationRecord(reservation), reservation.token, {
    durability: 'fsync-all',
  })
}

export async function checkoutRegistrationStarted(reservation: CheckoutReservation) {
  const record = registrationRecord(reservation)
  return (
    (await maybeStat(record))?.isFile() === true &&
    (await readFile(record, 'utf8')) === reservation.token
  )
}

function registrationRecord(reservation: CheckoutReservation) {
  return path.join(
    path.dirname(reservation.index),
    `${reservation.token}.registration.lock.started`,
  )
}

export async function checkoutDirectoryIdentity(directory: string) {
  const entry = await lstat(directory, { bigint: true })
  return entry.isDirectory() ? `${entry.dev}:${entry.ino}:${entry.birthtimeNs}` : null
}

export class CheckoutReservations {
  private readonly checkout: string
  private readonly root: string
  private readonly record: string
  private readonly lockPath: string

  constructor(checkout: string, worktreeId: string) {
    this.checkout = checkout
    this.root = path.join(path.dirname(checkout), '.reservations')
    this.record = path.join(this.root, `${worktreeId}.json`)
    this.lockPath = path.join(this.root, `${worktreeId}.registration.lock`)
  }

  async withLease<T>(action: (lease: CheckoutLease) => Promise<T>) {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    await this.verifyRoot()
    const existing = await maybeStat(this.lockPath)
    if (existing && !existing.isFile()) throw identityChanged('registration-lock')
    const lock = tryFileLock(this.lockPath)
    if (!lock) throw identityChanged('registration-active')
    let unsettledProcesses = 0
    const lease: CheckoutLease = {
      checkout: this.checkout,
      fd: lock.fd,
      processStarted() {
        unsettledProcesses += 1
      },
      processSettled(settlement) {
        if (settlement.kind === 'exited') unsettledProcesses -= 1
      },
      reserve: () => this.reserve(),
      releaseReservation: (token) => this.release(token),
    }
    let result: T
    let unlocked: boolean
    try {
      result = await action(lease)
    } finally {
      // A naturally exited Git leaves only its helpers holding the inherited descriptor.
      try {
        unlocked = unsettledProcesses !== 0 || lock.unlock()
      } finally {
        lock.release()
      }
    }
    if (!unlocked) throw identityChanged('registration-unlock')
    return result
  }

  private async reserve(): Promise<CheckoutReservation> {
    const held = await this.read()
    const destination = await maybeStat(this.checkout)
    if (destination) {
      if (!held || (await checkoutDirectoryIdentity(this.checkout)) !== held.directory)
        throw identityChanged('checkout-replaced')
      return this.withPaths(held)
    }
    const claim = held && (await maybeStat(this.staged(held.token))) ? held : await this.stage()
    const staging = this.staged(claim.token)
    if (
      (await checkoutDirectoryIdentity(staging)) !== claim.directory ||
      !renameExclusive(staging, this.checkout)
    )
      throw identityChanged('reservation-publication')
    await fsyncPath(path.dirname(this.checkout))
    return this.withPaths(claim)
  }

  async forExistingDirectory() {
    const held = await this.read()
    if (!held || (await checkoutDirectoryIdentity(this.checkout)) !== held.directory) return null
    return this.withPaths(held)
  }

  private async release(token: string) {
    const held = await this.read()
    if (!held || held.token !== token) return
    const reservation = this.withPaths(held)
    const { index } = reservation
    await rm(index, { force: true })
    await rm(`${index}.lock`, { force: true })
    await rm(registrationRecord(reservation), { force: true })
    await rm(this.record)
    // The lease file stays at one inode across reservations and concurrent opens.
  }

  private async read() {
    if (!(await this.verifyRoot())) return null
    const record = await maybeStat(this.record)
    if (!record) return null
    if (!record.isFile()) throw identityChanged('reservation-record')
    return v.parse(claimSchema, JSON.parse(await readFile(this.record, 'utf8')))
  }

  private async verifyRoot() {
    const root = await maybeStat(this.root)
    if (!root) return false
    if (!root.isDirectory() || (await realpath(this.root)) !== this.root)
      throw identityChanged('reservation-root')
    return true
  }

  private async stage(): Promise<Claim> {
    const token = crypto.randomUUID()
    const directoryPath = this.staged(token)
    await mkdir(directoryPath)
    const directory = await checkoutDirectoryIdentity(directoryPath)
    if (!directory) throw identityChanged('reservation-directory')
    const claim = { token, directory }
    try {
      await writeFileAtomic(this.record, JSON.stringify(claim), { durability: 'fsync-all' })
    } catch (error) {
      // A write can throw after publishing the record. Leave its directory for recovery.
      if (!(await maybeStat(this.record))) await rmdir(directoryPath)
      throw error
    }
    return claim
  }

  private staged(token: string) {
    return path.join(this.root, `${token}.directory`)
  }

  private withPaths(claim: Claim): CheckoutReservation {
    return {
      ...claim,
      index: path.join(this.root, `${claim.token}.index`),
      registrationLock: this.lockPath,
    }
  }
}

function identityChanged(reason: string) {
  return gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH({
    internal: { at: 'reserve-checkout', reason },
  })
}
