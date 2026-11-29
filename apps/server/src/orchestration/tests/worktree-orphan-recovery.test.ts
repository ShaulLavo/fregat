import { mkdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { closeTestApps } from '../../../test/server'
import {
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

test('startup leaves an independently created checkout inside the managed root alone', async () => {
  const fixture = await worktreeLifecycleFixture()
  fixtures.push(fixture)
  const stopped = await stopLifecycleEffects(fixture)
  try {
    const prepared = await stopped.git.prepareCreate({
      path: fixture.root,
      worktreeId: lifecycleWorktreeId,
    })
    await mkdir(path.dirname(prepared.absolutePath), { recursive: true })
    await runGit(fixture.root, ['worktree', 'add', '-b', prepared.branch, prepared.absolutePath])
    await fixture.restart()
    expect(
      (await fixture.engine.shellSnapshot()).worktrees.map((row) => row.canonicalPath),
    ).not.toContain(prepared.absolutePath)
    expect(await readFile(path.join(prepared.absolutePath, 'tracked.txt'), 'utf8')).toBe(
      'initial\n',
    )
  } finally {
    await stopped.engine.close()
  }
})

test.each(['original', 'moved'] as const)(
  'startup exposes %s unprojected checkout and requires adoption before cleanup',
  async (location) => {
    const fixture = await worktreeLifecycleFixture()
    fixtures.push(fixture)
    const stopped = await stopLifecycleEffects(fixture)
    const prepared = await stopped.git.prepareCreate({
      path: fixture.root,
      worktreeId: lifecycleWorktreeId,
    })
    await stopped.git.create({ ...prepared, path: fixture.root })
    const target =
      location === 'moved'
        ? path.join(path.dirname(prepared.absolutePath), 'moved-checkout')
        : prepared.absolutePath
    if (location === 'moved')
      await runGit(fixture.root, ['worktree', 'move', prepared.absolutePath, target], {
        cwdMode: 'option',
      })
    await stopped.engine.close()
    await fixture.restart()
    const orphan = (await fixture.engine.shellSnapshot()).worktrees.find(
      (row) => row.canonicalPath === target,
    )
    expect(orphan).toMatchObject({
      ownership: 'unclaimed',
      id: prepared.worktreeId,
      lifecycle: { state: 'orphaned' },
      checkout: {
        kind: 'managed',
        evidence: {
          worktreeId: prepared.worktreeId,
          canonicalPath: target,
          registrationGeneration: 0,
        },
      },
    })
    if (!orphan) throw new TypeError('Missing orphan')
    await expect(
      fixture.command({ type: 'worktree.cleanup', worktreeId: orphan.id }),
    ).rejects.toThrow()
    expect(await readFile(path.join(target, 'tracked.txt'), 'utf8')).toBe('initial\n')
    await fixture.command({ type: 'worktree.adopt', worktreeId: orphan.id })
    expect((await fixture.engine.readModelSnapshot()).worktrees.get(orphan.id)).toMatchObject({
      ownership: 'platform',
      baseCommit: prepared.baseCommit,
      lifecycle: { state: 'ready' },
    })
    await fixture.command({ type: 'worktree.cleanup', worktreeId: orphan.id })
    await fixture.engine.providerRuntimeIdle()
    await expect(stat(target)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(
      (
        await runGit(fixture.root, ['rev-parse', `refs/heads/${prepared.branch}`], {
          cwdMode: 'option',
        })
      ).stdout.trim(),
    ).toBe(prepared.baseCommit)
  },
)
