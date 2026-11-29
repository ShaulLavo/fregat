import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fsyncPath } from '../../fs/fsync'
import type { GitRepositoryRunner } from '../service'
import { maybeStat } from './worktree-paths'
import { changedRegistration } from './worktree-registration-file'
import type { CheckoutLease, CheckoutReservation } from './worktree-reservation'

export async function validateInitialReftable(
  runner: GitRepositoryRunner,
  tables: string,
  contents: string,
  ref: string,
  reservation: CheckoutReservation,
  lease: CheckoutLease,
) {
  const filename = /^(0x[0-9a-f]+-0x[0-9a-f]+-[0-9a-f]+\.ref)\n$/.exec(contents)?.[1]
  if (!filename) throw changedRegistration('unproven-reftable-contents')
  const table = path.join(tables, filename)
  if (!(await maybeStat(table))?.isFile()) throw changedRegistration('unproven-reftable-file')
  const format = (await runner.run(['rev-parse', '--show-object-format'])).stdout.trim()
  const scratch = await mkdtemp(path.join(path.dirname(reservation.index), 'validate-refs-'))
  try {
    const audit = path.join(scratch, 'audit.git')
    await runner.run(
      [
        'init',
        '--bare',
        '--template=',
        '--ref-format=reftable',
        `--object-format=${format}`,
        audit,
      ],
      { inheritedFd: lease.fd },
    )
    await copyFile(table, path.join(audit, 'reftable', filename))
    await writeFile(path.join(audit, 'reftable', 'tables.list'), contents)
    await verifyInitialRef(runner, audit, ref, lease)
    await fsyncPath(table)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

async function verifyInitialRef(
  runner: GitRepositoryRunner,
  audit: string,
  ref: string,
  lease: CheckoutLease,
) {
  await runner.run(['--git-dir', audit, 'refs', 'verify', '--strict'])
  const roots = new Set(await readdir(audit))
  roots.add('packed-refs')
  roots.add('logs')
  // Git omits dangling symrefs from for-each-ref. Materialize the isolated ref store to see them.
  await runner.run(['--git-dir', audit, 'refs', 'migrate', '--ref-format=files'], {
    inheritedFd: lease.fd,
  })
  if (
    (await readFile(path.join(audit, 'HEAD'), 'utf8')) !== `ref: ${ref}\n` ||
    (await readdir(audit)).some((name) => !roots.has(name)) ||
    (await filesIn(path.join(audit, 'refs'))).length > 0 ||
    (await filesIn(path.join(audit, 'logs'))).some((name) => name !== 'HEAD') ||
    (await hasPackedRefs(audit))
  )
    throw changedRegistration('unexpected-reftable-refs')
}

async function filesIn(directory: string) {
  if (!(await maybeStat(directory))) return []
  const entries = await readdir(directory, { withFileTypes: true, recursive: true })
  return entries
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)))
}

async function hasPackedRefs(audit: string) {
  const packed = path.join(audit, 'packed-refs')
  if (!(await maybeStat(packed))) return false
  return (await readFile(packed, 'utf8'))
    .split('\n')
    .some((line) => line.trim() && !line.startsWith('#'))
}
