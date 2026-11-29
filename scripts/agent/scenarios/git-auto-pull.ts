import { scratchPath } from '../paths'
import { readCaches } from '../cache-snapshot'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import type { Scenario } from './index'
import {
  fixtureApiBase,
  fixtureGit,
  openFixtureWorkspace,
  releaseFixture,
} from '../fixture-workspace'
import { openGitPanel, selectors } from '../selectors'
import {
  registerFixtureProject,
  settingsSnapshot,
  restoreUserSettings,
  writeSettings,
} from './native-provider-verification'
import { createScriptError } from '../../structured-errors'

async function revParse(root: string, ref: string) {
  const child = Bun.spawn(['git', '-C', root, 'rev-parse', ref], { stdout: 'pipe' })
  return (await new Response(child.stdout).text()).trim()
}

async function commit(root: string, text: string) {
  await writeFile(path.join(root, 'tracked.txt'), text)
  await fixtureGit(root, ['add', 'tracked.txt'])
  await fixtureGit(root, ['commit', '--quiet', '-m', text.trim()])
}

export const gitAutoPull: Scenario = {
  name: 'git-auto-pull',
  inspect: (page) => page.evaluate(readCaches),
  description:
    'The Git panel shows when repository policy or local changes pause auto-pull, when a fast-forward succeeds, and when a pull fails.',
  async run(page, { step }) {
    const base = await mkdtemp(scratchPath('fregat-auto-pull-'))
    const remote = path.join(base, 'remote.git')
    const upstream = path.join(base, 'upstream')
    const checkout = path.join(base, 'checkout')
    const key = 'git.autoPull'
    let before: Awaited<ReturnType<typeof settingsSnapshot>> | null = null
    try {
      await fixtureGit(base, ['init', '--quiet', '--bare', '-b', 'main', remote])
      await fixtureGit(base, ['clone', '--quiet', remote, upstream])
      for (const root of [upstream]) {
        await fixtureGit(root, ['config', 'user.email', 'fregat@example.com'])
        await fixtureGit(root, ['config', 'user.name', 'Fregat'])
      }
      await commit(upstream, 'one\n')
      await fixtureGit(upstream, ['push', '--quiet', 'origin', 'main'])
      await fixtureGit(base, ['clone', '--quiet', remote, checkout])
      await writeFile(path.join(checkout, 'scratch.txt'), 'local work\n')
      const hook = path.join(checkout, '.git', 'hooks', 'reference-transaction')
      await writeFile(hook, '#!/bin/sh\ntest "$1" != prepared\n', { mode: 0o755 })

      const api = fixtureApiBase(page)
      before = await settingsSnapshot(page, api)
      await registerFixtureProject(page, `${api}/orchestration`, checkout)
      await writeSettings(page, api, [{ kind: 'set', key, value: true }])
      await openFixtureWorkspace(page, checkout)
      await openGitPanel(page)

      await selectors
        .autoPullStatus(page, 'Auto-pull paused: Git hooks require a manual pull')
        .waitFor({ timeout: 20_000 })
      await step('paused-by-hooks')
      await rm(hook)
      await selectors.gitChangeRow(page, 'scratch.txt').waitFor()
      await writeFile(path.join(upstream, '.gitattributes'), 'tracked.txt filter=fixture\n')
      await fixtureGit(upstream, ['add', '.gitattributes'])
      await fixtureGit(checkout, [
        'config',
        'filter.fixture.smudge',
        'touch .git/filter-entered; cat',
      ])
      await commit(upstream, 'two\n')
      await fixtureGit(upstream, ['push', '--quiet', 'origin', 'main'])
      await fixtureGit(checkout, ['fetch', '--quiet', 'origin'])
      const paused = selectors.autoPullStatus(page, 'Auto-pull paused: uncommitted changes')
      await paused.waitFor({ timeout: 20_000 })
      if ((await revParse(checkout, 'HEAD')) === (await revParse(checkout, 'origin/main')))
        throw createScriptError('A dirty checkout was pulled')
      await step('paused-by-changes')

      await fixtureGit(checkout, ['config', 'merge.verifySignatures', 'true'])
      await rm(path.join(checkout, 'scratch.txt'))
      const target = await revParse(checkout, 'origin/main')
      await paused.waitFor({ state: 'hidden', timeout: 20_000 })
      await selectors
        .autoPullStatus(page, 'Auto-pull paused: Git policy requires a manual pull')
        .waitFor({ timeout: 20_000 })
      if ((await revParse(checkout, 'HEAD')) === target)
        throw createScriptError('Auto-pull advanced a checkout that requires verification')
      await step('paused-by-merge-policy')
      await fixtureGit(checkout, ['config', '--unset', 'merge.verifySignatures'])
      await selectors
        .autoPullStatus(page, 'Auto-pull paused: Git filters require a manual pull')
        .waitFor({ timeout: 20_000 })
      if ((await revParse(checkout, 'HEAD')) === target)
        throw createScriptError('Auto-pull advanced a checkout that needs a Git filter')
      if (await Bun.file(path.join(checkout, '.git/filter-entered')).exists())
        throw createScriptError('Auto-pull started a checkout filter')
      await step('paused-by-filters')
      await fixtureGit(checkout, ['config', '--remove-section', 'filter.fixture'])
      for (let attempt = 0; attempt < 125; attempt += 1) {
        if ((await revParse(checkout, 'HEAD')) === target) break
        await Bun.sleep(200)
      }
      if ((await revParse(checkout, 'HEAD')) !== target)
        throw createScriptError('The clean checkout did not fast-forward to its upstream')
      await selectors
        .gitPanel(page)
        .getByText('No changes', { exact: true })
        .waitFor({ timeout: 10_000 })
      // The header's behind count must follow the pull without a manual refresh.
      await page.waitForFunction(() => !document.body.textContent?.includes('↓'), undefined, {
        timeout: 15_000,
      })
      await step('fast-forwarded')

      await verifyFailedPull(page, { checkout, upstream, step })
    } finally {
      if (before) await restoreUserSettings(page, fixtureApiBase(page), before, [key])
      await releaseFixture(checkout)
      await rm(base, { recursive: true, force: true })
    }
  },
}

async function verifyFailedPull(
  page: Parameters<Scenario['run']>[0],
  {
    checkout,
    upstream,
    step,
  }: { checkout: string; upstream: string; step: Parameters<Scenario['run']>[1]['step'] },
) {
  const lock = path.join(checkout, '.git', 'refs', 'heads', 'main.lock')
  const before = await revParse(checkout, 'HEAD')
  await fixtureGit(checkout, ['config', 'core.filesRefLockTimeout', '-1'])
  await writeFile(lock, '', { flag: 'wx' })
  try {
    await commit(upstream, 'three\n')
    await fixtureGit(upstream, ['push', '--quiet', 'origin', 'main'])
    await fixtureGit(checkout, ['fetch', '--quiet', 'origin'])
    await selectors
      .autoPullStatus(page, /^Auto-pull failed: .*cannot lock ref/)
      .waitFor({ timeout: 25_000 })
    if ((await revParse(checkout, 'HEAD')) !== before)
      throw createScriptError('A failed fast-forward changed HEAD')
    await selectors.gitChangeRow(page, 'tracked.txt').waitFor()
    await step('branch-lock-failed-without-refresh')
  } finally {
    await rm(lock)
  }
}
