import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict'

import { selectors } from '../selectors'
import {
  draftFixture,
  openIsolatedDraft,
  releaseStartedSessions,
  startedSessions,
} from './draft-sessions'
import { isolatedNativeScenario, nativeLog, sendPrompt } from './native-provider-verification'

const PROMPT = 'Compare these two models, one reply lost.'

type RpcFrame = { kind?: string; method?: string; requestId?: string; command?: unknown }

function frame(message: string | Buffer): RpcFrame | null {
  try {
    return JSON.parse(String(message)) as RpcFrame
  } catch {
    return null
  }
}

export const chatMultipleModelsLostAck = isolatedNativeScenario({
  name: 'chat-multiple-models-lost-ack',
  description:
    'Send a draft to two models and drop the second reply. The session projection confirms delivery and each model runs once.',
  fixture: new URL('../fixtures/native-codex.mjs', import.meta.url),
  prepareWorktree: () => draftFixture('multiple-models-lost-ack'),
  drive: verifyDelivery,
})

async function verifyDelivery(
  page: Parameters<Parameters<typeof isolatedNativeScenario>[0]['drive']>[0],
  {
    step,
    orchestration,
    sessionId,
    projectId,
    providerInstanceId,
    root,
  }: Parameters<Parameters<typeof isolatedNativeScenario>[0]['drive']>[1],
) {
  const previousStarts = (await nativeLog(root)).filter(
    (entry) => entry.event === 'turn/start',
  ).length
  let dropped = false
  await page.routeWebSocket(/\/orchestration\/rpc/, (socket) => {
    const server = socket.connectToServer()
    const withheld = new Set<string>()
    socket.onMessage((message) => {
      const request = frame(message)
      const mini =
        request?.method === 'dispatchCommand' &&
        JSON.stringify(request.command).includes('"model":"gpt-5.5-mini"')
      if (mini && !dropped && request?.requestId) {
        dropped = true
        withheld.add(request.requestId)
      }
      server.send(message)
    })
    server.onMessage((message) => {
      const response = frame(message)
      if (response?.kind === 'response' && response.requestId && withheld.has(response.requestId)) {
        withheld.delete(response.requestId)
        void socket.close({ code: 1011, reason: 'lost acknowledgment' })
        return
      }
      socket.send(message)
    })
  })
  // A route applies to sockets opened after it; the reload reopens the orchestration socket.
  await page.reload()
  await selectors.chatMessage(page).waitFor()
  await openIsolatedDraft(page, { orchestration, projectId, providerInstanceId })
  await selectors.modelPickerTrigger(page).click()
  await selectors.modelPickerPanel(page).waitFor({ timeout: 10_000 })
  await selectors.modelPickerOption(page, 'gpt-5.5-mini').click({ modifiers: ['Shift'] })
  await page.keyboard.press('Escape')
  await selectors.modelPickerTrigger(page).getByText('+1', { exact: true }).waitFor()

  await sendPrompt(page, PROMPT)
  const started = await startedSessions(page, orchestration, { count: 2, projectId, sessionId })
  try {
    ok(dropped, 'The second start reply was dropped and its socket closed')
    strictEqual(started.length, 2)
    await selectors.chatUserMessages(page).getByText(PROMPT).waitFor({ timeout: 30_000 })
    await selectors.chatComposerSurface(page).getByText(PROMPT).waitFor({ state: 'detached' })
    await expectModelStarts(root, previousStarts)
    await step('both-models-confirmed-after-response-loss')
  } finally {
    await releaseStartedSessions(page, orchestration, started)
  }
}

async function expectModelStarts(root: string, previousStarts: number) {
  let starts: Awaited<ReturnType<typeof nativeLog>> = []
  for (let attempt = 0; attempt < 100 && starts.length < 2; attempt += 1) {
    starts = (await nativeLog(root))
      .filter((entry) => entry.event === 'turn/start')
      .slice(previousStarts)
    if (starts.length < 2) await Bun.sleep(200)
  }
  deepStrictEqual(starts.map((entry) => entry.model).sort(), ['gpt-5.5', 'gpt-5.5-mini'])
}
