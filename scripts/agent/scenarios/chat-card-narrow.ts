import { ok } from 'node:assert/strict'
import type { Page } from 'playwright'
import { selectors } from '../selectors'
import type { Scenario } from './index'

const SESSION_SCAN_LIMIT = 12

export const chatCardNarrow: Scenario = {
  name: 'chat-card-narrow',
  description: 'A narrow chat stage keeps the changed-files counts clear of the diff buttons.',
  async run(page, { step }) {
    await selectors.workspaceMode(page, 'Chat').click()
    ok(await openSessionWithCard(page), 'No session in the rail shows a changed-files card')
    const git = selectors.chatToolTab(page, 'Git')
    await git.waitFor({ timeout: 20_000 })
    if (!(await selectors.gitPanel(page).isVisible())) await git.click()
    await selectors.changedFilesViewDiff(page).scrollIntoViewIfNeeded()
    await step('wide')

    await shrinkStage(page)
    await selectors.changedFilesViewDiff(page).scrollIntoViewIfNeeded()
    await step('narrow')
    await expectNoOverlap(page)
  },
}

/** Drags the stage/tool split as far left as the stage will go. */
async function shrinkStage(page: Page) {
  const handle = await selectors.chatToolsHandle(page).boundingBox()
  ok(handle, 'The chat stage must have a tool split to drag')
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2)
  await page.mouse.down()
  await page.mouse.move(80, handle.y + handle.height / 2, { steps: 20 })
  await page.mouse.up()
  await page.waitForTimeout(300)
}

async function expectNoOverlap(page: Page) {
  const stat = await selectors.changedFilesStat(page).boundingBox()
  const viewDiff = await selectors.changedFilesViewDiff(page).boundingBox()
  ok(stat && viewDiff, 'The card must show both its counts and its diff button')
  // Wrapping to a second row is a fine answer; painting over the button is not.
  const overlaps =
    stat.x < viewDiff.x + viewDiff.width &&
    viewDiff.x < stat.x + stat.width &&
    stat.y < viewDiff.y + viewDiff.height &&
    viewDiff.y < stat.y + stat.height
  ok(!overlaps, `Counts ${JSON.stringify(stat)} overlap View diff ${JSON.stringify(viewDiff)}`)
}

async function openSessionWithCard(page: Page) {
  const sessions = selectors.sessionRows(page)
  await sessions.first().waitFor({ timeout: 20_000 })
  const count = Math.min(await sessions.count(), SESSION_SCAN_LIMIT)

  for (let index = 0; index < count; index += 1) {
    await sessions.nth(index).click()
    const shown = await selectors
      .changedFilesViewDiff(page)
      .waitFor({ timeout: 2_000 })
      .then(() => true)
      .catch(() => false)
    if (shown) return true
  }

  return false
}
