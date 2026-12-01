import { strictEqual } from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { Scenario } from './index'
import {
  createGitFixture,
  fixtureGit,
  openFixtureWorkspace,
  releaseFixture,
} from '../fixture-workspace'
import { focusEditor, openFileByName, runPaletteCommand, selectors } from '../selectors'

const files = ['a.txt', 'b.txt', 'c.txt']
const initial = 'renameMe\n'

export const searchReplaceRefresh: Scenario = {
  name: 'search-replace-refresh',
  description:
    'Replace a dirty open buffer and disk matches, then undo and redo the multi-file edit.',
  async run(page, { step }) {
    const fixture = await createGitFixture('search-replace-refresh')
    const originalUrl = page.url()
    try {
      await Promise.all(files.map((file) => writeFile(join(fixture, file), initial)))
      await fixtureGit(fixture, ['add', '--all'])
      await fixtureGit(fixture, ['commit', '--quiet', '-m', 'fixture'])
      await openFixtureWorkspace(page, fixture)
      await openFileByName(page, 'a.txt')
      await focusEditor(page)
      await page.keyboard.press('Control+End')
      await page.keyboard.insertText('// dirty\n')
      await selectors.sidebarTab(page, 'Search').click()
      await selectors.workspaceSearch(page).fill('renameMe')
      const first = selectors
        .searchResultTree(page)
        .getByRole('treeitem')
        .filter({ hasText: 'a.txt' })
      await first.waitFor()
      await selectors.replaceToggle(page).click()
      await selectors.replaceBox(page).fill('renamedValue')
      await step('original-matches')
      let batchCalls = 0
      await page.route('**/fs/batch-edit', async (route) => {
        batchCalls += 1
        await route.continue()
      })
      await selectors.workspaceReplaceAll(page).click()
      const previewRows = selectors.workspaceEditPreviewRows(page)
      await previewRows.last().waitFor()
      for (const row of await previewRows.all()) await row.scrollIntoViewIfNeeded()
      await step('reviewed-previews')
      await selectors.workspaceEditApplyAll(page).click()
      await selectors.textAnywhere(page, '3 matches replaced.').waitFor()
      strictEqual(batchCalls, 1, 'Multi-file replace should complete in one /fs/batch-edit RPC')
      await first.waitFor({ state: 'hidden' })
      await expectDisk(fixture, true)
      await step('replacement-settled-after-refresh')
      const undoApplied = page.waitForResponse(
        (response) => response.url().endsWith('/fs/batch-edit') && response.status() === 200,
      )
      await runPaletteCommand(page, 'Undo multi-file edit')
      await undoApplied
      strictEqual(batchCalls, 2, 'Undo should complete in one /fs/batch-edit RPC')
      await first.waitFor()
      await expectDisk(fixture, false)
      await selectors.searchSummary(page, /^3 matches in 3 files(?: ·|$)/).waitFor()
      await step('undo-restored-matches')
      const redoApplied = page.waitForResponse(
        (response) => response.url().endsWith('/fs/batch-edit') && response.status() === 200,
      )
      await runPaletteCommand(page, 'Redo multi-file edit')
      await redoApplied
      strictEqual(batchCalls, 3, 'Redo should complete in one /fs/batch-edit RPC')
      await first.waitFor({ state: 'hidden' })
      await expectDisk(fixture, true)
      await selectors.searchSummary(page, /^0 matches in 0 files(?: ·|$)/).waitFor()
      await step('redo-refreshed-matches')
    } finally {
      await page.unroute('**/fs/batch-edit')
      await page.goto(originalUrl)
      await releaseFixture(fixture)
    }
  },
}

async function expectDisk(fixture: string, replaced: boolean) {
  const contents = await Promise.all(files.map((file) => readFile(join(fixture, file), 'utf8')))
  for (const [index, content] of contents.entries()) {
    const expected =
      replaced && files[index] !== 'a.txt' ? initial.replace('renameMe', 'renamedValue') : initial
    strictEqual(content, expected)
  }
}
