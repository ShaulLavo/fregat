import { unpackSessionDetail } from './session-detail-helpers'
import { cp, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import * as v from 'valibot'
import { orchestrationCommandSchema } from '@workspace/contracts'
import { afterEach, expect, test } from 'vitest'
import { closeTestApps } from '../../../test/server'
import { FIXTURE_MODEL } from '../../../test/factories/orchestration'
import {
  lifecycleSessionId,
  lifecycleWorktreeId,
  stopLifecycleEffects,
  worktreeLifecycleFixture,
} from '../../../test/factories/worktree-lifecycle'
import { runGit } from '../../testing/git'

const fixtures: Awaited<ReturnType<typeof worktreeLifecycleFixture>>[] = []
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.dispose()))
  await closeTestApps()
})

test.each([
  'intent',
  'branch',
  'git checkout before marker',
  'killed before index',
  'replacement before marker',
  'checkout',
  'ready',
] as const)('restart handles the %s crash window', async (window) => {
  const fixture = await worktreeLifecycleFixture()
  fixtures.push(fixture)
  const stopped = await stopLifecycleEffects(fixture)
  if (window === 'killed before index') await installCheckoutKiller(fixture.root)
  const prepared = await stopped.git.prepareCreate({
    path: fixture.root,
    worktreeId: lifecycleWorktreeId,
  })
  await stopped.engine.dispatch(
    v.parse(orchestrationCommandSchema, {
      type: 'session.turn.start',
      commandId: 'crash-bootstrap',
      sessionId: lifecycleSessionId,
      turnId: 'crash-turn',
      message: { messageId: 'crash-message', role: 'user', text: 'Run once', attachments: [] },
      bootstrap: {
        createSession: {
          worktreeTarget: {
            kind: 'new',
            worktreeId: lifecycleWorktreeId,
            baseWorktreeId: fixture.registration.worktreeId,
          },
          title: 'Crash recovery',
          modelSelection: FIXTURE_MODEL,
        },
      },
      worktreeProvisioning: {
        worktreeId: lifecycleWorktreeId,
        baseWorktreeId: fixture.registration.worktreeId,
        projectId: fixture.registration.projectId,
        baseCommit: prepared.baseCommit,
        branch: prepared.branch,
        path: prepared.absolutePath,
        canonicalPath: prepared.absolutePath,
      },
    }),
  )
  if (window === 'branch')
    await runGit(
      fixture.root,
      ['update-ref', `refs/heads/${prepared.branch}`, prepared.baseCommit, '0'.repeat(40)],
      { cwdMode: 'option' },
    )
  const input = { ...prepared, path: fixture.root }
  if (window === 'git checkout before marker' || window === 'replacement before marker') {
    await leaveCheckoutBeforeMarker(fixture.root, () => stopped.git.create(input))
    expect(await readFile(path.join(prepared.absolutePath, 'tracked.txt'), 'utf8')).toBe(
      'initial\n',
    )
    const before = (await stopped.git.entries(fixture.root)).find(
      (entry) => entry.absolutePath === prepared.absolutePath,
    )
    if (!before) throw new TypeError('Expected Git to have added the checkout')
    expect(before.locked).toBe(true)
    expect(await stopped.git.managedCheckout(fixture.root, before)).toBeNull()
  }
  if (window === 'replacement before marker') {
    const original = path.join(fixture.root, '.git', 'original-checkout')
    await rename(prepared.absolutePath, original)
    await cp(original, prepared.absolutePath, { recursive: true })
    await runGit(prepared.absolutePath, ['read-tree', 'HEAD'])
    expect((await stat(original)).ino).not.toBe((await stat(prepared.absolutePath)).ino)
  }
  if (window === 'killed before index') {
    await expect(stopped.git.create(input)).rejects.toMatchObject({ code: 'GIT_COMMAND_FAILED' })
    await runGit(fixture.root, ['config', '--local', '--unset', 'filter.interrupt.smudge'])
    const admin = path.join(fixture.root, '.git', 'worktrees', lifecycleWorktreeId)
    await expect(stat(path.join(admin, 'index'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(path.join(admin, 'locked'))).resolves.toBeDefined()
    await writeFile(path.join(prepared.absolutePath, 'early.txt'), 'keep this edit\n')
  }
  if (window === 'checkout' || window === 'ready') await stopped.git.create(input)
  if (window === 'ready')
    await stopped.engine.dispatch(
      v.parse(orchestrationCommandSchema, {
        type: 'worktree.create.complete',
        commandId: 'crash-created',
        worktreeId: lifecycleWorktreeId,
        operationId: 'crash-bootstrap',
        headCommit: prepared.baseCommit,
      }),
    )
  await stopped.engine.close()
  await fixture.restart()
  if (window === 'replacement before marker') {
    const restarted = (await fixture.engine.readModelSnapshot()).worktrees.get(lifecycleWorktreeId)
    expect(restarted).toMatchObject({
      lifecycle: { state: 'creation-failed' },
      checkout: { kind: 'managed', evidence: null },
    })
    await fixture.command({ type: 'worktree.retry', worktreeId: lifecycleWorktreeId })
    await fixture.engine.providerRuntimeIdle()
    expect(
      (await fixture.engine.readModelSnapshot()).worktrees.get(lifecycleWorktreeId)?.lifecycle
        .state,
    ).toBe('creation-failed')
    expect(fixture.adapter.startedTurns).toHaveLength(0)
    await fixture.command({ type: 'session.delete', sessionId: lifecycleSessionId })
    await fixture.engine.providerRuntimeIdle()
    await expect(
      fixture.command({ type: 'worktree.cleanup', worktreeId: lifecycleWorktreeId }),
    ).rejects.toMatchObject({ code: 'worktree.CLEANUP_INELIGIBLE' })
    expect(await readFile(path.join(prepared.absolutePath, 'tracked.txt'), 'utf8')).toBe(
      'initial\n',
    )
    return
  }
  expect(
    (await fixture.engine.readModelSnapshot()).worktrees.get(lifecycleWorktreeId)?.lifecycle.state,
  ).toBe('ready')
  expect(fixture.adapter.startedTurns).toHaveLength(1)
  expect(fixture.adapter.startedTurns[0]?.cwd).toBe(prepared.absolutePath)
  expect(await readFile(path.join(prepared.absolutePath, 'tracked.txt'), 'utf8')).toBe('initial\n')
  if (window === 'killed before index') {
    expect(await readFile(path.join(prepared.absolutePath, 'early.txt'), 'utf8')).toBe(
      'keep this edit\n',
    )
    await runGit(prepared.absolutePath, ['add', 'early.txt'])
  }
  expect(
    (await stopped.git.entries(fixture.root)).find(
      (entry) => entry.absolutePath === prepared.absolutePath,
    )?.locked,
  ).toBe(false)
  expect(
    unpackSessionDetail(
      await fixture.engine.sessionDetailSnapshot(lifecycleSessionId),
    ).session.messages.filter((message) => message.role === 'user'),
  ).toHaveLength(1)
  await fixture.restart()
  expect(fixture.adapter.startedTurns).toHaveLength(0)
})

async function installCheckoutKiller(root: string) {
  const script = path.join(root, '.git', 'interrupt-checkout')
  await writeFile(path.join(root, '.gitattributes'), 'tracked.txt filter=interrupt\n')
  await writeFile(path.join(root, 'early.txt'), 'before the interrupted file\n')
  await runGit(root, ['add', '.gitattributes', 'early.txt'])
  await runGit(root, ['commit', '-m', 'configure fixture filter'])
  await writeFile(
    script,
    `#!/bin/sh
reset="$PPID"
add=$(ps -o ppid= -p "$reset" | tr -d ' ')
case "$(ps -o args= -p "$reset")" in *'reset --hard'*) ;; *) exit 1 ;; esac
case "$(ps -o args= -p "$add")" in *'worktree add'*"$PWD"*) ;; *) exit 1 ;; esac
kill -KILL "$add" "$reset"
`,
    { mode: 0o755 },
  )
  await runGit(root, ['config', '--local', 'filter.interrupt.smudge', script])
}

async function leaveCheckoutBeforeMarker(root: string, create: () => Promise<unknown>) {
  const hooks = await mkdtemp(path.join(root, '.git', 'recovery-hooks-'))
  try {
    await writeFile(path.join(hooks, 'post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    await runGit(root, ['config', '--local', 'core.hooksPath', hooks])
    await expect(create()).rejects.toMatchObject({ code: 'GIT_COMMAND_FAILED' })
  } finally {
    await rm(hooks, { recursive: true, force: true })
  }
}

test.each(['accepted', 'removed'] as const)(
  'safe cleanup recovers after %s and retains its branch',
  async (window) => {
    const fixture = await worktreeLifecycleFixture()
    fixtures.push(fixture)
    const worktree = await fixture.create()
    await fixture.command({ type: 'session.delete', sessionId: lifecycleSessionId })
    await fixture.engine.providerRuntimeIdle()
    const stopped = await stopLifecycleEffects(fixture)
    await stopped.engine.dispatch(
      v.parse(orchestrationCommandSchema, {
        type: 'worktree.cleanup',
        worktreeId: lifecycleWorktreeId,
        commandId: 'cleanup-crash',
      }),
    )
    if (window === 'removed') {
      if (worktree.checkout.kind !== 'managed') throw new TypeError('Expected managed checkout')
      await stopped.git.remove({
        path: fixture.root,
        worktreeId: lifecycleWorktreeId,
        worktreePath: worktree.canonicalPath,
        registrationGeneration: worktree.registrationGeneration,
        evidence: worktree.checkout.evidence,
        mode: 'safe',
      })
    }
    await stopped.engine.close()
    await fixture.restart()
    expect(
      (await fixture.engine.readModelSnapshot()).worktrees.get(lifecycleWorktreeId)?.lifecycle
        .state,
    ).toBe('removed')
    await expect(stat(worktree.canonicalPath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(
      (
        await runGit(fixture.root, ['rev-parse', `refs/heads/${worktree.branch}`], {
          cwdMode: 'option',
        })
      ).stdout.trim(),
    ).toBe(worktree.baseCommit)
  },
)

test('force recovery rechecks ignored content changed after durable authorization', async () => {
  const fixture = await worktreeLifecycleFixture()
  fixtures.push(fixture)
  const worktree = await fixture.create()
  await fixture.command({ type: 'session.delete', sessionId: lifecycleSessionId })
  await fixture.engine.providerRuntimeIdle()
  await writeFile(path.join(worktree.canonicalPath, 'ignored.txt'), 'authorized bytes')
  const preview = await fixture.engine.worktreeCleanupPreview(lifecycleWorktreeId)
  const stopped = await stopLifecycleEffects(fixture)
  await stopped.engine.dispatch(
    v.parse(orchestrationCommandSchema, {
      type: 'worktree.force-cleanup',
      worktreeId: lifecycleWorktreeId,
      commandId: 'force-crash',
      authorization: preview.authorization,
    }),
  )
  await stopped.engine.close()
  await writeFile(path.join(worktree.canonicalPath, 'ignored.txt'), 'new bytes')
  await fixture.restart()
  expect(
    (await fixture.engine.readModelSnapshot()).worktrees.get(lifecycleWorktreeId)?.lifecycle,
  ).toMatchObject({ state: 'cleanup-blocked', reason: 'needs-reconfirmation' })
  expect((await stat(worktree.canonicalPath)).isDirectory()).toBe(true)
})

test('a durable cleanup refuses Git administration reused by a replacement checkout', async () => {
  const fixture = await worktreeLifecycleFixture()
  fixtures.push(fixture)
  const worktree = await fixture.create()
  await fixture.command({ type: 'session.delete', sessionId: lifecycleSessionId })
  await fixture.engine.providerRuntimeIdle()
  const preview = await fixture.engine.worktreeCleanupPreview(worktree.id)
  const stopped = await stopLifecycleEffects(fixture)
  try {
    await stopped.engine.dispatch(
      v.parse(orchestrationCommandSchema, {
        type: 'worktree.force-cleanup',
        worktreeId: worktree.id,
        commandId: 'cleanup-before-replacement',
        authorization: preview.authorization,
      }),
    )
    await runGit(fixture.root, ['worktree', 'remove', worktree.canonicalPath])
    await runGit(fixture.root, [
      'worktree',
      'add',
      worktree.canonicalPath,
      `worktree/${worktree.id}`,
    ])
  } finally {
    await stopped.engine.close()
  }
  await fixture.restart()
  expect(
    (await fixture.engine.readModelSnapshot()).worktrees.get(worktree.id)?.lifecycle,
  ).toMatchObject({ state: 'cleanup-failed', errorCode: 'git.WORKTREE_IDENTITY_MISMATCH' })
  expect(await readFile(path.join(worktree.canonicalPath, 'tracked.txt'), 'utf8')).toBe('initial\n')
})
