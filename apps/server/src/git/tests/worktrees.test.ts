import {
  chmod,
  cp,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  gitWorktreeFixture,
  provisionWorktree,
  worktreeA,
  worktreeB,
} from '../../../test/factories/git-worktree'
import { runGit } from '../../testing/git'
import { gitWorktreeCreateBodySchema } from '@workspace/contracts/transport'
import { gitWorktreeErrors } from '../utils/worktree-errors'
import { provisioningLock } from '../utils/worktree-identity'
import { CheckoutReservations, recordCheckoutRegistration } from '../utils/worktree-reservation'
import * as v from 'valibot'

const fixtures: Awaited<ReturnType<typeof gitWorktreeFixture>>[] = []
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.dispose()))
})
async function fixtureRepo() {
  const fixture = await gitWorktreeFixture()
  fixtures.push(fixture)
  return fixture
}

const registrationBoundaries = [
  'admin directory',
  'commondir',
  'empty commondir',
  'absent pointer',
  'empty pointer',
  'HEAD',
  'HEAD.lock',
] as const

function hookSettlement(outcome: 'succeeded' | 'refused' | 'interrupted') {
  if (outcome === 'interrupted')
    return 'case "$(ps -o args= -p "$PPID")" in *"worktree add"*"$PWD"*) kill -KILL "$PPID" ;; *) exit 98 ;; esac'
  return outcome === 'succeeded' ? 'exit 0' : 'exit 1'
}

async function interruptedRegistration(
  fixture: Awaited<ReturnType<typeof fixtureRepo>>,
  boundary: (typeof registrationBoundaries)[number],
) {
  const prepared = await fixture.worktrees.prepareCreate({
    path: fixture.root,
    worktreeId: worktreeA,
  })
  const reservations = new CheckoutReservations(prepared.absolutePath, prepared.worktreeId)
  const reservation = await reservations.withLease((lease) => lease.reserve())
  const admin = path.join(fixture.root, '.git', 'worktrees', worktreeA)
  if (boundary === 'admin directory') {
    await runGit(fixture.root, ['branch', prepared.branch, prepared.baseCommit])
    await mkdir(admin, { recursive: true })
    return { prepared, admin, reservation }
  }
  await runGit(fixture.root, [
    'worktree',
    'add',
    '--no-checkout',
    '--lock',
    '--reason',
    provisioningLock(reservation.token),
    '-b',
    prepared.branch,
    prepared.absolutePath,
    prepared.baseCommit,
  ])
  await unlink(path.join(admin, 'HEAD'))
  await rm(path.join(admin, 'logs'), { recursive: true, force: true })
  if (boundary === 'commondir') {
    await unlink(path.join(admin, 'commondir'))
    await rm(path.join(admin, 'refs'), { recursive: true, force: true })
  }
  if (boundary === 'empty commondir') await writeFile(path.join(admin, 'commondir'), '')
  if (boundary === 'absent pointer') await unlink(path.join(prepared.absolutePath, '.git'))
  if (boundary === 'empty pointer') await writeFile(path.join(prepared.absolutePath, '.git'), '')
  if (boundary === 'HEAD.lock') await writeFile(path.join(admin, 'HEAD.lock'), '')
  return { prepared, admin, reservation }
}

describe('worktree provisioning', () => {
  it.each(registrationBoundaries)(
    'resumes after interruption at %s and allows unrelated creation',
    async (boundary) => {
      const fixture = await fixtureRepo()
      const { prepared, admin, reservation } = await interruptedRegistration(fixture, boundary)
      if (boundary === 'HEAD.lock') await recordCheckoutRegistration(reservation)
      const before = (await stat(prepared.absolutePath)).ino
      const second = await provisionWorktree(fixture, worktreeB)
      expect(await readFile(path.join(second.worktree.absolutePath, 'tracked.txt'), 'utf8')).toBe(
        'one\n',
      )
      await expect(
        fixture.worktrees.previewRemoval({
          path: fixture.root,
          worktreeId: worktreeA,
          worktreePath: prepared.absolutePath,
          registrationGeneration: 0,
          evidence: null,
        }),
      ).rejects.toThrow()
      const edit = 'preserve this checkout edit\n'
      if (boundary !== 'admin directory')
        await writeFile(path.join(prepared.absolutePath, 'tracked.txt'), edit)
      const resumed = await fixture.worktrees.create({ ...prepared, path: fixture.root })
      expect(resumed.worktree).toMatchObject({
        branch: prepared.branch,
        commit: prepared.baseCommit,
        locked: false,
      })
      expect((await stat(prepared.absolutePath)).ino).toBe(before)
      expect((await runGit(prepared.absolutePath, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(
        prepared.baseCommit,
      )
      expect(await readFile(path.join(prepared.absolutePath, 'tracked.txt'), 'utf8')).toBe(
        boundary === 'admin directory' ? 'one\n' : edit,
      )
      if (boundary === 'admin directory') expect(await readdir(admin)).toEqual([])
    },
  )

  it('recovers a reftable checkout interrupted with an empty tables lock', async ({ skip }) => {
    const fixture = await fixtureRepo()
    const migrated = await runGit(fixture.root, ['refs', 'migrate', '--ref-format=reftable'], {
      allowFailure: true,
    })
    if (migrated.exitCode !== 0 && /not a git command|unknown option/.test(migrated.stderr))
      return skip('Git refs migrate is unavailable')
    expect(migrated.exitCode, migrated.stderr).toBe(0)
    const { prepared, admin, reservation } = await interruptedRegistration(fixture, 'HEAD')
    const tables = path.join(admin, 'reftable')
    const lock = path.join(tables, 'tables.list.lock')
    await rm(tables, { recursive: true })
    await mkdir(tables)
    await writeFile(path.join(admin, 'HEAD'), 'ref: refs/heads/.invalid\n')
    await writeFile(lock, '')
    await recordCheckoutRegistration(reservation)
    const resumed = await fixture.worktrees.create({ ...prepared, path: fixture.root })
    expect(resumed.worktree).toMatchObject({
      branch: prepared.branch,
      commit: prepared.baseCommit,
      locked: false,
    })
    await expect(stat(lock)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(['unrecorded', 'nonempty'])('preserves a %s ref lock through retries', async (kind) => {
    const fixture = await fixtureRepo()
    const { prepared, admin, reservation } = await interruptedRegistration(fixture, 'HEAD.lock')
    const lock = path.join(admin, 'HEAD.lock')
    const original = kind === 'nonempty' ? 'independent ref operation\n' : ''
    if (kind === 'nonempty') await recordCheckoutRegistration(reservation)
    await writeFile(lock, original)
    for (const attempt of [1, 2]) {
      await expect(
        fixture.worktrees.create({ ...prepared, path: fixture.root }),
        `retry ${attempt}`,
      ).rejects.toMatchObject({ code: gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH.code })
    }
    expect(await readFile(lock, 'utf8')).toBe(original)
    await expect(stat(path.join(admin, 'HEAD'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('preserves a ref lock while a child still holds the provisioning lease', async () => {
    const fixture = await fixtureRepo()
    const { prepared, admin, reservation } = await interruptedRegistration(fixture, 'HEAD.lock')
    const reservations = new CheckoutReservations(prepared.absolutePath, prepared.worktreeId)
    const child = await reservations.withLease(async (lease) => {
      await recordCheckoutRegistration(reservation)
      const child = Bun.spawn(['sh', '-c', 'read -r ignored'], {
        stdio: ['pipe', 'ignore', 'ignore', lease.fd],
      })
      lease.processStarted()
      return child
    })
    try {
      await expect(
        fixture.worktrees.create({ ...prepared, path: fixture.root }),
      ).rejects.toMatchObject({ code: gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH.code })
      expect(await readFile(path.join(admin, 'HEAD.lock'), 'utf8')).toBe('')
    } finally {
      await child.stdin.end()
      await child.exited
    }
    expect(
      (await fixture.worktrees.create({ ...prepared, path: fixture.root })).worktree.branch,
    ).toBe(prepared.branch)
  })

  it('publishes a recorded HEAD lock containing the intended symref', async () => {
    const fixture = await fixtureRepo()
    const { prepared, admin, reservation } = await interruptedRegistration(fixture, 'HEAD.lock')
    const lock = path.join(admin, 'HEAD.lock')
    await writeFile(lock, `ref: refs/heads/${prepared.branch}\n`)
    await recordCheckoutRegistration(reservation)
    const inode = (await stat(lock)).ino
    const resumed = await fixture.worktrees.create({ ...prepared, path: fixture.root })
    expect(resumed.worktree).toMatchObject({
      branch: prepared.branch,
      commit: prepared.baseCommit,
      locked: false,
    })
    expect((await stat(path.join(admin, 'HEAD'))).ino).toBe(inode)
  })

  it.for(['expected', 'unknown', 'dangling ref'] as const)(
    'handles a populated reftable lock with %s contents',
    async (kind, { skip }) => {
      const fixture = await fixtureRepo()
      const migrated = await runGit(fixture.root, ['refs', 'migrate', '--ref-format=reftable'], {
        allowFailure: true,
      })
      if (migrated.exitCode !== 0 && /not a git command|unknown option/.test(migrated.stderr))
        return skip('Git refs migrate is unavailable')
      expect(migrated.exitCode, migrated.stderr).toBe(0)
      const { prepared, admin, reservation } = await interruptedRegistration(fixture, 'HEAD')
      const tables = path.join(admin, 'reftable', 'tables.list')
      const lock = `${tables}.lock`
      await writeFile(path.join(admin, 'HEAD'), 'ref: refs/heads/.invalid\n')
      if (kind === 'dangling ref') {
        await rm(path.dirname(tables), { recursive: true })
        await mkdir(path.dirname(tables))
        const runner = await fixture.git.repositoryRunner(fixture.root)
        const written = await runner.run(['-C', prepared.absolutePath, 'update-ref', '--stdin'], {
          allowFailure: true,
          input: `symref-create HEAD refs/heads/${prepared.branch}\nsymref-create refs/worktree/independent refs/heads/absent\n`,
        })
        if (written.exitCode !== 0 && written.stderr.includes('unknown command'))
          return skip('Git symref transactions are unavailable')
        expect(written.exitCode, written.stderr).toBe(0)
      }
      await rename(tables, lock)
      await recordCheckoutRegistration(reservation)
      if (kind === 'unknown') await writeFile(lock, 'independent ref data\n')
      if (kind !== 'expected') {
        const contents = await readFile(lock, 'utf8')
        await expect(
          fixture.worktrees.create({ ...prepared, path: fixture.root }),
        ).rejects.toMatchObject({ code: gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH.code })
        expect(await readFile(lock, 'utf8')).toBe(contents)
        return
      }
      const inode = (await stat(lock)).ino
      const resumed = await fixture.worktrees.create({ ...prepared, path: fixture.root })
      expect(resumed.worktree).toMatchObject({
        branch: prepared.branch,
        commit: prepared.baseCommit,
        locked: false,
      })
      expect((await stat(tables)).ino).toBe(inode)
    },
  )

  it('holds publication and reservation cleanup while Git runs its checkout hook', async () => {
    const fixture = await fixtureRepo()
    const prepared = await fixture.worktrees.prepareCreate({
      path: fixture.root,
      worktreeId: worktreeA,
    })
    const reservations = new CheckoutReservations(prepared.absolutePath, prepared.worktreeId)
    const hooks = path.join(fixture.root, '.git', 'blocking-hooks')
    const ready = path.join(hooks, 'ready')
    const exit = path.join(hooks, 'exit')
    await mkdir(hooks)
    await writeFile(
      path.join(hooks, 'post-checkout'),
      '#!/bin/sh\n: > "$FREGAT_HOOK_READY"\nwhile [ ! -e "$FREGAT_HOOK_EXIT" ]; do sleep 0.01; done\n',
      { mode: 0o755 },
    )
    await runGit(fixture.root, ['config', '--local', 'core.hooksPath', hooks])
    const { child, reservation, leaseInode } = await reservations.withLease(async (lease) => {
      const reservation = await lease.reserve()
      await recordCheckoutRegistration(reservation)
      const leaseInode = (await stat(reservation.registrationLock)).ino
      const child = Bun.spawn(
        [
          'git',
          '-C',
          fixture.root,
          'worktree',
          'add',
          '--lock',
          '--reason',
          provisioningLock(reservation.token),
          '-b',
          prepared.branch,
          prepared.absolutePath,
          prepared.baseCommit,
        ],
        {
          env: {
            ...process.env,
            GIT_INDEX_FILE: reservation.index,
            FREGAT_HOOK_READY: ready,
            FREGAT_HOOK_EXIT: exit,
          },
          stdio: ['ignore', 'ignore', 'ignore', lease.fd],
        },
      )
      lease.processStarted()
      return { child, reservation, leaseInode }
    })
    const admin = path.join(fixture.root, '.git', 'worktrees', worktreeA)
    const marker = path.join(admin, 'fregat-checkout.json')
    try {
      await expect.poll(() => Bun.file(ready).exists()).toBe(true)
      expect((await runGit(prepared.absolutePath, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(
        prepared.baseCommit,
      )
      await expect(
        fixture.worktrees.create({ ...prepared, path: fixture.root }),
      ).rejects.toMatchObject({ code: gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH.code })
      await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(path.join(admin, 'locked'), 'utf8')).toContain(
        provisioningLock(reservation.token),
      )
      expect(await reservations.forExistingDirectory()).toEqual(reservation)
    } finally {
      await writeFile(exit, '')
      await child.exited
    }
    expect(child.exitCode).toBe(0)
    const resumed = await fixture.worktrees.create({ ...prepared, path: fixture.root })
    expect(resumed.worktree.locked).toBe(false)
    expect((await stat(reservation.registrationLock)).ino).toBe(leaseInode)
    expect(await reservations.forExistingDirectory()).toBeNull()
  })

  it.for(['succeeded', 'refused', 'interrupted'] as const)(
    'settles the checkout lease when Git %s with a live hook helper',
    async (outcome) => {
      const fixture = await fixtureRepo()
      const prepared = await fixture.worktrees.prepareCreate({
        path: fixture.root,
        worktreeId: worktreeA,
      })
      const hooks = path.join(fixture.root, '.git', 'background-hooks')
      const ready = path.join(hooks, 'ready')
      const exit = path.join(hooks, 'exit')
      const stopped = path.join(hooks, 'stopped')
      await mkdir(hooks)
      await writeFile(
        path.join(hooks, 'post-checkout'),
        [
          '#!/bin/sh',
          'dir=$(dirname "$0")',
          '(',
          '  : > "$dir/ready"',
          '  while [ -d "$dir" ] && [ ! -e "$dir/exit" ]; do sleep 0.01; done',
          '  : > "$dir/stopped"',
          ') </dev/null >/dev/null 2>&1 &',
          hookSettlement(outcome),
          '',
        ].join('\n'),
        { mode: 0o755 },
      )
      await runGit(fixture.root, ['config', '--local', 'core.hooksPath', hooks])
      const input = { ...prepared, path: fixture.root }
      try {
        const created = outcome === 'succeeded' ? await fixture.worktrees.create(input) : null
        if (!created)
          await expect(fixture.worktrees.create(input)).rejects.toMatchObject({
            code: 'GIT_COMMAND_FAILED',
          })
        await expect.poll(() => Bun.file(ready).exists()).toBe(true)
        expect(await Bun.file(stopped).exists()).toBe(false)
        if (outcome === 'interrupted') {
          await expect(fixture.worktrees.create(input)).rejects.toMatchObject({
            code: gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH.code,
          })
        } else {
          const retried = await fixture.worktrees.create(input)
          expect(retried).toMatchObject({
            created: false,
            worktree: { absolutePath: prepared.absolutePath, locked: false },
          })
          if (created) expect(retried.identity).toMatchObject(created.identity)
        }
        expect(await Bun.file(stopped).exists()).toBe(false)
      } finally {
        await writeFile(exit, '')
        if (await Bun.file(ready).exists())
          await expect.poll(() => Bun.file(stopped).exists()).toBe(true)
      }
      if (outcome === 'interrupted')
        expect((await fixture.worktrees.create(input)).worktree.locked).toBe(false)
    },
  )

  it.each([
    'replacement',
    'other lock',
    'other backlink',
    'conflicting pointer',
    'duplicate backlink',
  ] as const)('leaves incomplete administration untouched with %s', async (kind) => {
    const fixture = await fixtureRepo()
    const { prepared, admin } = await interruptedRegistration(fixture, 'commondir')
    if (kind === 'replacement') {
      const original = path.join(fixture.root, '.git', 'original')
      await rename(prepared.absolutePath, original)
      await cp(original, prepared.absolutePath, { recursive: true })
    }
    if (kind === 'other lock') await writeFile(path.join(admin, 'locked'), 'independent lock\n')
    if (kind === 'other backlink')
      await writeFile(path.join(admin, 'gitdir'), path.join(fixture.root, 'other', '.git'))
    if (kind === 'conflicting pointer')
      await writeFile(path.join(prepared.absolutePath, '.git'), `gitdir: ${fixture.root}/.git\n`)
    if (kind === 'duplicate backlink') await cp(admin, `${admin}-duplicate`, { recursive: true })
    const edit = path.join(prepared.absolutePath, 'untouched.txt')
    await writeFile(edit, 'user data\n')
    const before = await readdir(admin)
    const gitdir = path.join(admin, 'gitdir')
    const locked = path.join(admin, 'locked')
    const backlink = await readFile(gitdir, 'utf8')
    const lock = await readFile(locked, 'utf8')
    await expect(
      fixture.worktrees.create({ ...prepared, path: fixture.root }),
    ).rejects.toMatchObject({ code: gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH.code })
    expect(await readdir(admin)).toEqual(before)
    expect(await readFile(gitdir, 'utf8')).toBe(backlink)
    expect(await readFile(locked, 'utf8')).toBe(lock)
    expect(await readFile(edit, 'utf8')).toBe('user data\n')
  })

  it('reads attached and detached metadata when a tag shares the branch name', async () => {
    const fixture = await fixtureRepo()
    await runGit(fixture.root, ['tag', 'main'])
    const head = (await runGit(fixture.root, ['rev-parse', '--verify', 'HEAD'])).stdout.trim()
    const mutations: string[] = []
    fixture.git.subscribeMutations(async (root) => {
      mutations.push(root)
    })
    expect(await fixture.worktrees.metadata({ path: fixture.root })).toEqual({
      branch: 'main',
      headCommit: head,
    })
    await runGit(fixture.root, ['checkout', '--detach', 'HEAD'])
    expect(await fixture.worktrees.metadata({ path: fixture.root })).toEqual({
      branch: null,
      headCommit: head,
    })
    expect(mutations).toEqual([])
    const runner = await fixture.git.repositoryRunner(fixture.root)
    await runner.run(['symbolic-ref', '--quiet', 'HEAD', 'refs/heads/main'])
    expect(mutations).toEqual([fixture.root])
  })

  it('records the local source branch when a tag has the same name', async () => {
    const fixture = await fixtureRepo()
    await runGit(fixture.root, ['tag', 'main'])
    const mutations: string[] = []
    fixture.git.subscribeMutations(async (root) => {
      mutations.push(root)
    })
    const prepared = await fixture.worktrees.prepareCreate({
      path: fixture.root,
      worktreeId: worktreeA,
    })
    expect(prepared.baseBranch).toBe('main')
    expect(mutations).toEqual([])
    const created = await fixture.worktrees.create({ ...prepared, path: fixture.root })
    expect(created.worktree.commit).toBe(prepared.baseCommit)
  })

  it('uses the full UUID and persisted base even when the base branch moves', async () => {
    const fixture = await fixtureRepo()
    const prepared = await fixture.worktrees.prepareCreate({
      path: fixture.root,
      worktreeId: worktreeA,
    })
    expect(prepared.baseBranch).toBe('main')
    await writeFile(path.join(fixture.root, 'tracked.txt'), 'later\n')
    await runGit(fixture.root, ['commit', '-am', 'base moved'])
    const created = await fixture.worktrees.create({ ...prepared, path: fixture.root })
    expect(created.worktree.absolutePath).toBe(
      path.join(fixture.root, '.git/platform-worktrees', worktreeA),
    )
    expect(created.worktree.branch).toBe(`worktree/${worktreeA}`)
    expect(created.worktree.worktreeId).toBe(worktreeA)
    expect(created.worktree.commit).toBe(prepared.baseCommit)
    expect(await readFile(path.join(created.worktree.absolutePath, 'tracked.txt'), 'utf8')).toBe(
      'one\n',
    )
    expect((await fixture.worktrees.create({ ...prepared, path: fixture.root })).created).toBe(
      false,
    )
  })
  it('starts from a named local branch instead of HEAD, and refuses one that does not exist', async () => {
    const fixture = await fixtureRepo()
    const start = (await runGit(fixture.root, ['rev-parse', 'HEAD'])).stdout.trimEnd()
    await runGit(fixture.root, ['branch', 'release'])
    await writeFile(path.join(fixture.root, 'tracked.txt'), 'later\n')
    await runGit(fixture.root, ['commit', '-am', 'head moved'])
    const prepared = await fixture.worktrees.prepareCreate({
      path: fixture.root,
      worktreeId: worktreeA,
      baseBranch: 'release',
    })
    expect(prepared.baseCommit).toBe(start)
    expect(prepared.baseBranch).toBe('release')
    const created = await fixture.worktrees.create({ ...prepared, path: fixture.root })
    expect(await readFile(path.join(created.worktree.absolutePath, 'tracked.txt'), 'utf8')).toBe(
      'one\n',
    )
    await expect(
      fixture.worktrees.prepareCreate({
        path: fixture.root,
        worktreeId: worktreeB,
        baseBranch: 'absent',
      }),
    ).rejects.toMatchObject({ code: gitWorktreeErrors.WORKTREE_BASE_BRANCH_MISSING.code })
  })
  it('recovers an expected branch and refuses a changed branch without moving it', async () => {
    const fixture = await fixtureRepo()
    const prepared = await fixture.worktrees.prepareCreate({
      path: fixture.root,
      worktreeId: worktreeA,
    })
    await runGit(fixture.root, [
      'update-ref',
      `refs/heads/${prepared.branch}`,
      prepared.baseCommit,
      '0'.repeat(40),
    ])
    expect((await fixture.worktrees.create({ ...prepared, path: fixture.root })).created).toBe(true)
    await expect(
      fixture.worktrees.prepareCreate({ path: fixture.root, worktreeId: worktreeA }),
    ).rejects.toMatchObject({ code: gitWorktreeErrors.WORKTREE_BRANCH_EXISTS.code })
    const other = await fixture.worktrees.prepareCreate({
      path: fixture.root,
      worktreeId: worktreeB,
    })
    await writeFile(path.join(fixture.root, 'tracked.txt'), 'later\n')
    await runGit(fixture.root, ['commit', '-am', 'base moved'])
    await runGit(fixture.root, ['branch', other.branch])
    const collision = (await runGit(fixture.root, ['rev-parse', other.branch])).stdout.trimEnd()
    await expect(fixture.worktrees.create({ ...other, path: fixture.root })).rejects.toMatchObject({
      code: gitWorktreeErrors.WORKTREE_BRANCH_EXISTS.code,
    })
    expect((await runGit(fixture.root, ['rev-parse', other.branch])).stdout.trimEnd()).toBe(
      collision,
    )
  })
  it('creates from a linked base through the canonical common directory', async () => {
    const fixture = await fixtureRepo()
    const first = await provisionWorktree(fixture)
    const prepared = await fixture.worktrees.prepareCreate({
      path: first.worktree.absolutePath,
      worktreeId: worktreeB,
    })
    expect(prepared.baseBranch).toBe(first.worktree.branch)
    const second = await fixture.worktrees.create({
      ...prepared,
      path: first.worktree.absolutePath,
    })
    expect(path.dirname(second.worktree.absolutePath)).toBe(
      path.dirname(first.worktree.absolutePath),
    )
    await writeFile(path.join(first.worktree.absolutePath, 'only-a'), 'a')
    expect(await Bun.file(path.join(second.worktree.absolutePath, 'only-a')).exists()).toBe(false)
  })

  it('keeps a matching checkout with an independently created Git lock untouched', async () => {
    const fixture = await fixtureRepo()
    const prepared = await fixture.worktrees.prepareCreate({
      path: fixture.root,
      worktreeId: worktreeA,
    })
    await runGit(fixture.root, [
      'worktree',
      'add',
      '--lock',
      '--reason',
      'User-owned checkout',
      '-b',
      prepared.branch,
      prepared.absolutePath,
      prepared.baseCommit,
    ])
    await expect(
      fixture.worktrees.create({
        ...prepared,
        path: fixture.root,
      }),
    ).rejects.toMatchObject({ code: gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH.code })
    const checkout = (await fixture.worktrees.entries(fixture.root)).find(
      (entry) => entry.absolutePath === prepared.absolutePath,
    )
    if (!checkout) throw new TypeError('Expected independent checkout to survive')
    expect(checkout.locked).toBe(true)
    expect(await fixture.worktrees.managedCheckout(fixture.root, checkout)).toBeNull()
    expect(await readFile(path.join(prepared.absolutePath, 'tracked.txt'), 'utf8')).toBe('one\n')
  })
  it('rejects invalid identifiers before filesystem access', () => {
    expect(
      v.safeParse(gitWorktreeCreateBodySchema, {
        path: '',
        worktreeId: '../../escape',
        branch: 'worktree/a',
        baseCommit: '1'.repeat(40),
      }).success,
    ).toBe(false)
  })
  it('uses the projected immutable base and ignores old branch config', async () => {
    const fixture = await fixtureRepo()
    const created = await provisionWorktree(fixture)
    await writeFile(path.join(created.worktree.absolutePath, 'feature.txt'), 'feature')
    await runGit(created.worktree.absolutePath, ['add', '--all'])
    await runGit(created.worktree.absolutePath, ['commit', '-m', 'feature'])
    await runGit(fixture.root, [
      'config',
      `branch.${created.prepared.branch}.platform-base`,
      'missing',
    ])
    const diff = await fixture.worktrees.branchDiff({
      path: created.worktree.absolutePath,
      baseCommit: created.prepared.baseCommit,
    })
    expect(diff.baseRef).toBe(created.prepared.baseCommit)
    expect(diff.files).toHaveLength(1)
    expect(diff.files[0]?.path).toContain('feature.txt')
    expect(
      (await fixture.worktrees.branchDiff({ path: created.worktree.absolutePath })).baseRef,
    ).toBe('main')
  })
})

describe('guarded worktree removal', () => {
  it('preserves branch and commits after clean removal', async () => {
    const fixture = await fixtureRepo()
    const created = await provisionWorktree(fixture)
    expect(
      (await fixture.worktrees.remove({ ...created.target, mode: 'safe' })).worktrees,
    ).toHaveLength(1)
    expect(
      (await runGit(fixture.root, ['rev-parse', created.prepared.branch])).stdout.trimEnd(),
    ).toBe(created.prepared.baseCommit)
    expect(await fixture.worktrees.inspect(created.target)).toEqual({
      pathExists: false,
      adminExists: false,
      worktree: null,
    })
  })
  it('can remove through the target checkout without querying its deleted cwd afterwards', async () => {
    const fixture = await fixtureRepo()
    const created = await provisionWorktree(fixture)
    const removed = await fixture.worktrees.remove({
      ...created.target,
      path: created.worktree.absolutePath,
      mode: 'safe',
    })
    expect(removed.worktrees).toHaveLength(1)
    expect(removed.worktrees[0]?.absolutePath).toBe(fixture.root)
  })

  it('refuses ignored files under safe cleanup and requires fresh force authorization after edits', async () => {
    const fixture = await fixtureRepo()
    const created = await provisionWorktree(fixture)
    await writeFile(path.join(created.worktree.absolutePath, 'ignored.txt'), 'first')
    await expect(
      fixture.worktrees.remove({ ...created.target, mode: 'safe' }),
    ).rejects.toMatchObject({ code: gitWorktreeErrors.WORKTREE_DIRTY.code })
    const preview = await fixture.worktrees.previewRemoval(created.target)
    await writeFile(path.join(created.worktree.absolutePath, 'ignored.txt'), 'other')
    await expect(
      fixture.worktrees.remove({ ...created.target, ...preview, mode: 'discard-changes' }),
    ).rejects.toMatchObject({ code: gitWorktreeErrors.WORKTREE_NEEDS_RECONFIRMATION.code })
    const renewed = await fixture.worktrees.previewRemoval(created.target)
    expect(renewed.expectedStatusFingerprint).not.toBe(preview.expectedStatusFingerprint)
    expect(
      (await fixture.worktrees.remove({ ...created.target, ...renewed, mode: 'discard-changes' }))
        .worktrees,
    ).toHaveLength(1)
  })
  it('fingerprints ignored bytes, modes, symlinks, HEAD, and index', async () => {
    const fixture = await fixtureRepo()
    const created = await provisionWorktree(fixture)
    const checkout = created.worktree.absolutePath
    await mkdir(path.join(checkout, 'ignored-directory'))
    await writeFile(path.join(checkout, 'ignored-directory/file'), 'one')
    await symlink('tracked.txt', path.join(checkout, 'link'))
    const fingerprints = new Set<string>()
    async function remember() {
      fingerprints.add(
        (await fixture.worktrees.previewRemoval(created.target)).expectedStatusFingerprint,
      )
    }
    await remember()
    await writeFile(path.join(checkout, 'ignored-directory/file'), 'two')
    await remember()
    await chmod(path.join(checkout, 'ignored-directory/file'), 0o755)
    await remember()
    await unlink(path.join(checkout, 'link'))
    await symlink('missing.txt', path.join(checkout, 'link'))
    await remember()
    await runGit(checkout, ['add', 'link'])
    await remember()
    await runGit(checkout, ['commit', '-m', 'link'])
    await remember()
    expect(fingerprints.size).toBe(6)
  })
  it('rejects FIFO and unreadable entries instead of approving force', async () => {
    const fixture = await fixtureRepo()
    const created = await provisionWorktree(fixture)
    const entry = path.join(created.worktree.absolutePath, 'special')
    expect(await Bun.spawn(['mkfifo', entry]).exited).toBe(0)
    await expect(fixture.worktrees.previewRemoval(created.target)).rejects.toMatchObject({
      code: gitWorktreeErrors.WORKTREE_UNSAFE_ENTRY.code,
    })
    await unlink(entry)
    await writeFile(entry, 'private')
    await chmod(entry, 0)
    await expect(fixture.worktrees.previewRemoval(created.target)).rejects.toMatchObject({
      code: gitWorktreeErrors.WORKTREE_UNSAFE_ENTRY.code,
    })
    await chmod(entry, 0o600)
  })
  it('protects main, outside paths, mismatched IDs, and unlisted paths', async () => {
    const fixture = await fixtureRepo()
    const created = await provisionWorktree(fixture)
    await expect(
      fixture.worktrees.remove({ ...created.target, worktreePath: fixture.root, mode: 'safe' }),
    ).rejects.toMatchObject({ code: gitWorktreeErrors.WORKTREE_MAIN_PROTECTED.code })
    await expect(
      fixture.worktrees.remove({ ...created.target, worktreeId: worktreeB, mode: 'safe' }),
    ).rejects.toMatchObject({ code: gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH.code })
    await expect(
      fixture.worktrees.remove({
        ...created.target,
        worktreePath: path.join(fixture.root, 'tracked.txt'),
        mode: 'safe',
      }),
    ).rejects.toMatchObject({ code: gitWorktreeErrors.WORKTREE_NOT_FOUND.code })
    const outside = path.join(fixture.root, 'manual')
    await runGit(fixture.root, ['worktree', 'add', '-b', 'manual', outside])
    await expect(
      fixture.worktrees.remove({ ...created.target, worktreePath: outside, mode: 'safe' }),
    ).rejects.toMatchObject({ code: gitWorktreeErrors.WORKTREE_OUTSIDE_REPOSITORY.code })
  })
  it('requires matching registration evidence even for the expected path', async () => {
    const fixture = await fixtureRepo()
    const created = await provisionWorktree(fixture)
    await expect(
      fixture.worktrees.previewRemoval({ ...created.target, registrationGeneration: 1 }),
    ).rejects.toMatchObject({ code: gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH.code })
    await expect(
      fixture.worktrees.remove({ ...created.target, evidence: null, mode: 'safe' }),
    ).rejects.toMatchObject({ code: gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH.code })
    expect(await readFile(path.join(created.target.worktreePath, 'tracked.txt'), 'utf8')).toBe(
      'one\n',
    )
  })

  it('preserves a recreated checkout even when Git reuses the path, branch, and admin name', async () => {
    const fixture = await fixtureRepo()
    const { prepared, target } = await provisionWorktree(fixture)
    await fixture.worktrees.remove({ ...target, mode: 'safe' })
    await runGit(fixture.root, ['worktree', 'add', target.worktreePath, prepared.branch])
    await expect(fixture.worktrees.remove({ ...target, mode: 'safe' })).rejects.toMatchObject({
      code: gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH.code,
    })
    expect(await readFile(path.join(target.worktreePath, 'tracked.txt'), 'utf8')).toBe('one\n')
  })

  it('refuses a managed root replaced by a symlink and a target belonging to another repository', async () => {
    const fixture = await fixtureRepo()
    const foreign = await fixtureRepo()
    const other = await provisionWorktree(foreign)
    await expect(
      fixture.worktrees.inspect({ ...other.target, path: fixture.root }),
    ).rejects.toMatchObject({ code: gitWorktreeErrors.WORKTREE_OUTSIDE_REPOSITORY.code })
    await symlink(
      await foreign.worktrees.managedRoot(foreign.root),
      path.join(fixture.root, '.git/platform-worktrees'),
    )
    await expect(
      fixture.worktrees.prepareCreate({ path: fixture.root, worktreeId: worktreeA }),
    ).rejects.toMatchObject({ code: gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH.code })
  })

  it('reports missing/prunable administration without pruning other entries', async () => {
    const fixture = await fixtureRepo()
    const created = await provisionWorktree(fixture)
    const other = await provisionWorktree(fixture, worktreeB)
    await rm(created.worktree.absolutePath, { recursive: true })
    const inspected = await fixture.worktrees.inspect(created.target)
    expect(inspected.pathExists).toBe(false)
    expect(inspected.adminExists).toBe(true)
    expect(inspected.worktree?.prunable).toBe(true)
    await expect(
      fixture.worktrees.remove({ ...created.target, mode: 'safe' }),
    ).rejects.toMatchObject({ code: gitWorktreeErrors.WORKTREE_ADMIN_STALE.code })
    expect((await fixture.worktrees.inspect(other.target)).pathExists).toBe(true)
    expect(
      (await runGit(fixture.root, ['worktree', 'list', '--porcelain'])).stdout.trimEnd(),
    ).toContain(created.worktree.absolutePath)
  })
  it('never excludes forged Git administration from its fingerprint', async () => {
    const fixture = await fixtureRepo()
    const created = await provisionWorktree(fixture)
    await writeFile(
      path.join(created.worktree.absolutePath, '.git'),
      `gitdir: ${fixture.root}/.git\n`,
    )
    await expect(fixture.worktrees.previewRemoval(created.target)).rejects.toMatchObject({
      code: gitWorktreeErrors.WORKTREE_IDENTITY_MISMATCH.code,
    })
  })
})
