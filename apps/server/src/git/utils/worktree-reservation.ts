import { lstat, mkdir, readFile, realpath, rm, rmdir } from 'node:fs/promises'
import path from 'node:path'
import * as v from 'valibot'
import { writeFileAtomic } from '../../fs/atomic-write'
import { fsyncPath } from '../../fs/fsync'
import { renameExclusive } from './rename-exclusive'
import { gitWorktreeErrors } from './worktree-errors'
import { maybeStat } from './worktree-paths'

const claimSchema = v.object({ token: v.pipe(v.string(), v.uuid()), directory: v.string() })
type Claim = v.InferOutput<typeof claimSchema>
export type CheckoutReservation = Claim & { index: string }

export async function checkoutDirectoryIdentity(directory: string) {
  const entry = await lstat(directory, { bigint: true })
  return entry.isDirectory() ? `${entry.dev}:${entry.ino}:${entry.birthtimeNs}` : null
}

export class CheckoutReservations {
  private readonly checkout: string
  private readonly root: string
  private readonly record: string

  constructor(checkout: string, worktreeId: string) {
    this.checkout = checkout
    this.root = path.join(path.dirname(checkout), '.reservations')
    this.record = path.join(this.root, `${worktreeId}.json`)
  }

  async reserve(): Promise<CheckoutReservation> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const held = await this.read()
    const destination = await maybeStat(this.checkout)
    if (destination) {
      if (!held || (await checkoutDirectoryIdentity(this.checkout)) !== held.directory)
        throw identityChanged('checkout-replaced')
      return this.withIndex(held)
    }
    const claim = held && (await maybeStat(this.staged(held.token))) ? held : await this.stage()
    const staging = this.staged(claim.token)
    if (
      (await checkoutDirectoryIdentity(staging)) !== claim.directory ||
      !renameExclusive(staging, this.checkout)
    )
      throw identityChanged('reservation-publication')
    await fsyncPath(path.dirname(this.checkout))
    return this.withIndex(claim)
  }

  async forExistingDirectory() {
    const held = await this.read()
    if (!held || (await checkoutDirectoryIdentity(this.checkout)) !== held.directory) return null
    return this.withIndex(held)
  }

  async release(token: string) {
    const held = await this.read()
    if (!held || held.token !== token) return
    const { index } = this.withIndex(held)
    await rm(index, { force: true })
    await rm(`${index}.lock`, { force: true })
    await rm(this.record)
  }

  private async read() {
    const root = await maybeStat(this.root)
    if (!root) return null
    if (!root.isDirectory() || (await realpath(this.root)) !== this.root)
      throw identityChanged('reservation-root')
    const record = await maybeStat(this.record)
    if (!record) return null
    if (!record.isFile()) throw identityChanged('reservation-record')
    return v.parse(claimSchema, JSON.parse(await readFile(this.record, 'utf8')))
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

  private withIndex(claim: Claim): CheckoutReservation {
    return { ...claim, index: path.join(this.root, `${claim.token}.index`) }
  }
}

function identityChanged(reason: string) {
  return gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH({
    internal: { at: 'reserve-checkout', reason },
  })
}
