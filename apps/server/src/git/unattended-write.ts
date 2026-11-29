import { nodeErrorCode } from '@workspace/contracts'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import path from 'node:path'
import { checkoutNeedsFilters } from './checkout-filters'
import type { GitCommandResult } from './types'
import type { GitProcessInput } from './utils/process'

export type UnattendedGit = (
  root: string,
  args: readonly string[],
  options?: Pick<GitProcessInput, 'signal' | 'autoPullWrite' | 'input'> & {
    allowFailure?: boolean
  },
) => Promise<GitCommandResult>

type Write = { kind: 'tracking-ref' } | { kind: 'checkout'; branch: string; target?: string }

export const LOCAL_FAST_FORWARD: readonly string[] = [
  '-c',
  'maintenance.auto=false',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'submodule.recurse=false',
  'merge',
  '--ff-only',
  '--no-autostash',
  '--no-squash',
  '--no-stat',
  '--no-overwrite-ignore',
]

// Once a protected write starts, Git must reach completion using local objects and built-in
// operations. Hooks and filters run manually, except post-merge after Git commits the checkout.
export async function unattendedWriteBlock(
  run: UnattendedGit,
  root: string,
  write: Write,
  signal?: AbortSignal,
) {
  const config = await configuredWriteBlock(run, root, write, signal)
  if (config) return config
  if (await hasGitHook(run, root, 'reference-transaction', signal)) return 'hooks'
  if (write.kind === 'tracking-ref') return null
  if (await hasGitHook(run, root, 'post-index-change', signal)) return 'hooks'
  if (!write.target) return null
  const needsFilter = await checkoutNeedsFilters(
    (args, options) => run(root, args, { ...options, signal }),
    write.target,
  )
  return needsFilter ? 'filters' : null
}

async function configuredWriteBlock(
  run: UnattendedGit,
  root: string,
  write: Write,
  signal?: AbortSignal,
) {
  const options = { allowFailure: true, signal }
  const keys = await run(
    root,
    [
      'config',
      '--null',
      '--name-only',
      '--get-regexp',
      '^(extensions\\.partialclone|remote\\..*\\.(partialclonefilter|promisor)|merge\\.verifysignatures|branch\\..*\\.mergeoptions)$',
    ],
    options,
  )
  if (keys.exitCode === 1) return null
  if (keys.exitCode !== 0) return 'merge-policy'

  const names = keys.stdout.split('\0')
  if (await hasPromisorRemote(run, root, names, signal)) return 'partial-clone'
  if (write.kind === 'tracking-ref') return null
  if (names.includes(`branch.${write.branch}.mergeoptions`)) return 'merge-policy'
  if (!names.includes('merge.verifysignatures')) return null
  const verify = await run(
    root,
    ['config', '--type=bool', '--get', 'merge.verifySignatures'],
    options,
  )
  return verify.exitCode === 0 && verify.stdout.trim() === 'false' ? null : 'merge-policy'
}

async function hasPromisorRemote(
  run: UnattendedGit,
  root: string,
  names: readonly string[],
  signal?: AbortSignal,
) {
  if (names.includes('extensions.partialclone')) return true
  if (names.some((key) => key.startsWith('remote.') && key.endsWith('.partialclonefilter')))
    return true
  if (!names.some((key) => key.startsWith('remote.') && key.endsWith('.promisor'))) return false
  const promisors = await run(
    root,
    ['config', '--null', '--type=bool', '--get-regexp', '^remote\\..*\\.promisor$'],
    { allowFailure: true, signal },
  )
  if (promisors.exitCode !== 0) return true
  return promisors.stdout.split('\0').some((record) => record.endsWith('\ntrue'))
}

export async function hasGitHook(
  run: UnattendedGit,
  root: string,
  hook: 'reference-transaction' | 'post-index-change',
  signal?: AbortSignal,
) {
  const options = { allowFailure: true, signal }
  const listed = await run(root, ['hook', 'list', '-z', hook], options)
  if (listed.exitCode === 0) return true
  if (listed.exitCode !== 1 && listed.exitCode !== 129) return true

  // Older Git versions can only discover executable files in the hooks path.
  const legacy = await run(root, ['rev-parse', '--git-path', `hooks/${hook}`], options)
  if (legacy.exitCode !== 0) return true
  return access(path.resolve(root, legacy.stdout.replace(/\r?\n$/, '')), constants.X_OK).then(
    () => true,
    (error: unknown) => !['EACCES', 'ENOENT', 'ENOTDIR'].includes(nodeErrorCode(error) ?? ''),
  )
}
