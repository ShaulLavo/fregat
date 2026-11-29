import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { GitAutoPullState } from '@workspace/contracts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runGit } from '../../testing/git'
import { createWorkspacePaths } from '../../fs/path'
import { withGitRepositoryLane } from '../repository-lane'
import { autoPullEnabled } from '../auto-pull'
import { GitService } from '../service'
import { runProcess } from '../utils/process'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

/** A bare remote, a checkout of it on `main`, and a second clone that pushes new commits. */
async function fixture({ enabled = true, blobless = false } = {}) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'platform-auto-pull-')))
  roots.push(base)
  const remote = path.join(base, 'remote.git')
  const upstream = path.join(base, 'upstream')
  const checkout = path.join(base, 'checkout')
  await runGit(base, ['init', '--bare', '-b', 'main', remote])
  await runGit(base, ['clone', '--quiet', remote, upstream])
  await identity(upstream)
  await commitFile(upstream, 'tracked.txt', 'one\n')
  await runGit(upstream, ['push', '--quiet', 'origin', 'main'])
  if (blobless) await runGit(remote, ['config', 'uploadpack.allowFilter', 'true'])
  const cloneOptions = blobless ? ['--no-local', '--filter=blob:none'] : []
  await runGit(base, ['clone', '--quiet'].concat(cloneOptions, [remote, checkout]))
  await identity(checkout)
  const revisions: string[] = []
  const git = new GitService(createWorkspacePaths(base), {
    autoPullPolicy: async () => enabled,
    onAutoPullSettled: (root) => revisions.push(root),
  })
  const advance = async (fetch = true) => {
    await commitFile(upstream, 'tracked.txt', `${Date.now()}\n`)
    await runGit(upstream, ['push', '--quiet', 'origin', 'main'])
    if (fetch) await runGit(checkout, ['fetch', '--quiet', 'origin'])
  }
  const head = async () => (await runGit(checkout, ['rev-parse', 'HEAD'])).stdout.trimEnd()
  const read = async () => (await git.status('checkout', true)).autoPull
  const maintain = (signal?: AbortSignal) => git.maintainAutoPull(checkout, signal)
  return { checkout, remote, upstream, git, advance, head, read, maintain, revisions }
}

async function identity(root: string) {
  await runGit(root, ['config', 'user.email', 'test@example.com'])
  await runGit(root, ['config', 'user.name', 'Test User'])
}

async function commitFile(root: string, name: string, text: string) {
  await writeFile(path.join(root, name), text)
  await runGit(root, ['add', name])
  await runGit(root, ['commit', '--quiet', '-m', `edit ${name}`])
}

async function holdRef(root: string, ref: string) {
  await runGit(root, ['config', 'core.filesRefLockTimeout', '-1'])
  const lock = path.join(root, '.git', `${ref}.lock`)
  await writeFile(lock, 'owned by an external Git writer\n', { flag: 'wx' })
  return lock
}

async function checkoutState(root: string) {
  const [head, index, worktree] = await Promise.all([
    runGit(root, ['rev-parse', 'HEAD']),
    runGit(root, ['ls-files', '--stage']),
    readFile(path.join(root, 'tracked.txt'), 'utf8'),
  ])
  return { head: head.stdout, index: index.stdout, worktree }
}

async function blockingHook(root: string, name: string, guard = '', directory = '.git/hooks') {
  await writeFile(
    path.join(root, directory, name),
    `#!/bin/sh\n${guard}\ntouch .git/fixture-hook-entered\nwhile [ ! -f .git/fixture-hook-release ]; do sleep .05; done\n`,
    { mode: 0o755 },
  )
  return {
    entered: () => Bun.file(path.join(root, '.git/fixture-hook-entered')).exists(),
    release: () => writeFile(path.join(root, '.git/fixture-hook-release'), ''),
  }
}

const skipped = (reason: string, defaultBranch: string | null = 'main'): GitAutoPullState =>
  ({ state: 'skipped', reason, defaultBranch }) as GitAutoPullState

describe('automatic default-branch pull', () => {
  it('never queues a fast-forward from concurrent status reads', async () => {
    const repo = await fixture()
    await repo.advance()
    const before = await repo.head()
    const states = await Promise.all(Array.from({ length: 4 }, () => repo.read()))
    expect(states).toEqual(Array.from({ length: 4 }, () => ({ state: 'waiting' })))
    expect(await repo.head()).toBe(before)
  })

  it('fetches and fast-forwards an unobserved default-branch checkout', async () => {
    const repo = await fixture()
    await runGit(repo.checkout, ['config', 'remote.origin.promisor', 'false'])
    await runGit(repo.checkout, ['config', 'merge.verifySignatures', 'false'])
    await repo.advance(false)
    const target = (await runGit(repo.upstream, ['rev-parse', 'HEAD'])).stdout.trimEnd()
    await repo.maintain()
    expect(await repo.head()).toBe(target)
    expect(await repo.read()).toEqual({ state: 'current' })
    expect(repo.revisions).toEqual(['checkout'])
  })

  it('leaves the shared fetch slot for a linked default checkout after a feature checkout', async () => {
    const repo = await fixture()
    const linked = path.join(path.dirname(repo.checkout), 'linked-main')
    await runGit(repo.checkout, ['checkout', '-b', 'feature', '--track', 'origin/main'])
    await runGit(repo.checkout, ['worktree', 'add', linked, 'main'])
    const original = await repo.head()
    await repo.advance(false)

    await repo.maintain()
    await repo.git.maintainAutoPull(linked)

    const target = await runGit(repo.upstream, ['rev-parse', 'HEAD'])
    expect((await runGit(linked, ['rev-parse', 'HEAD', 'origin/main'])).stdout).toBe(
      target.stdout.repeat(2),
    )
    expect(await repo.head()).toBe(original)
    expect(repo.revisions).toEqual(['linked-main'])
  })

  it('protects untracked files even when Git status hides them', async () => {
    const repo = await fixture()
    await repo.advance()
    await runGit(repo.checkout, ['config', 'status.showUntrackedFiles', 'no'])
    await writeFile(path.join(repo.checkout, 'new.txt'), 'local file\n')
    const before = await repo.head()
    await repo.maintain()
    expect(await repo.head()).toBe(before)
    expect(await repo.read()).toEqual(skipped('changes'))
  })

  it('preserves an ignored file when the upstream starts tracking the same path', async () => {
    const repo = await fixture()
    const local = path.join(repo.checkout, 'local.env')
    await writeFile(path.join(repo.checkout, '.git/info/exclude'), 'local.env\n')
    await writeFile(local, 'LOCAL=1\n')
    await commitFile(repo.upstream, 'local.env', 'LOCAL=0\n')
    await runGit(repo.upstream, ['push', '--quiet', 'origin', 'main'])
    const before = await repo.head()
    await repo.maintain()
    expect(await readFile(local, 'utf8')).toBe('LOCAL=1\n')
    expect(await repo.head()).toBe(before)
    expect(repo.revisions).toEqual(['checkout'])
  })

  it('cancels a stalled maintenance fetch without waiting for the remote', async () => {
    const repo = await fixture()
    const reply = Promise.withResolvers<Response>()
    let entered = false
    let finished = false
    const remote = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => {
        entered = true
        return reply.promise
      },
    })
    const controller = new AbortController()
    let maintenance: Promise<void> | undefined
    try {
      await runGit(repo.checkout, ['remote', 'set-url', 'origin', remote.url.href])
      maintenance = repo.maintain(controller.signal).then(() => {
        finished = true
      })
      await expect.poll(() => entered, { timeout: 3_000 }).toBe(true)
      controller.abort()
      await expect.poll(() => finished, { timeout: 3_000 }).toBe(true)
      await maintenance
    } finally {
      controller.abort()
      reply.resolve(new Response(null, { status: 503 }))
      await remote.stop(true)
      await maintenance
    }
  })

  it('reports a held tracking ref while Git is configured to wait indefinitely', async () => {
    const repo = await fixture()
    const before = await checkoutState(repo.checkout)
    await repo.advance(false)
    const ref = 'refs/remotes/origin/main'
    const lock = await holdRef(repo.checkout, ref)
    let finished = false
    const maintenance = repo.maintain().then(() => (finished = true))
    try {
      await expect.poll(() => finished, { timeout: 3_000 }).toBe(true)
      expect((await repo.git.status('checkout')).autoPull).toMatchObject({
        state: 'failed',
        message: expect.stringContaining(`cannot lock ref '${ref}'`),
      })
      expect(repo.revisions).toEqual(['checkout'])
      expect((await runGit(repo.checkout, ['rev-parse', ref])).stdout).toBe(before.head)
      expect(await readFile(lock, 'utf8')).toBe('owned by an external Git writer\n')
      expect(await checkoutState(repo.checkout)).toEqual(before)
    } finally {
      await rm(lock)
      await maintenance
    }
    expect((await runGit(repo.checkout, ['rev-parse', ref])).stdout).toBe(before.head)
    expect(
      (await runGit(repo.checkout, ['config', '--get', 'core.filesRefLockTimeout'])).stdout.trim(),
    ).toBe('-1')
    await runGit(repo.checkout, ['fetch', '--quiet', 'origin'])
    expect((await runGit(repo.checkout, ['rev-parse', ref])).stdout).not.toBe(before.head)
  }, 10_000)

  it('reports a held branch ref and preserves the failed native fast-forward outcome', async () => {
    const repo = await fixture()
    const base = path.dirname(repo.checkout)
    const control = path.join(base, 'native-control')
    await runGit(base, ['clone', '--quiet', repo.remote, control])
    await repo.advance()
    await runGit(control, ['fetch', '--quiet', 'origin'])
    const original = await repo.head()
    const ref = 'refs/heads/main'
    const controlLock = await holdRef(control, ref)
    try {
      const native = await runGit(
        control,
        [
          '-c',
          'core.filesRefLockTimeout=0',
          'merge',
          '--ff-only',
          '--no-overwrite-ignore',
          'origin/main',
        ],
        { allowFailure: true },
      )
      expect(native.exitCode).not.toBe(0)
      expect(native.stderr).toContain('cannot lock ref')
    } finally {
      await rm(controlLock)
    }
    const lock = await holdRef(repo.checkout, ref)
    expect(await repo.read()).toEqual({ state: 'waiting' })
    let finished = false
    const maintenance = repo.maintain().then(() => (finished = true))
    try {
      await expect.poll(() => finished, { timeout: 3_000 }).toBe(true)
      expect(await readFile(lock, 'utf8')).toBe('owned by an external Git writer\n')
      expect(await checkoutState(repo.checkout)).toEqual(await checkoutState(control))
      const status = await repo.git.status('checkout')
      expect(status.autoPull).toMatchObject({
        state: 'failed',
        message: expect.stringContaining('cannot lock ref'),
      })
      expect(status.files).toMatchObject([
        { path: 'checkout/tracked.txt', index: 'modified', worktree: 'unmodified' },
      ])
      expect(repo.revisions).toEqual(['checkout'])
    } finally {
      await rm(lock)
      await maintenance
    }
    expect(await repo.head()).toBe(original)
  }, 10_000)

  it.for(['tracking-ref', 'fast-forward'] as const)(
    'settles a cancelled protected %s while the external ref lock is still held',
    async (autoPullWrite) => {
      const repo = await fixture()
      await repo.advance()
      const old = (await repo.head()).trim()
      const target = (await runGit(repo.checkout, ['rev-parse', 'origin/main'])).stdout.trim()
      const tracking = autoPullWrite === 'tracking-ref'
      const ref = tracking ? 'refs/remotes/origin/held' : 'refs/heads/main'
      if (tracking) await runGit(repo.checkout, ['update-ref', ref, old])
      const args = tracking ? ['update-ref', ref, target, old] : ['merge', '--ff-only', target]
      const lock = await holdRef(repo.checkout, ref)
      const controller = new AbortController()
      const reason = Symbol('fixture cancelled')
      let settled: unknown
      const task = runProcess({
        args,
        cwd: repo.checkout,
        signal: controller.signal,
        autoPullWrite,
      }).then(
        () => {
          settled = 'completed'
        },
        (error: unknown) => {
          settled = error
        },
      )
      try {
        controller.abort(reason)
        await expect.poll(() => settled, { timeout: 3_000 }).toBe(reason)
        expect(await readFile(lock, 'utf8')).toBe('owned by an external Git writer\n')
        expect((await runGit(repo.checkout, ['rev-parse', ref])).stdout.trim()).toBe(old)
      } finally {
        await rm(lock)
        await task
      }
      expect((await runGit(repo.checkout, ['rev-parse', ref])).stdout.trim()).toBe(old)
    },
  )

  it('pauses a blobless checkout before a missing object can stall Git under the index lock', async () => {
    const repo = await fixture({ blobless: true })
    await repo.advance()
    const original = await repo.head()
    const target = (await runGit(repo.checkout, ['rev-parse', 'origin/main'])).stdout.trimEnd()
    const objects = await runGit(repo.checkout, [
      'rev-list',
      '--objects',
      '--missing=print',
      'HEAD..origin/main',
    ])
    expect(objects.stdout).toMatch(/^\?[0-9a-f]+$/m)

    const serverReply = Promise.withResolvers<Response>()
    let requested = false
    const remote = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => {
        requested = true
        return serverReply.promise
      },
    })
    const controller = new AbortController()
    let maintenance: Promise<void> | undefined
    let finished = false
    const index = path.join(repo.checkout, '.git/index')
    const originalIndex = await readFile(index)
    try {
      await runGit(repo.checkout, ['remote', 'set-url', 'origin', remote.url.href])
      maintenance = repo.maintain(controller.signal).then(() => {
        finished = true
      })
      await expect.poll(() => requested || finished, { timeout: 3_000 }).toBe(true)
      controller.abort()
      await expect.poll(() => finished, { timeout: 3_000 }).toBe(true)
      expect(requested).toBe(false)
      expect(await repo.head()).toBe(original)
      expect(await readFile(index)).toEqual(originalIndex)
      expect(await Bun.file(`${index}.lock`).exists()).toBe(false)
      expect(await readFile(path.join(repo.checkout, 'tracked.txt'), 'utf8')).toBe('one\n')
    } finally {
      controller.abort()
      serverReply.resolve(new Response(null, { status: 503 }))
      await remote.stop(true)
      await maintenance
      await runGit(repo.checkout, ['remote', 'set-url', 'origin', repo.remote])
    }
    expect(await repo.head()).toBe(original)
    expect(await Bun.file(`${index}.lock`).exists()).toBe(false)
    expect(await repo.read()).toEqual(skipped('partial-clone'))
    await runGit(repo.checkout, ['merge', '--ff-only', target])
    expect(await repo.head()).toBe(target)
  }, 10_000)

  it.for([
    ['merge.verifySignatures', 'true'],
    ['branch.main.mergeOptions', '--verify-signatures'],
  ] as const)(
    'pauses checkout when %s requires an SSH signature verifier',
    { timeout: 10_000 },
    async ([setting, value], { skip }) => {
      if (!Bun.which('ssh-keygen')) return skip('ssh-keygen is unavailable')
      const repo = await fixture()
      const key = path.join(repo.upstream, '.git/signing-key')
      const keygen = Bun.spawn(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', key])
      expect(await keygen.exited).toBe(0)
      await runGit(repo.upstream, ['config', 'gpg.format', 'ssh'])
      await runGit(repo.upstream, ['config', 'user.signingKey', key])
      await runGit(repo.upstream, ['config', 'commit.gpgsign', 'true'])
      await repo.advance()

      const signers = path.join(repo.checkout, '.git/allowed-signers')
      await writeFile(signers, `test@example.com ${await readFile(`${key}.pub`, 'utf8')}`)
      const verifier = await blockingHook(repo.checkout, 'fixture-ssh-keygen', '', '.git')
      const program = path.join(repo.checkout, '.git/fixture-ssh-keygen')
      await appendFile(program, 'exec ssh-keygen "$@"\n')
      await runGit(repo.checkout, ['config', 'gpg.ssh.allowedSignersFile', signers])
      await runGit(repo.checkout, ['config', 'gpg.ssh.program', program])
      await runGit(repo.checkout, ['config', setting, value])

      const original = await repo.head()
      const target = (await runGit(repo.checkout, ['rev-parse', 'origin/main'])).stdout.trimEnd()
      const index = path.join(repo.checkout, '.git/index')
      const originalIndex = await readFile(index)
      const controller = new AbortController()
      let finished = false
      const maintenance = repo.maintain(controller.signal).then(() => (finished = true))
      try {
        await expect
          .poll(async () => finished || (await verifier.entered()), { timeout: 3_000 })
          .toBe(true)
        controller.abort()
        await expect.poll(() => finished, { timeout: 3_000 }).toBe(true)
        expect(await verifier.entered()).toBe(false)
        expect(await repo.head()).toBe(original)
        expect(await readFile(index)).toEqual(originalIndex)
        expect(await Bun.file(`${index}.lock`).exists()).toBe(false)
        expect(await repo.read()).toEqual(skipped('merge-policy'))
      } finally {
        controller.abort()
        await verifier.release()
        await maintenance
      }

      expect(await repo.head()).toBe(original)
      expect(await Bun.file(`${index}.lock`).exists()).toBe(false)
      await runGit(repo.checkout, ['merge', '--ff-only', target])
      expect(await verifier.entered()).toBe(true)
      expect(await repo.head()).toBe(target)
    },
  )

  it('leaves a tracking ref and checkout alone when a prepared ref hook could block', async () => {
    const repo = await fixture()
    await repo.advance(false)
    const hook = await blockingHook(
      repo.checkout,
      'reference-transaction',
      '[ "$1" = prepared ] && grep -q "refs/remotes/origin/main$" || exit 0',
    )
    const controller = new AbortController()
    const originalHead = await repo.head()
    let finished = false
    const maintenance = repo.maintain(controller.signal).then(() => (finished = true))
    try {
      await expect.poll(() => finished, { timeout: 3_000 }).toBe(true)
      controller.abort()
      expect(await hook.entered()).toBe(false)
      expect(await repo.head()).toBe(originalHead)
      const tracking = await runGit(repo.checkout, ['rev-parse', 'origin/main'])
      expect(tracking.stdout.trimEnd()).toBe(originalHead)
      expect(
        await Bun.file(path.join(repo.checkout, '.git/refs/remotes/origin/main.lock')).exists(),
      ).toBe(false)
      await hook.release()
      await runGit(repo.checkout, ['fetch', '--quiet', 'origin'])
      expect(await hook.entered()).toBe(true)
    } finally {
      controller.abort()
      await hook.release()
      await maintenance
    }
  })

  it.for(['reference-transaction', 'post-index-change'] as const)(
    'pauses an already-fetched checkout with %s at a relative hooks path',
    async (name) => {
      const repo = await fixture()
      await repo.advance()
      await mkdir(path.join(repo.checkout, '.git/custom-hooks'))
      await runGit(repo.checkout, ['config', 'core.hooksPath', '.git/custom-hooks'])
      const guard =
        name === 'reference-transaction'
          ? '[ "$1" = prepared ] && grep -q "refs/heads/main$" || exit 0'
          : ''
      const hook = await blockingHook(repo.checkout, name, guard, '.git/custom-hooks')
      const original = await repo.head()
      const controller = new AbortController()
      let finished = false
      const maintenance = repo.maintain(controller.signal).then(() => (finished = true))
      try {
        await expect.poll(() => finished, { timeout: 3_000 }).toBe(true)
        controller.abort()
        expect(await hook.entered()).toBe(false)
        expect(await repo.head()).toBe(original)
        expect(await readFile(path.join(repo.checkout, 'tracked.txt'), 'utf8')).toBe('one\n')
        expect(
          (await runGit(repo.checkout, ['--no-optional-locks', 'status', '--porcelain'])).stdout,
        ).toBe('')
        expect(await repo.read()).toEqual(skipped('hooks'))
      } finally {
        controller.abort()
        await hook.release()
        await maintenance
      }
    },
  )

  it('stops waiting for post-merge after the checkout update is committed', async () => {
    const repo = await fixture()
    await repo.advance()
    const hook = await blockingHook(repo.checkout, 'post-merge')
    const controller = new AbortController()
    const target = await runGit(repo.upstream, ['rev-parse', 'HEAD'])
    let finished = false
    const maintenance = repo.maintain(controller.signal).then(() => {
      finished = true
    })
    try {
      await expect.poll(hook.entered, { timeout: 5_000 }).toBe(true)
      expect(await repo.head()).toBe(target.stdout.trimEnd())
      controller.abort()
      await expect.poll(() => finished, { timeout: 5_000 }).toBe(true)
      expect(await repo.head()).toBe(target.stdout.trimEnd())
      expect((await runGit(repo.checkout, ['status', '--porcelain'])).stdout).toBe('')
      expect(await Bun.file(path.join(repo.checkout, '.git/index.lock')).exists()).toBe(false)
      expect(await Bun.file(path.join(repo.checkout, '.git/refs/heads/main.lock')).exists()).toBe(
        false,
      )
    } finally {
      controller.abort()
      await hook.release()
      await maintenance
    }
  })

  it.for(['smudge', 'process'] as const)(
    'pauses before a target checkout can block in its %s filter',
    async (kind) => {
      const repo = await fixture()
      await commitFile(repo.upstream, 'zzz.txt', 'new file\n')
      await commitFile(repo.upstream, '.gitattributes', 'zzz.txt filter=fixture\n')
      await repo.advance()
      const entered = path.join(repo.checkout, '.git/filter-entered')
      const release = path.join(repo.checkout, '.git/filter-release')
      await writeFile(
        path.join(repo.checkout, '.git/filter.sh'),
        'touch .git/filter-entered\nwhile [ ! -f .git/filter-release ]; do sleep .05; done\n' +
          (kind === 'smudge' ? 'sed "s/^/filtered /"\n' : 'exit 1\n'),
      )
      await runGit(repo.checkout, ['config', `filter.fixture.${kind}`, 'sh .git/filter.sh'])
      const originalHead = await repo.head()
      const index = path.join(repo.checkout, '.git/index')
      const originalIndex = await readFile(index)
      const controller = new AbortController()
      let finished = false
      const maintenance = repo.maintain(controller.signal).then(() => (finished = true))
      try {
        await expect
          .poll(async () => finished || (await Bun.file(entered).exists()), { timeout: 3_000 })
          .toBe(true)
        controller.abort()
        await expect.poll(() => finished, { timeout: 3_000 }).toBe(true)
        expect(await Bun.file(release).exists()).toBe(false)
        expect(await Bun.file(entered).exists()).toBe(false)
        expect(await repo.head()).toBe(originalHead)
        expect(await readFile(index)).toEqual(originalIndex)
        expect(await Bun.file(`${index}.lock`).exists()).toBe(false)
        expect(await readFile(path.join(repo.checkout, 'tracked.txt'), 'utf8')).toBe('one\n')
        expect(await Bun.file(path.join(repo.checkout, 'zzz.txt')).exists()).toBe(false)
        expect(await repo.read()).toEqual(skipped('filters'))
      } finally {
        controller.abort()
        await writeFile(release, '')
        await maintenance
      }

      if (kind !== 'smudge') return
      await runGit(repo.checkout, ['merge', '--ff-only', 'origin/main'])
      expect(await Bun.file(entered).exists()).toBe(true)
      expect(await readFile(path.join(repo.checkout, 'zzz.txt'), 'utf8')).toBe(
        'filtered new file\n',
      )
    },
  )

  it('fast-forwards past an unchanged path that has a smudge filter', async () => {
    const repo = await fixture()
    await commitFile(repo.upstream, 'filtered.txt', 'unchanged\n')
    await commitFile(repo.upstream, '.gitattributes', 'filtered.txt filter=fixture\n')
    await repo.advance()
    await runGit(repo.checkout, ['merge', '--ff-only', 'origin/main'])
    await runGit(repo.checkout, [
      'config',
      'filter.fixture.smudge',
      'touch .git/filter-entered; cat',
    ])
    await repo.advance()

    await repo.maintain()

    expect(await repo.head()).toBe(
      (await runGit(repo.upstream, ['rev-parse', 'HEAD'])).stdout.trim(),
    )
    expect(await Bun.file(path.join(repo.checkout, '.git/filter-entered')).exists()).toBe(false)
  })

  it('pauses when checkout can fall back to ignored local attributes', async () => {
    const repo = await fixture()
    await mkdir(path.join(repo.checkout, 'assets'))
    await mkdir(path.join(repo.upstream, 'assets'))
    await writeFile(path.join(repo.checkout, '.git/info/exclude'), 'assets/.gitattributes\n')
    await writeFile(path.join(repo.checkout, 'assets/.gitattributes'), '*.txt filter=fixture\n')
    await runGit(repo.checkout, [
      'config',
      'filter.fixture.smudge',
      'touch .git/filter-entered; cat',
    ])
    await commitFile(repo.upstream, '.gitattributes', 'tracked.txt text\n')
    await commitFile(repo.upstream, 'assets/incoming.txt', 'new file\n')
    await repo.advance()
    const originalHead = await repo.head()

    await repo.maintain()

    expect(await repo.head()).toBe(originalHead)
    expect(await repo.read()).toEqual(skipped('filters'))
    expect(await Bun.file(path.join(repo.checkout, '.git/filter-entered')).exists()).toBe(false)
  })

  it('status polling never writes the index while repository mutations may run', async () => {
    const repo = await fixture({ enabled: false })
    const index = path.join(repo.checkout, '.git', 'index')
    const before = await readFile(index)
    const changedStat = new Date(Date.now() + 60_000)
    await utimes(path.join(repo.checkout, 'tracked.txt'), changedStat, changedStat)

    expect(await repo.read()).toBeNull()

    expect(await readFile(index)).toEqual(before)
  })

  it('reports null and never pulls when the policy is off', async () => {
    const repo = await fixture({ enabled: false })
    await repo.advance()
    const before = await repo.head()
    expect(await repo.read()).toBeNull()
    await repo.maintain()
    expect(await repo.head()).toBe(before)
  })

  it.for([
    [
      'a modified file',
      'changes',
      (root: string) => writeFile(path.join(root, 'tracked.txt'), 'edit\n'),
    ],
    [
      'an untracked file',
      'changes',
      (root: string) => writeFile(path.join(root, 'new.txt'), 'new\n'),
    ],
  ] as const)('skips a checkout with %s', async ([, reason, dirty]) => {
    const repo = await fixture()
    await repo.advance()
    await dirty(repo.checkout)
    const before = await repo.head()
    expect(await repo.read()).toEqual(skipped(reason))
    await repo.maintain()
    expect(await repo.head()).toBe(before)
  })

  it('skips local commits, and a diverged branch, without writing', async () => {
    const repo = await fixture()
    await commitFile(repo.checkout, 'local.txt', 'local\n')
    expect(await repo.read()).toEqual(skipped('ahead'))
    await repo.advance()
    const before = await repo.head()
    expect(await repo.read()).toEqual(skipped('diverged'))
    expect(await repo.head()).toBe(before)
  })

  it('skips a detached HEAD, another branch and a branch with no upstream', async () => {
    const repo = await fixture()
    await repo.advance()
    await runGit(repo.checkout, ['checkout', '--quiet', '--detach'])
    expect(await repo.read()).toEqual(skipped('detached', null))
    await runGit(repo.checkout, ['checkout', '--quiet', '-b', 'feature', '--track', 'origin/main'])
    await runGit(repo.checkout, [
      'branch',
      '--quiet',
      '--set-upstream-to',
      'origin/main',
      'feature',
    ])
    await runGit(repo.checkout, ['push', '--quiet', 'origin', 'HEAD:feature'])
    await runGit(repo.checkout, [
      'branch',
      '--quiet',
      '--set-upstream-to',
      'origin/feature',
      'feature',
    ])
    expect(await repo.read()).toEqual(skipped('other-branch'))
    await runGit(repo.checkout, ['checkout', '--quiet', '-b', 'loose'])
    expect(await repo.read()).toEqual(skipped('no-upstream', null))
  })

  it('rechecks the checkout after an earlier lane owner changes branches', async () => {
    const repo = await fixture()
    await repo.advance()
    const before = await repo.head()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const owner = withGitRepositoryLane(path.join(repo.checkout, '.git'), async () => {
      entered.resolve()
      await release.promise
      await runGit(repo.checkout, ['checkout', '-b', 'feature'])
      await runGit(repo.checkout, ['branch', '--set-upstream-to=origin/main'])
    })
    await entered.promise
    const maintenance = repo.maintain()
    try {
      await vi.waitFor(async () => expect(await repo.read()).toEqual({ state: 'pulling' }))
    } finally {
      release.resolve()
      await owner
      await maintenance
    }
    expect(await repo.head()).toBe(before)
  })

  it('leaves a feature branch tracking the default upstream alone', async () => {
    const repo = await fixture()
    await runGit(repo.checkout, ['checkout', '-b', 'feature'])
    await runGit(repo.checkout, ['branch', '--set-upstream-to=origin/main'])
    await repo.advance()
    const before = await repo.head()
    expect(await repo.read()).toEqual(skipped('other-branch'))
    expect(await repo.head()).toBe(before)
  })

  it('publishes a revision on failure and keeps the checkout unchanged through cooldown', async () => {
    const repo = await fixture()
    await repo.advance()
    const before = await repo.head()
    const lock = path.join(repo.checkout, '.git', 'index.lock')
    await writeFile(lock, '')
    expect(await repo.read()).toEqual({ state: 'waiting' })
    await repo.maintain()
    const failed = (await repo.git.status('checkout')).autoPull
    expect(failed?.state).toBe('failed')
    expect(repo.revisions).toEqual(['checkout'])
    await rm(lock)
    await repo.maintain()
    expect((await repo.read())?.state).toBe('failed')
    expect(repo.revisions).toEqual(['checkout'])
    expect(await repo.head()).toBe(before)
    expect((await runGit(repo.checkout, ['status', '--porcelain'])).stdout.trimEnd()).toBe('')
  })
})

describe('auto pull policy', () => {
  const settings = (values: Record<string, unknown>) =>
    ({
      snapshot: () => ({ values: { 'git.autoPull': false, 'git.projectAutoPull': {}, ...values } }),
    }) as unknown as Parameters<typeof autoPullEnabled>[0]

  it('lets the project override win and never resolves a project when nothing is on', async () => {
    let lookups = 0
    const project = async () => {
      lookups += 1
      return 'project-a'
    }
    expect(await autoPullEnabled(settings({}), project)).toBe(false)
    expect(lookups).toBe(0)
    expect(
      await autoPullEnabled(settings({ 'git.projectAutoPull': { 'project-a': true } }), project),
    ).toBe(true)
    expect(
      await autoPullEnabled(
        settings({ 'git.autoPull': true, 'git.projectAutoPull': { 'project-a': false } }),
        project,
      ),
    ).toBe(false)
    expect(await autoPullEnabled(settings({ 'git.autoPull': true }), async () => null)).toBe(false)
  })
})
