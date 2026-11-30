import { ok, strictEqual } from 'node:assert/strict'
import { utimes } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { checkoutRoot } from '../paths'
import { openFileByName, selectors, waitForApp } from '../selectors'
import type { Scenario } from './index'

const inspection = new WeakMap<object, unknown>()
const webRequire = createRequire(path.join(checkoutRoot, 'apps/web/package.json'))

export const devPackageUpdates: Scenario = {
  name: 'dev-package-updates',
  requiresIsolatedServer: true,
  description:
    'Verify consumer reloads restore the editor and terminal while installed package artifacts stay inert.',
  inspect: async (page) => inspection.get(page) ?? null,
  async run(page, { file, step }) {
    const events: { file: string; before: number; after: number; connection: number }[] = []
    const hmr: unknown[] = []
    inspection.set(page, { events, hmr })
    const waitForModules = trackModules(page)
    let documentRevision = 0
    const connections: {
      documentRevision: number
      ready: boolean
      closed: boolean
      output: string
    }[] = []
    page.on('request', (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame())
        documentRevision += 1
    })
    const currentConnection = () => {
      const connection = connections.at(-1)
      if (connection?.documentRevision === documentRevision && !connection.closed) return connection
    }
    const hasTerminalOutput = () => {
      const connection = currentConnection()
      return (
        connection?.ready === true && /(?:^|\r?\n)DEV_PACKAGE_REPLAY\r?\n/.test(connection.output)
      )
    }
    page.on('websocket', (socket) => {
      if (!new URL(socket.url()).pathname.endsWith('/terminal')) {
        if (new URL(socket.url()).host !== new URL(page.url()).host) return
        socket.on('framereceived', ({ payload }) => {
          if (typeof payload === 'string') hmr.push(JSON.parse(payload))
        })
        return
      }
      const connection = { documentRevision, ready: false, closed: false, output: '' }
      connections.push(connection)
      socket.on('close', () => {
        connection.closed = true
      })
      socket.on('framereceived', ({ payload }) => {
        if (typeof payload !== 'string') {
          connection.output += payload.toString('utf8')
          return
        }
        if (JSON.parse(payload).type === 'ready') connection.ready = true
      })
    })
    await page.reload()
    await waitForApp(page)
    await openFileByName(page, file)
    await selectors.terminalSurface(page).first().waitFor()
    await waitForTerminal(page, () => currentConnection()?.ready === true)
    await selectors
      .terminalSurface(page)
      .first()
      .click({ position: { x: 100, y: 60 } })
    await page.keyboard.type("printf '\\nDEV_PACKAGE_REPLAY\\n'")
    await page.keyboard.press('Enter')
    await waitForTerminal(page, hasTerminalOutput)
    await waitForModules()
    const startupReloads = hmr.filter(
      (event) =>
        typeof event === 'object' && event !== null && Reflect.get(event, 'type') === 'full-reload',
    ).length
    strictEqual(startupReloads, 0, 'Cold dependency loading must avoid optimizer page reloads')
    await step('mounted-editor-and-terminal')
    for (const relative of [
      'apps/web/src/features/editor/components/editor.tsx',
      'apps/web/src/features/terminal/components/panel.tsx',
    ]) {
      const before = await page.evaluate(() => performance.timeOrigin)
      const source = path.join(checkoutRoot, relative)
      const modulePath = relative.slice('apps/web'.length)
      const origin = new URL(page.url()).origin
      const loaded = page.waitForResponse((response) => {
        const url = new URL(response.url())
        return response.ok() && url.origin === origin && url.pathname === modulePath
      })
      const changedAt = new Date()
      await Promise.all([loaded, utimes(source, changedAt, changedAt)])
      await selectors.editorInput(page).first().waitFor({ timeout: 30_000 })
      await selectors.terminalSurface(page).first().locator('canvas').first().waitFor()
      await waitForTerminal(page, hasTerminalOutput)
      await waitForModules()
      const after = await page.evaluate(() => performance.timeOrigin)
      events.push({ file: relative, before, after, connection: connections.length })
      await step(`updated-${events.length}`)
    }
    for (const specifier of ['@singapore-editor/react', 'ghostty-webgpu']) {
      const before = await page.evaluate(() => performance.timeOrigin)
      const now = new Date()
      await utimes(webRequire.resolve(specifier), now, now)
      await page.waitForTimeout(1500)
      strictEqual(
        await page.evaluate(() => performance.timeOrigin),
        before,
        `Installed ${specifier} artifacts must leave the page running`,
      )
    }
    inspection.set(page, {
      events,
      hmr,
      startupReloads,
      connections: connections.length,
      installedArtifactReload: false,
    })
    await step('installed-artifacts-ignored')
  },
}

async function waitForTerminal(page: Parameters<Scenario['run']>[0], condition: () => boolean) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (condition()) return
    await page.waitForTimeout(100)
  }
  ok(condition(), 'The terminal must connect and replay its output')
}

function trackModules(page: Parameters<Scenario['run']>[0]) {
  const pending = new Set<import('playwright').Request>()
  let lastActivity = Date.now()
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) return
    // A full reload discards outstanding requests from the old document.
    pending.clear()
    lastActivity = Date.now()
  })
  page.on('request', (request) => {
    if (request.resourceType() !== 'script') return
    if (new URL(request.url()).host !== new URL(page.url()).host) return
    pending.add(request)
    lastActivity = Date.now()
  })
  const settled = (request: import('playwright').Request) => {
    if (!pending.delete(request)) return
    lastActivity = Date.now()
  }
  page.on('requestfinished', settled)
  page.on('requestfailed', settled)
  return async () => {
    for (let attempt = 0; attempt < 300; attempt++) {
      if (pending.size === 0 && Date.now() - lastActivity >= 1000) return
      await page.waitForTimeout(100)
    }
    ok(
      pending.size === 0 && Date.now() - lastActivity >= 1000,
      'Source module requests must settle before the next update',
    )
  }
}
