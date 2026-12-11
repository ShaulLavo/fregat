import { notEqual, ok, deepStrictEqual, strictEqual } from 'node:assert/strict'
import type { Page } from 'playwright'
import {
  observeTreeSitterWorkerRequests,
  type ObservedTreeSitterWorkerRequest,
} from '../observe-tree-sitter-requests'
import type { Scenario } from './index'
import { chords, openFileByName, paintedTokenColors, selectors, waitForApp } from '../selectors'

const WORKER_REQUESTS_KEY = '__themePreviewWorkerRequests'

export const editorThemePreview: Scenario = {
  name: 'editor-theme-preview',
  description: 'Preview three syntax themes, revisit them, and cancel without changing settings.',
  async run(page, { evidence, file, step }) {
    const url = new URL(page.url())
    url.searchParams.set('editorPerfTrace', '1')
    await page.addInitScript(observeTreeSitterWorkerRequests, WORKER_REQUESTS_KEY)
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
    const sequence = ids.concat(ids)
    for (const [index, id] of sequence.entries()) {
      await page.evaluate(
        (themeId) => performance.mark('theme-preview:hover', { detail: themeId }),
        id,
      )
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
        .filter((mark) => mark.name.startsWith('theme-preview:'))
        .map((mark) => ({
          name: mark.name,
          at: mark.startTime,
          detail: mark instanceof PerformanceMark ? mark.detail : null,
        })),
    )
    const workerRequests = await page.evaluate(
      (storageKey) =>
        (Reflect.get(globalThis, storageKey) as
          | readonly ObservedTreeSitterWorkerRequest[]
          | undefined) ?? [],
      WORKER_REQUESTS_KEY,
    )
    const steadyStart = marks.filter((mark) => mark.name === 'theme-preview:hover')[1]!.at
    const finish = marks.find((mark) => mark.name === 'theme-preview:finished')!.at
    const steadyTreeSitter = workerRequests.filter(
      (request) => request.at >= steadyStart && request.at < finish,
    )
    // One-shot palette preview snippets parse and immediately dispose a transient session without range recolors.
    const openedIds = new Set(
      steadyTreeSitter
        .filter((request) => request.type === 'parse')
        .map((request) => request.runtimeSessionId),
    )
    const disposedIds = new Set(
      steadyTreeSitter
        .filter((request) => request.type === 'disposeDocument')
        .map((request) => request.runtimeSessionId),
    )
    const recoloredIds = new Set(
      steadyTreeSitter
        .filter((request) => request.type === 'queryRange')
        .map((request) => request.runtimeSessionId),
    )
    const transientSnippetIds = new Set(
      Array.from(openedIds).filter((id) => disposedIds.has(id) && !recoloredIds.has(id)),
    )
    const requests = steadyTreeSitter.filter(
      (request) =>
        (request.type === 'queryRange' || request.type === 'parse') &&
        !transientSnippetIds.has(request.runtimeSessionId),
    )
    await evidence.json('theme-worker-requests.json', { steadyStart, finish, requests })
    ok(requests.length > 0, 'Theme switches produce Tree-sitter range recolors')
    ok(
      requests.every((request) => request.type === 'queryRange'),
      'Theme switches keep documents open without re-parsing',
    )
    const switches = marks.filter((mark) => mark.name === 'theme-preview:hover').slice(1)
    let sessions: readonly string[] | null = null
    for (const [index, hover] of switches.entries()) {
      const end = switches[index + 1]?.at ?? finish
      const expectedThemeId = typeof hover.detail === 'string' ? hover.detail : null
      const switchRequests = requests.filter(
        (request) => request.at >= hover.at && request.at < end,
      )
      ok(switchRequests.length > 0, 'Each theme preview triggers a worker recolor')
      ok(
        switchRequests.every(
          (request) =>
            request.themeName === expectedThemeId &&
            typeof request.themeRevision === 'string' &&
            request.themeRevision.length > 0,
        ),
        'Each range recolor carries the hovered theme identity',
      )
      const sessionIds = Array.from(
        new Set(
          switchRequests
            .map((request) => request.runtimeSessionId)
            .filter((id): id is string => typeof id === 'string'),
        ),
      )
      sessionIds.sort()
      strictEqual(
        sessionIds.length,
        new Set(switchRequests.map((request) => request.runtimeSessionId)).size,
        'Each range recolor identifies its worker session',
      )
      if (sessions)
        deepStrictEqual(sessionIds, sessions, 'The same worker sessions survive every preview')
      sessions = sessionIds
    }
  },
  inspect: (page) => page.evaluate('window.__editorPerfTrace.report()'),
}

async function syntaxColors(page: Page): Promise<string> {
  const colors = await paintedTokenColors(selectors.editorSurface(page).first())
  return colors.toSorted().join('|')
}
