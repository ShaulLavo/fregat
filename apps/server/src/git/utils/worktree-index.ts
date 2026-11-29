import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { fsyncPath } from '../../fs/fsync'
import type { GitRepositoryRunner } from '../service'
import { renameExclusive } from './rename-exclusive'
import { gitWorktreeErrors } from './worktree-errors'
import { maybeStat } from './worktree-paths'
import type { CheckoutLease } from './worktree-reservation'

export async function finishCheckoutIndex(
  runner: GitRepositoryRunner,
  checkout: string,
  admin: string,
  stagedIndex: string,
  lease: CheckoutLease,
) {
  const index = path.join(admin, 'index')
  const held = await maybeStat(index)
  if (held?.isFile()) return
  if (held) throw indexChanged()
  const staged = await maybeStat(stagedIndex)
  if (!staged) return recoverIndex(runner, checkout, index, path.dirname(stagedIndex), lease)
  if (!staged.isFile()) throw indexChanged()
  await publishIndex(stagedIndex, index)
}

async function recoverIndex(
  runner: GitRepositoryRunner,
  checkout: string,
  index: string,
  root: string,
  lease: CheckoutLease,
) {
  const scratch = await mkdtemp(path.join(root, 'recover-'))
  try {
    const recovered = path.join(scratch, 'index')
    const empty = path.join(scratch, 'checkout')
    const env = { GIT_INDEX_FILE: recovered }
    await mkdir(empty)
    // Git builds the index with the checkout's sparse settings in an empty tree. Only missing
    // files are populated in the reserved checkout, where edits may have happened after the crash.
    await runner.run(
      ['-C', checkout, `--work-tree=${empty}`, 'read-tree', '--reset', '-u', 'HEAD'],
      { env, inheritedFd: lease.fd },
    )
    const missing = await runner.run(['-C', checkout, 'ls-files', '--deleted', '-z'], { env })
    if (missing.stdout)
      await runner.run(['-C', checkout, 'checkout-index', '-z', '--stdin'], {
        env,
        input: missing.stdout,
        inheritedFd: lease.fd,
      })
    await publishIndex(recovered, index)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

async function publishIndex(staged: string, index: string) {
  await fsyncPath(staged)
  if (!renameExclusive(staged, index)) throw indexChanged()
}

function indexChanged() {
  return gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH({
    internal: { at: 'finish-checkout-index', reason: 'index-occupied' },
  })
}
