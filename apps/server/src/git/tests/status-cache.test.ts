import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createWorkspacePaths } from '../../fs/path'
import { FileChangeHub } from '../../fs/watch/service'
import { GitService } from '../service'
import { runGit } from '../../testing/git'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('git status cache', () => {
  it('serves repeat reads from the window and re-reads once the ttl elapses', async () => {
    const root = await fixtureRepo()
    const clock = manualClock()
    const service = new GitService(createWorkspacePaths(root), {
      now: clock.now,
      statusCacheTtlMs: 1_000,
    })

    expect((await service.status('')).files).toHaveLength(0)

    // Written behind the service's back: only a cache can hide it.
    await writeFile(path.join(root, 'untracked.txt'), 'two\n')
    expect((await service.status('')).files).toHaveLength(0)

    clock.advance(1_000)
    expect((await service.status('')).files.map((file) => file.path)).toEqual(['untracked.txt'])
  })

  it('drops the window as soon as a mutation runs through the service', async () => {
    const root = await fixtureRepo()
    const clock = manualClock()
    const service = new GitService(createWorkspacePaths(root), {
      now: clock.now,
      statusCacheTtlMs: 60_000,
    })

    await writeFile(path.join(root, 'untracked.txt'), 'two\n')
    expect((await service.status('')).files.map((file) => file.status)).toEqual(['untracked'])

    const staged = await service.stage({ paths: ['untracked.txt'] })

    expect(staged.files.map((file) => file.status)).toEqual(['added'])
    expect((await service.status('')).files.map((file) => file.status)).toEqual(['added'])
  })

  it.runIf(process.platform === 'linux')(
    'drops the window before broadcasting a Git revision',
    async () => {
      const root = await fixtureRepo()
      const paths = createWorkspacePaths(root)
      const service = new GitService(paths, { now: () => 1_000 })
      const hub = new FileChangeHub(paths, {
        enabled: true,
        onGitRevision: (checkout) => service.invalidateStatus(checkout),
      })
      const abort = new AbortController()
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(5_000)])
      const stream = hub.stream([''], signal, { git: true })
      try {
        expect((await stream.next()).value).toMatchObject({ type: 'ready' })
        const before = (await service.status()).repository?.commit
        await runGit(root, ['commit', '--allow-empty', '-m', 'external'])
        const { stdout } = await runGit(root, ['rev-parse', 'HEAD'])
        expect((await stream.next()).value).toMatchObject({ type: 'git', path: '' })
        expect(before).not.toBe(stdout.trimEnd())
        expect((await service.status()).repository?.commit).toBe(stdout.trimEnd())
      } finally {
        abort.abort()
        await stream.return(undefined)
        await hub.close()
      }
    },
  )

  it('keeps a separate window per pathspec so a scoped read cannot answer a root read', async () => {
    const root = await fixtureRepo()
    const clock = manualClock()
    const service = new GitService(createWorkspacePaths(root), {
      now: clock.now,
      statusCacheTtlMs: 60_000,
    })
    await mkdir(path.join(root, 'nested'), { recursive: true })
    await writeFile(path.join(root, 'nested', 'inside.txt'), 'two\n')
    await writeFile(path.join(root, 'outside.txt'), 'three\n')

    expect((await service.status('nested')).files.map((file) => file.path)).toEqual([
      'nested/inside.txt',
    ])
    expect((await service.status('')).files.map((file) => file.path)).toEqual([
      'nested/inside.txt',
      'outside.txt',
    ])
  })

  it('fresh status replaces a cached missing repository for subsequent ordinary reads', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'platform-git-cache-'))
    roots.push(root)
    const service = new GitService(createWorkspacePaths(root), {
      repositoryCacheTtlMs: 60_000,
    })
    expect((await service.status('')).repository).toBeNull()
    await runGit(root, ['init', '-b', 'main'])
    await writeFile(path.join(root, 'new.txt'), 'new repository\n')
    expect((await service.status('')).repository).toBeNull()
    const fresh = await service.status('', true)
    expect(fresh.repository).not.toBeNull()
    expect(fresh.files.map((file) => file.path)).toEqual(['new.txt'])
    expect(await service.status('')).toEqual(fresh)
  })

  it('fresh status replaces a cached repository after its metadata is removed', async () => {
    const root = await fixtureRepo()
    const service = new GitService(createWorkspacePaths(root), {
      repositoryCacheTtlMs: 60_000,
      statusCacheTtlMs: 60_000,
    })
    expect((await service.status('')).repository).not.toBeNull()
    await rm(path.join(root, '.git'), { recursive: true, force: true })
    expect((await service.status('')).repository).not.toBeNull()
    expect(await service.status('', true)).toEqual({
      repository: null,
      files: [],
      uninitializedSubmodules: 0,
      autoPull: null,
    })
    expect(await service.status('')).toEqual({
      repository: null,
      files: [],
      uninitializedSubmodules: 0,
      autoPull: null,
    })
  })

  it('answers a non-repository path from the negative window without re-running git', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'platform-git-cache-'))
    roots.push(root)
    const clock = manualClock()
    const service = new GitService(createWorkspacePaths(root), {
      now: clock.now,
      repositoryCacheTtlMs: 60_000,
    })

    expect(await service.status('')).toEqual({
      repository: null,
      files: [],
      uninitializedSubmodules: 0,
      autoPull: null,
    })
    expect(await service.status('')).toEqual({
      repository: null,
      files: [],
      uninitializedSubmodules: 0,
      autoPull: null,
    })
  })
})

async function fixtureRepo() {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-git-cache-'))
  roots.push(root)
  await runGit(root, ['init', '-b', 'main'])
  await writeFile(path.join(root, 'tracked.txt'), 'one\n')
  await runGit(root, ['add', 'tracked.txt'])
  await runGit(root, ['commit', '-m', 'initial'])
  return root
}

function manualClock() {
  let current = 1_000

  return {
    advance: (ms: number) => {
      current += ms
    },
    now: () => current,
  }
}
