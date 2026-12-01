import type { WebSocketRoute } from 'playwright'
import { ok } from 'node:assert/strict'
import {
  createGitFixture,
  fixtureGit,
  openFixtureWorkspace,
  releaseFixture,
} from '../fixture-workspace'
import { matchesOrchestrationRpc } from '../orchestration-url'
import { runPaletteCommand, selectors } from '../selectors'
import type { Scenario } from './index'

export const terminalOfflineHost: Scenario = {
  name: 'terminal-offline-host',
  description:
    'Disconnect and reconnect with a terminal open; the terminal panel stays mounted and accepts focus after reconnect.',
  async run(page, { step }) {
    const fixture = await createGitFixture('terminal-offline')
    let blocked = false
    const connection: { current: WebSocketRoute | null } = { current: null }
    await page.routeWebSocket(matchesOrchestrationRpc, (socket) => {
      if (blocked) return void socket.close({ code: 1001, reason: 'Fixture connection offline' })
      connection.current = socket
      socket.connectToServer()
    })
    await page.reload()
    try {
      await fixtureGit(fixture, ['commit', '--quiet', '-m', 'initial'])
      await openFixtureWorkspace(page, fixture)
      await runPaletteCommand(page, 'Show terminal')
      const terminal = selectors.terminalSurface(page).first()
      const canvas = selectors.terminalLiveCanvas(page).first()
      await canvas.waitFor()
      const panel = await terminal.evaluateHandle((node) => node)
      await step('terminal-online')
      blocked = true
      await page.context().setOffline(true)
      if (connection.current)
        await connection.current.close({ code: 1001, reason: 'Fixture connection offline' })
      await terminal
        .getByRole('status')
        .filter({ hasText: 'is unreachable' })
        .waitFor({ timeout: 12_000 })
      ok(
        await panel.evaluate((node) => node.isConnected),
        'Terminal panel stays mounted while unavailable',
      )
      await step('terminal-unavailable')
      blocked = false
      await page.context().setOffline(false)
      await terminal
        .getByRole('status')
        .filter({ hasText: 'is unreachable' })
        .waitFor({ state: 'hidden', timeout: 20_000 })
      await canvas.waitFor()
      ok(await panel.evaluate((node) => node.isConnected), 'Reconnect keeps the terminal panel')
      await canvas.click()
      ok(
        await canvas.evaluate((node) =>
          node.closest('.font-mono')?.contains(document.activeElement),
        ),
        'Reconnected terminal accepts focus',
      )
      await step('terminal-reconnected')
    } finally {
      blocked = false
      await page.context().setOffline(false)
      await releaseFixture(fixture)
    }
  },
}
