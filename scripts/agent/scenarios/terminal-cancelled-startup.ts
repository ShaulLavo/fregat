import { ok, strictEqual } from 'node:assert/strict'
import type { Page, Request, Route, WebSocket } from 'playwright'
import { runPaletteCommand, selectors } from '../selectors'
import type { Scenario } from './index'

const checkoutRoute = '**/orchestration/commands**'
const historyWarning = 'Terminal output could not be saved for reconnect.'

export const terminalCancelledStartup: Scenario = {
  name: 'terminal-cancelled-startup',
  description:
    'Recover a cancelled checkout and restore the same terminal twice, including while hidden.',
  requiresIsolatedServer: true,
  async run(page, { step }) {
    await selectors.workspaceMode(page, 'Workbench').click()
    await runPaletteCommand(page, 'Show terminal')
    await selectors.terminalLiveCanvas(page).waitFor()

    const sockets: WebSocket[] = []
    page.on('websocket', (socket) => {
      if (new URL(socket.url()).pathname.endsWith('/terminal')) sockets.push(socket)
    })
    await cancelCheckout(page, step)
    const original = sockets.at(-1)
    ok(original, 'The restored checkout opens a terminal')
    await printMarker(page, original, 'START')
    await step('restored-terminal-startup')

    const first = await restoreTerminal(page, original)
    await printMarker(page, first, 'VISIBLE')
    await step('restored-live-terminal')

    await selectors.bottomTab(page, 'Problems').click()
    const second = await restoreTerminal(page, first)
    await selectors.bottomTab(page, 'Terminal').click()
    await printMarker(page, second, 'HIDDEN')
    strictEqual(sockets.length, 3, 'Duplicate pageshow events do not start extra sockets')
    await step('restored-hidden-terminal')
    await verifyStartupRetry(page, second, step)
  },
}

async function verifyStartupRetry(
  page: Page,
  current: WebSocket,
  step: (label: string) => Promise<void>,
) {
  await page.evaluate((warning) => {
    const NativeWebSocket = window.WebSocket
    let held = false
    let sendWarning: (() => void) | undefined
    window.addEventListener('terminal-verification-warning', () => sendWarning?.())
    window.WebSocket = class extends NativeWebSocket {
      private readonly holdMessages: boolean

      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols)
        const terminal = new URL(url, location.href).pathname.endsWith('/terminal')
        this.holdMessages = !held && terminal
        if (terminal) {
          sendWarning = () => {
            this.dispatchEvent(
              new MessageEvent('message', {
                data: JSON.stringify({ type: 'warning', message: warning }),
              }),
            )
          }
        }
        if (this.holdMessages) held = true
      }

      override addEventListener(
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions,
      ) {
        if (this.holdMessages && type === 'message') return
        super.addEventListener(type, listener, options)
      }
    }
  }, historyWarning)
  await restoreTerminal(page, current)
  const retry = selectors.terminalRetryConnection(page)
  await retry.waitFor({ timeout: 20_000 })
  await selectors.terminalOpening(page).waitFor({ state: 'hidden' })
  await step('startup-timeout')
  const [resumed] = await Promise.all([
    page.waitForEvent('websocket', {
      predicate: (socket) => new URL(socket.url()).pathname.endsWith('/terminal'),
    }),
    retry.click(),
  ])
  strictEqual(
    new URL(resumed.url()).searchParams.get('terminalId'),
    new URL(current.url()).searchParams.get('terminalId'),
  )
  await printMarker(page, resumed, 'RETRIED')
  await step('reconnected-after-timeout')
  await page.evaluate(() => window.dispatchEvent(new Event('terminal-verification-warning')))
  await selectors.terminalAdvisory(page, historyWarning).waitFor()
  await printMarker(page, resumed, 'AFTER_WARNING')
  await step('connected-terminal-warning')
}

async function cancelCheckout(page: Page, step: (label: string) => Promise<void>) {
  const release = Promise.withResolvers<void>()
  const holdCheckout = async (route: Route) => {
    if (!isCheckoutRequest(route.request())) return route.continue()
    await release.promise
    await route.continue().catch(() => undefined)
  }
  await page.route(checkoutRoute, holdCheckout)
  try {
    await Promise.all([
      page.waitForRequest(isCheckoutRequest),
      page.reload({ waitUntil: 'domcontentloaded' }),
    ])
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')))
    await selectors.terminalLiveCanvas(page).waitFor({ state: 'hidden' })
    strictEqual(await page.getByText('CancelledError', { exact: true }).count(), 0)
    await step('cancelled-checkout')
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
  } finally {
    release.resolve()
    await page.unroute(checkoutRoute, holdCheckout)
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
  }
  await selectors.terminalLiveCanvas(page).waitFor()
}

function isCheckoutRequest(request: Request) {
  return (
    request.method() === 'POST' &&
    new URL(request.url()).pathname.endsWith('/orchestration/commands') &&
    request.postDataJSON()?.type === 'project.create'
  )
}

async function restoreTerminal(page: Page, current: WebSocket) {
  const departed = current.waitForEvent('close')
  const opening = page.waitForEvent('websocket', {
    predicate: (socket) => new URL(socket.url()).pathname.endsWith('/terminal'),
  })
  await page.evaluate(() => {
    window.dispatchEvent(new Event('pagehide'))
    window.dispatchEvent(new Event('pageshow'))
    window.dispatchEvent(new Event('pageshow'))
  })
  const [socket] = await Promise.all([opening, departed])
  strictEqual(
    new URL(socket.url()).searchParams.get('terminalId'),
    new URL(current.url()).searchParams.get('terminalId'),
  )
  return socket
}

async function printMarker(page: Page, socket: WebSocket, label: string) {
  const id = crypto.randomUUID()
  let output = ''
  const marker = socket.waitForEvent('framereceived', (event) => {
    if (typeof event.payload === 'string') return false
    output += event.payload.toString()
    return output.includes(`TERMINAL_${label}_${id}`)
  })
  await selectors.terminalLiveCanvas(page).click()
  await page.keyboard.type(`printf '\\nTERMINAL_%s_%s\\n' '${label}' '${id}'`)
  await page.keyboard.press('Enter')
  await marker
}
