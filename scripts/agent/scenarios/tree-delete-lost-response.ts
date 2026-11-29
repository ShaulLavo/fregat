import { ok, rejects } from 'node:assert/strict'
import { open, stat } from 'node:fs/promises'
import path from 'node:path'
import { committedFixture, openFixtureWorkspace } from '../fixture-workspace'
import { selectors } from '../selectors'
import type { Scenario } from './index'

export const treeDeleteLostResponse: Scenario = {
  name: 'tree-delete-lost-response',
  description:
    'Permanently delete two files. The first target must settle and the batch must advance when its reply and stat are lost.',
  requiresIsolatedServer: true,
  async run(page, { step }) {
    const fixture = await committedFixture('tree-delete-lost-response')
    const target = 'large.bin'
    const file = path.join(fixture.path, target)
    try {
      await createSparseFile(file)
      await openFixtureWorkspace(page, fixture.path)
      let dropped = false
      let statDropped = false
      let droppedPath: string | undefined
      await page.route(/\/fs\/stat\?/, (route) => {
        const path = new URL(route.request().url()).searchParams.get('path')
        if (!dropped || path !== droppedPath) return route.continue()
        statDropped = true
        return route.abort('connectionreset')
      })
      await page.route(
        '**/fs/delete',
        async (route) => {
          const response = await route.fetch()
          ok(response.ok(), 'The delete committed before its response was lost')
          droppedPath = route.request().postDataJSON().path
          dropped = true
          await route.abort('connectionreset')
        },
        { times: 1 },
      )

      const row = selectors.treeItem(page, target)
      const secondRow = selectors.treeItem(page, 'a.txt')
      await row.click()
      await secondRow.click({ modifiers: ['Control'] })
      await page.keyboard.press('Delete')
      const confirm = selectors.confirmTreeDelete(page)
      await confirm.click()
      await selectors.confirmPermanentTreeDelete(page).waitFor()
      await step('permanent-delete-confirmation')
      await confirm.click()

      await confirm.waitFor({ state: 'hidden' })
      await row.waitFor({ state: 'hidden' })
      await secondRow.waitFor({ state: 'hidden' })
      ok(dropped, 'The browser dropped the delete response')
      ok(statDropped, 'The browser dropped the direct filesystem check')
      await rejects(stat(file), { code: 'ENOENT' })
      await rejects(stat(path.join(fixture.path, 'a.txt')), { code: 'ENOENT' })
      ok((await selectors.toast(page, 'Could not reach the server.').count()) === 0)
      await step('tree-confirmed-delete-after-response-loss')
    } finally {
      await fixture.release()
    }
  },
}

export const treeDeleteConfirmationDeadline: Scenario = {
  name: 'tree-delete-confirmation-deadline',
  description:
    'Hold a permanent delete confirmation and verify another tree edit works after its deadline.',
  requiresIsolatedServer: true,
  async run(page, { step }) {
    const fixture = await committedFixture('tree-delete-deadline')
    const release = Promise.withResolvers<void>()
    const listing = Promise.withResolvers<void>()
    const file = path.join(fixture.path, 'large.bin')
    try {
      await createSparseFile(file)
      await openFixtureWorkspace(page, fixture.path)
      await holdDeleteConfirmation(page, release.promise, listing.resolve)
      await selectors.treeItem(page, 'large.bin').click()
      await selectors.treeItem(page, 'a.txt').click({ modifiers: ['Control'] })
      await page.keyboard.press('Delete')
      await selectors.confirmTreeDelete(page).click()
      await selectors.confirmPermanentTreeDelete(page).click()
      await listing.promise
      await step('confirmation-in-flight')
      const cancel = selectors.cancelTreeDelete(page)
      await cancel.and(page.locator(':enabled')).waitFor({ timeout: 16_000 })
      await step('deadline-released-reservation')
      await cancel.click()
      await rejects(stat(file), { code: 'ENOENT' })
      await stat(path.join(fixture.path, 'a.txt'))
      release.resolve()

      await selectors.treeItem(page, 'a.txt').focus()
      await page.keyboard.press('F2')
      const input = selectors.treeRenameInput(page)
      await input.fill('after-deadline.txt')
      const finalized = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === '/fs/workspace-edit/finalize' && response.ok(),
      )
      await input.press('Enter')
      await finalized
      await selectors.treeItem(page, 'after-deadline.txt').waitFor()
      await stat(path.join(fixture.path, 'after-deadline.txt'))
      await step('next-workspace-edit-committed')
    } finally {
      release.resolve()
      await fixture.release()
    }
  },
}

async function holdDeleteConfirmation(
  page: import('playwright').Page,
  release: Promise<void>,
  held: () => void,
) {
  let droppedPath: string | undefined
  let statDropped = false
  await page.route(
    '**/fs/delete',
    async (route) => {
      const response = await route.fetch()
      ok(response.ok(), 'The delete committed before its response was lost')
      droppedPath = route.request().postDataJSON().path
      await route.abort('connectionreset')
    },
    { times: 1 },
  )
  await page.route(/\/fs\/stat\?/, (route) => {
    const requestedPath = new URL(route.request().url()).searchParams.get('path')
    if (requestedPath !== droppedPath) return route.continue()
    statDropped = true
    return route.abort('connectionreset')
  })
  await page.route(/\/fs\/tree\?/, async (route) => {
    if (statDropped) {
      held()
      await release
    }
    await route.continue().catch(() => undefined)
  })
}

async function createSparseFile(file: string) {
  const handle = await open(file, 'w')
  try {
    await handle.truncate(129 * 1024 * 1024)
  } finally {
    await handle.close()
  }
}
