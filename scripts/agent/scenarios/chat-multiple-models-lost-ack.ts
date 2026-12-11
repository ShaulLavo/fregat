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
const OWNER_REPLACED_PROMPT = 'Continue the same draft after the transport changes.'

type RpcFrame = {
  kind?: string
  method?: string
  requestId?: string
  command?: { sessionId?: string }
}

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
    'Drop the second model reply and hold its snapshot. Replay confirms delivery and each model runs once.',
  fixture: new URL('../fixtures/native-codex.mjs', import.meta.url),
  prepareWorktree: () => draftFixture('multiple-models-lost-ack'),
  drive: verifyDelivery,
})

export const chatMultipleModelsOwnerReplaced = isolatedNativeScenario({
  name: 'chat-multiple-models-owner-replaced',
  description:
    'Replace the live chat transport during the second model start, then retry the remaining model.',
  fixture: new URL('../fixtures/native-codex.mjs', import.meta.url),
  prepareWorktree: () => draftFixture('multiple-models-owner-replaced'),
  drive: verifyOwnerReplacement,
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
  let lostSessionId: string | undefined
  let snapshotHeld = false
  const releaseSnapshot = Promise.withResolvers<void>()
  await page.route(/\/orchestration\/session-detail(?:\?|$)/, async (route) => {
    if (new URL(route.request().url()).searchParams.get('sessionId') === lostSessionId) {
      snapshotHeld = true
      await releaseSnapshot.promise
    }
    await route.continue()
  })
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
        lostSessionId = request.command?.sessionId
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
  await selectTwoModels(page)

  let started: Awaited<ReturnType<typeof startedSessions>> = []
  try {
    await sendPrompt(page, PROMPT)
    started = await startedSessions(page, orchestration, { count: 2, projectId, sessionId })
    ok(dropped, 'The second start reply was dropped and its socket closed')
    strictEqual(started.length, 2)
    await selectors.chatUserMessages(page).getByText(PROMPT).waitFor({ timeout: 30_000 })
    await selectors.chatComposerSurface(page).getByText(PROMPT).waitFor({ state: 'detached' })
    ok(snapshotHeld, 'Replay confirmed the second model while its snapshot was held')
    await expectModelStarts(root, previousStarts)
    await step('both-models-confirmed-after-response-loss')
  } finally {
    releaseSnapshot.resolve()
    await releaseStartedSessions(page, orchestration, started)
  }
}

async function verifyOwnerReplacement(
  page: Parameters<typeof verifyDelivery>[0],
  {
    step,
    orchestration,
    sessionId,
    projectId,
    providerInstanceId,
    root,
  }: Parameters<typeof verifyDelivery>[1],
) {
  const previousStarts = (await nativeLog(root)).filter(
    (entry) => entry.event === 'turn/start',
  ).length
  let intercepted = false
  const secondModelStarted = Promise.withResolvers<unknown>()
  const retried = Promise.withResolvers<unknown>()
  await page.routeWebSocket(/\/orchestration\/rpc/, (socket) => {
    const server = socket.connectToServer()
    socket.onMessage((message) => {
      const request = frame(message)
      const mini =
        request?.method === 'dispatchCommand' &&
        JSON.stringify(request.command).includes('"model":"gpt-5.5-mini"')
      if (mini && !intercepted) {
        intercepted = true
        secondModelStarted.resolve(request.command)
        return
      }
      if (mini) retried.resolve(request.command)
      server.send(message)
    })
  })
  await page.reload()
  await selectors.chatMessage(page).waitFor()
  await openIsolatedDraft(page, { orchestration, projectId, providerInstanceId })
  await selectTwoModels(page)
  await sendPrompt(page, OWNER_REPLACED_PROMPT)
  let started = await startedSessions(page, orchestration, { count: 1, projectId, sessionId })
  try {
    const originalCommand = await secondModelStarted.promise
    await replaceTransport(page, new URL(orchestration).origin)
    await selectors
      .modelPickerTrigger(page)
      .getByText('gpt-5.5-mini', { exact: true })
      .waitFor({ timeout: 10_000 })
    strictEqual(
      await selectors.modelPickerTrigger(page).getByText('+1', { exact: true }).count(),
      0,
    )
    await step('only-unconfirmed-model-remains')

    await selectors.chatSend(page).click()
    started = await startedSessions(page, orchestration, { count: 2, projectId, sessionId })
    strictEqual(started.length, 2)
    await selectors.chatUserMessages(page).getByText(OWNER_REPLACED_PROMPT).waitFor()
    deepStrictEqual(await retried.promise, originalCommand)
    await expectModelStarts(root, previousStarts)
    await step('same-draft-resumed-on-new-transport')
  } finally {
    await releaseStartedSessions(page, orchestration, started)
  }
}

async function selectTwoModels(page: Parameters<typeof verifyDelivery>[0]) {
  await selectors.modelPickerTrigger(page).click()
  await selectors.modelPickerPanel(page).waitFor({ timeout: 10_000 })
  await selectors.modelPickerOption(page, 'gpt-5.5-mini').click({ modifiers: ['Shift'] })
  await page.keyboard.press('Escape')
  await selectors.modelPickerTrigger(page).getByText('+1', { exact: true }).waitFor()
}

export async function replaceTransport(page: Parameters<typeof verifyDelivery>[0], origin: string) {
  await page.evaluate(async (apiOrigin) => {
    const ownersPath = '/src/lib/chat-session/state/active-transports.ts'
    const transportPath = '/src/lib/chat-session/state/session-runtime.ts'
    const owners = await import(ownersPath)
    const { createChatSessionRuntime } = await import(transportPath)
    owners.registerChatTransport(createChatSessionRuntime(apiOrigin))
  }, origin)
}

async function expectModelStarts(root: string, previousStarts: number) {
  let starts: Awaited<ReturnType<typeof nativeLog>> = []
  for (let attempt = 0; attempt < 100 && starts.length < 2; attempt += 1) {
    starts = (await nativeLog(root))
      .filter((entry) => entry.event === 'turn/start')
      .slice(previousStarts)
    if (starts.length < 2) await Bun.sleep(200)
  }
  deepStrictEqual(starts.map((entry) => entry.model).toSorted(), ['gpt-5.5', 'gpt-5.5-mini'])
}
