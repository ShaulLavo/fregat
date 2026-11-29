import path from 'node:path'
import type { GitCommandResult } from './types'

type ReadGit = (
  args: readonly string[],
  options?: { allowFailure?: boolean; input?: string },
) => Promise<GitCommandResult>

export async function checkoutNeedsFilters(read: ReadGit, target: string) {
  const config = await read(
    ['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process)$'],
    { allowFailure: true },
  )
  if (config.exitCode === 1) return false
  if (config.exitCode !== 0) return true
  const clean = new Set<string>()
  const smudge = new Set<string>()
  for (const key of config.stdout.split('\0')) {
    if (!key) continue
    const separator = key.lastIndexOf('.')
    const driver = key.slice('filter.'.length, separator)
    const kind = key.slice(separator + 1)
    if (kind !== 'smudge') clean.add(driver)
    if (kind !== 'clean') smudge.add(driver)
  }

  // Git can recheck any tracked file when it refreshes the index before a merge.
  if (clean.size > 0 && (await trackedFilesNeedClean(read, clean))) return true
  if (smudge.size === 0) return false

  const changes = await read([
    'diff-tree',
    '--no-commit-id',
    '--no-renames',
    '--name-status',
    '-r',
    '-z',
    'HEAD',
    target,
  ])
  if (changes.stdout.includes('\uFFFD')) return true
  const records = changes.stdout.split('\0')
  const destinations: string[] = []
  let attributesChanged = false
  for (let i = 0; i + 1 < records.length; i += 2) {
    const file = records[i + 1]
    if (!file) return true
    attributesChanged ||= path.posix.basename(file) === '.gitattributes'
    if (records[i] !== 'D') destinations.push(file)
  }
  if (destinations.length === 0) return false

  const incoming = await readFilters(read, destinations, target)
  // Older Git can use current attributes when the target leaves those files intact.
  if (incoming.exitCode !== 129 && usesDriver(incoming, smudge)) return true
  if (!attributesChanged) return usesDriver(await readFilters(read, destinations), smudge)
  if (incoming.exitCode !== 0) return true

  // Checkout falls back to local attributes when the target lacks an attributes file.
  // Ignored attributes can combine with the target's rules, so leave that checkout to Git manually.
  const ignored = await read([
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-standard',
    '-z',
    '--',
    ':(glob)**/.gitattributes',
  ])
  return ignored.stdout
    .split('\0')
    .filter(Boolean)
    .some((file) => {
      const directory = path.posix.dirname(file)
      return (
        directory === '.' ||
        destinations.some((destination) => destination.startsWith(`${directory}/`))
      )
    })
}

async function trackedFilesNeedClean(read: ReadGit, drivers: ReadonlySet<string>) {
  const tracked = await read(['ls-files', '--stage', '-z'])
  if (tracked.stdout.includes('\uFFFD')) return true
  const paths = tracked.stdout.split('\0').flatMap((entry) => {
    if (!entry.startsWith('100')) return []
    return [entry.slice(entry.indexOf('\t') + 1)]
  })
  return paths.length > 0 && usesDriver(await readFilters(read, paths), drivers)
}

function readFilters(read: ReadGit, paths: readonly string[], target?: string) {
  const args = ['check-attr', '-z', '--stdin', 'filter']
  if (target) args.splice(1, 0, `--source=${target}`)
  return read(args, { input: `${paths.join('\0')}\0`, allowFailure: true })
}

function usesDriver(result: GitCommandResult, drivers: ReadonlySet<string>) {
  if (result.exitCode !== 0) return true
  const fields = result.stdout.split('\0')
  return fields.some((field, index) => index % 3 === 2 && drivers.has(field))
}
