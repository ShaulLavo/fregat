import { ok, strictEqual } from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Page } from 'playwright'

import { committedFixture, openFixtureWorkspace } from '../fixture-workspace'
import {
  capturedTerminal,
  installCaptureTerminalNamespace,
  killCaptureTerminal,
} from '../product-terminal'
import { runPaletteCommand, selectors } from '../selectors'
import type { Scenario } from './index'

const FILE = `src/${'long-name-'.repeat(17)}target.ts`
const REFERENCE = `${FILE}:2:4`
const MARKER = 'PWD_MOVED_AFTER_OUTPUT'

export const terminalLinksAndMenu: Scenario = {
  name: 'terminal-links-and-menu',
  description:
    'Open a wrapped terminal file reference from its original directory and exercise the terminal menu.',
  requiresIsolatedServer: true,
  async run(page, { step }) {
    const fixture = await committedFixture('terminal-links')
    const prefix = `terminal-links-${crypto.randomUUID()}-`
    const terminals = new Map<string, NonNullable<ReturnType<typeof capturedTerminal>>>()
    try {
      await writeLinkFixture(fixture.path)
      await installCaptureTerminalNamespace(page, prefix)
      await page.addInitScript(() => {
        Reflect.deleteProperty(Navigator.prototype, 'gpu')
        HTMLCanvasElement.prototype.getContext = () => null
      })
      const opening = page.waitForEvent('websocket', {
        predicate: (socket) => capturedTerminal(socket.url(), prefix) !== undefined,
      })
      page.on('websocket', (socket) => {
        const terminal = capturedTerminal(socket.url(), prefix)
        if (terminal) terminals.set(terminal.socketUrl, terminal)
      })
      await openFixtureWorkspace(page, fixture.path)
      await runPaletteCommand(page, 'Show terminal')
      const socket = await opening
      const sent: string[] = []
      socket.on('framesent', ({ payload }) => {
        if (typeof payload !== 'string') sent.push(payload.toString())
      })
      await selectors.terminalInputGeneration(page).waitFor()
      await selectors.terminalLiveCanvas(page).click()
      await runShellCommand(page, 'cd nested')
      await runShellCommand(page, 'sh ../emit.sh')
      await runShellCommand(page, 'cd ..')
      await runShellCommand(page, "printf '%s%s\\n' PWD_MOVED_ AFTER_OUTPUT")
      await selectors.terminalDomRows(page).filter({ hasText: MARKER }).waitFor()
      await clickWrappedReference(page)
      await selectors.editorTab(page, path.join(fixture.path.slice(1), 'nested', FILE)).waitFor()
      strictEqual(
        await selectors.editorTab(page, path.join(fixture.path.slice(1), FILE)).count(),
        0,
      )
      await step('wrapped-reference-opens-historical-cwd')

      await openTerminalMenu(page)
      await selectors.terminalSelectAll(page).click()
      await openTerminalMenu(page)
      strictEqual(await selectors.terminalCopy(page).isEnabled(), true)
      await step('select-all-survives-menu-click')
      await selectors.terminalReset(page).click()
      await selectors.terminalDomRows(page).filter({ hasText: MARKER }).waitFor({ state: 'hidden' })
      strictEqual(sent.includes('\f'), false)
      await openTerminalMenu(page)
      const redrawn = socket.waitForEvent(
        'framesent',
        ({ payload }) => typeof payload !== 'string' && payload.toString() === '\f',
      )
      await selectors.terminalRedraw(page).click()
      await redrawn
      strictEqual(sent.filter((frame) => frame === '\f').length, 1)
      await step('reset-and-deliberate-redraw')
    } finally {
      await Promise.all(
        Array.from(terminals.values(), (terminal) => killCaptureTerminal(page.request, terminal)),
      )
      await fixture.release()
    }
  },
}

async function writeLinkFixture(fixture: string) {
  for (const [directory, contents] of [
    ['', 'decoy'],
    ['nested', 'linked'],
  ]) {
    const file = path.join(fixture, directory, FILE)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, `// ${contents}\nexport const source = '${contents}'\n`)
  }
  await writeFile(path.join(fixture, 'emit.sh'), `printf '\\nAT %s\\n' '${REFERENCE}'\n`)
}

async function runShellCommand(page: Page, command: string) {
  await page.keyboard.type(command)
  await page.keyboard.press('Enter')
}

async function clickWrappedReference(page: Page) {
  const rows = selectors.terminalDomRows(page)
  const start = rows.filter({ hasText: 'AT src/' })
  const end = rows.filter({ hasText: 'target.ts:2:4' })
  await start.waitFor()
  await end.waitFor()
  ok(
    (await start.getAttribute('data-row')) !== (await end.getAttribute('data-row')),
    'The reference wraps',
  )
  const bounds = await end.boundingBox()
  ok(bounds, 'The continuation row is visible')
  const x = bounds.x + 3
  const y = bounds.y + bounds.height / 2
  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control'
  await page.keyboard.down(modifier)
  try {
    await page.mouse.move(x, y)
    await selectors.terminalFileLink(page, REFERENCE).waitFor()
    await page.mouse.click(x, y)
  } finally {
    await page.keyboard.up(modifier)
  }
}

async function openTerminalMenu(page: Page) {
  await selectors.terminalLiveCanvas(page).click({ button: 'right' })
  await selectors.terminalSelectAll(page).waitFor()
}
