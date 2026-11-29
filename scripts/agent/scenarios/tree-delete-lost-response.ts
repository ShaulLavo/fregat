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
      const handle = await open(file, 'w')
      try {
        await handle.truncate(129 * 1024 * 1024)
      } finally {
        await handle.close()
      }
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
