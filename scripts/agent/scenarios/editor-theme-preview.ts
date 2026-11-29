import { notEqual, ok, deepStrictEqual, strictEqual } from 'node:assert/strict'
import type { Page } from 'playwright'
import type { Scenario } from './index'
import { chords, openFileByName, paintedTokenColors, selectors, waitForApp } from '../selectors'

export const editorThemePreview: Scenario = {
  name: 'editor-theme-preview',
  description: 'Preview three syntax themes, revisit them, and cancel without changing settings.',
  async run(page, { evidence, file, step }) {
    const url = new URL(page.url())
    url.searchParams.set('editorPerfTrace', '1')
    await page.goto(url.href)
    await waitForApp(page)
    await openFileByName(page, file)
    await page.waitForTimeout(2000)
    const committedColors = await syntaxColors(page)
    await page.keyboard.press(chords.commandPalette)
    await selectors.paletteInput(page).fill('code ')
    await selectors.codeThemeOptions(page).first().waitFor()
    const ids = await selectors.codeThemeOptions(page).evaluateAll((rows) =>
      rows
        .map((row) => row.getAttribute('data-value')!.replace('color-theme:', ''))
        .filter((id) => !id.startsWith('tree-sitter'))
        .slice(0, 3),
    )
    ok(ids.length === 3, 'The picker exposes three syntax themes')
    await page.waitForTimeout(2000)
    await step('ready')
    let lastColors = ''
    for (const [index, id] of ids.concat(ids).entries()) {
      await page.evaluate(() => performance.mark('theme-preview:hover'))
      await selectors.codeThemeOption(page, id).hover()
      await page.waitForTimeout(1200)
      const colors = await syntaxColors(page)
      ok(colors, 'The background editor has painted syntax colors')
      if (index > 0) notEqual(colors, lastColors, 'The editor colors follow the highlighted theme')
      lastColors = colors
      await step(`preview-${index}-${id}`)
    }
    await page.evaluate(() => performance.mark('theme-preview:finished'))
    await page.keyboard.press('Escape')
    await page.waitForTimeout(1200)
    await step('cancelled')
    strictEqual(
      await syntaxColors(page),
      committedColors,
      'Escape restores the committed syntax colors',
    )
    const marks = await page.evaluate(() =>
      performance
        .getEntriesByType('mark')
        .filter(
          (mark) => mark.name === 'editor.worker.request' || mark.name.startsWith('theme-preview:'),
        )
        .map((mark) => ({
          name: mark.name,
          at: mark.startTime,
          detail: mark instanceof PerformanceMark ? mark.detail : null,
        })),
    )
    const steadyStart = marks.filter((mark) => mark.name === 'theme-preview:hover')[1]!.at
    const finish = marks.find((mark) => mark.name === 'theme-preview:finished')!.at
    const steadyTreeSitter = marks.filter(
      (mark) => mark.at >= steadyStart && mark.at < finish && mark.detail?.family === 'tree-sitter',
    )
    // One-shot palette preview snippets open and immediately dispose a transient session without recoloring.
    const openedIds = new Set(
      steadyTreeSitter
        .filter((mark) => mark.detail?.type === 'highlightOpen')
        .map((mark) => mark.detail?.runtimeSessionId),
    )
    const disposedIds = new Set(
      steadyTreeSitter
        .filter((mark) => mark.detail?.type === 'disposeDocument')
        .map((mark) => mark.detail?.runtimeSessionId),
    )
    const recoloredIds = new Set(
      steadyTreeSitter
        .filter((mark) => mark.detail?.type === 'highlightRecolor')
        .map((mark) => mark.detail?.runtimeSessionId),
    )
    const transientSnippetIds = new Set(
      Array.from(openedIds).filter((id) => disposedIds.has(id) && !recoloredIds.has(id)),
    )
    const requests = steadyTreeSitter.filter(
      (mark) =>
        (mark.detail.type === 'highlightRecolor' || mark.detail.type === 'highlightOpen') &&
        !transientSnippetIds.has(mark.detail.runtimeSessionId),
    )
    await evidence.json('theme-worker-requests.json', { steadyStart, finish, requests })
    ok(requests.length > 0, 'Theme switches produce worker recolors')
    ok(
      requests.every((mark) => mark.detail.type === 'highlightRecolor'),
      'Theme switches keep documents open',
    )
    const switches = marks.filter((mark) => mark.name === 'theme-preview:hover').slice(1)
    let sessions: readonly string[] | null = null
    for (const [index, hover] of switches.entries()) {
      const end = switches[index + 1]?.at ?? finish
      const switchRequests = requests.filter((mark) => mark.at >= hover.at && mark.at < end)
      const ids = switchRequests.map((mark) => mark.detail.runtimeSessionId).sort()
      ok(
        ids.every((id) => typeof id === 'string'),
        'Each recolor identifies its worker session',
      )
      strictEqual(new Set(ids).size, ids.length, 'Each session recolors once per theme switch')
      if (sessions) deepStrictEqual(ids, sessions, 'The same worker sessions survive every preview')
      sessions = ids
    }
  },
  inspect: (page) => page.evaluate('window.__editorPerfTrace.report()'),
}

async function syntaxColors(page: Page): Promise<string> {
  const colors = await paintedTokenColors(selectors.editorSurface(page).first())
  return colors.sort().join('|')
}
