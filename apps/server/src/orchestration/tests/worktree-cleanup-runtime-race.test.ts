import { stat } from 'node:fs/promises'
import { commandIdSchema } from '@workspace/contracts'
import * as v from 'valibot'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { closeTestApps } from '../../../test/server'
import {
  lifecycleSessionId,
  lifecycleWorktreeId,
  worktreeLifecycleFixture,
} from '../../../test/factories/worktree-lifecycle'
import { GitService } from '../../git/service'
import { GitWorktreeService } from '../../git/worktrees'
import { createWorkspacePaths } from '../../fs/path'
import { prepareProjectRegistration } from '../session-lifecycle/registration'

const fixtures: Awaited<ReturnType<typeof worktreeLifecycleFixture>>[] = []
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.dispose()))
  await closeTestApps()
})

test('reuses the managed id when registering its checkout folder again', async () => {
  const fixture = await worktreeLifecycleFixture()
  fixtures.push(fixture)
  const worktree = await fixture.create()
  const receipt = await fixture.command({
    type: 'project.create',
    workspaceRoot: worktree.canonicalPath,
    title: 'Managed checkout',
    defaultModelSelection: null,
  })

  expect(receipt.result).toEqual({
    disposition: 'existing-worktree',
    projectId: fixture.registration.projectId,
    worktreeId: lifecycleWorktreeId,
  })
  expect((await fixture.engine.readModelSnapshot()).worktrees.get(lifecycleWorktreeId)).toEqual(
    worktree,
  )
})

test('the final ProviderService check blocks a real adapter runtime appearing after cleanup acceptance', async () => {
  const fixture = await worktreeLifecycleFixture()
  fixtures.push(fixture)
  const worktree = await fixture.create()
  const launch = fixture.adapter.startedSessions[0]
  if (!launch) throw new TypeError('Missing initial provider launch')
  await fixture.command({ type: 'session.delete', sessionId: lifecycleSessionId })
  await fixture.engine.providerRuntimeIdle()
  expect(await fixture.adapter.hasRuntime({ sessionId: lifecycleSessionId })).toBe(false)
  const git = new GitWorktreeService(new GitService(createWorkspacePaths(fixture.root)))
  await git.withRepositoryLane(fixture.root, async () => {
    await fixture.command({ type: 'worktree.cleanup', worktreeId: lifecycleWorktreeId })
    expect(
      (await fixture.engine.readModelSnapshot()).worktrees.get(lifecycleWorktreeId)?.lifecycle
        .state,
    ).toBe('cleanup-requested')
    await fixture.adapter.startRuntime(launch)
    const gate = fixture.engine.worktreeExecutionGate.tryAcquireExclusive(lifecycleWorktreeId)
    expect(gate.acquired).toBe(true)
    if (gate.acquired) gate.release()
  })
  await fixture.engine.providerRuntimeIdle()
  expect(
    (await fixture.engine.readModelSnapshot()).worktrees.get(lifecycleWorktreeId)?.lifecycle,
  ).toMatchObject({ state: 'cleanup-blocked', reason: 'active-runtime', changedFileCount: null })
  expect((await stat(worktree.canonicalPath)).isDirectory()).toBe(true)
  await fixture.adapter.stopRuntime({ sessionId: lifecycleSessionId })
  await fixture.command({ type: 'worktree.cleanup', worktreeId: lifecycleWorktreeId })
  await fixture.engine.providerRuntimeIdle()
  expect(
    (await fixture.engine.readModelSnapshot()).worktrees.get(lifecycleWorktreeId)?.lifecycle.state,
  ).toBe('removed')
  const query = new URLSearchParams({ path: path.relative(fixture.root, worktree.canonicalPath) })
  const response = await fixture.app.handle(
    new Request(`http://localhost/git/status?${query}`, {
      headers: { origin: 'http://localhost:5173' },
    }),
  )
  expect(response.status).toBe(200)
})

test('a prepared managed-checkout reuse cannot revive a retired generation', async () => {
  const fixture = await worktreeLifecycleFixture()
  fixtures.push(fixture)
  const worktree = await fixture.create()
  const paths = createWorkspacePaths(fixture.root)
  const prepared = await prepareProjectRegistration(
    {
      type: 'project.create',
      commandId: v.parse(commandIdSchema, 'reuse-during-cleanup'),
      title: 'Managed checkout',
      workspaceRoot: worktree.canonicalPath,
      defaultModelSelection: null,
    },
    { paths, git: new GitService(paths) },
    await fixture.engine.readModelSnapshot(),
    'reuse-during-cleanup',
  )
  await fixture.command({ type: 'session.delete', sessionId: lifecycleSessionId })
  await fixture.engine.providerRuntimeIdle()
  await fixture.command({ type: 'worktree.cleanup', worktreeId: lifecycleWorktreeId })
  await fixture.engine.providerRuntimeIdle()

  await expect(stat(worktree.canonicalPath)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(fixture.engine.dispatch(prepared)).rejects.toMatchObject({
    code: 'orchestration.WORKTREE_NOT_FOUND',
  })
  expect(
    (await fixture.engine.readModelSnapshot()).worktrees.get(lifecycleWorktreeId)?.lifecycle.state,
  ).toBe('removed')
})
