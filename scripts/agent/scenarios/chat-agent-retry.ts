import { notStrictEqual, strictEqual } from 'node:assert/strict'
import type { Page } from 'playwright'
import type { SessionTurnStartCommand } from '../../../packages/contracts/src/index'
import { selectors } from '../selectors'
import { replaceTransport } from './chat-multiple-models-lost-ack'
import { dispatch, readShell } from './chat-verification'
import { draftFixture, openIsolatedDraft, routeDraftStarts } from './draft-sessions'
import { isolatedNativeScenario, sendPrompt, writeSettings } from './native-provider-verification'

const PROMPT = 'Retry this draft using the selected agent.'
const REFUSAL = 'The fixture refused this draft.'

export const chatRejectedAgentRetry = agentRetryScenario('rejected')
export const chatAmbiguousAgentRetry = agentRetryScenario('ambiguous')

function agentRetryScenario(mode: 'rejected' | 'ambiguous') {
  return isolatedNativeScenario({
    name: `chat-agent-retry-${mode}`,
    description:
      'Retry a draft after an explicit agent re-selection and verify the submitted command.',
    fixture: new URL('../fixtures/native-codex.mjs', import.meta.url),
    prepareWorktree: () => draftFixture(`agent-retry-${mode}`),
    async drive(page, { orchestration, projectId, step }) {
      const providers = [`mock-a-${crypto.randomUUID()}`, `mock-b-${crypto.randomUUID()}`]
      await writeSettings(
        page,
        orchestration.replace(/\/orchestration$/, ''),
        providers.map((providerInstanceId, index) => ({
          kind: 'provider.setEnabled',
          providerInstanceId,
          enabled: true,
          createIfMissing: {
            driverKind: 'mock',
            displayLabel: `Retry agent fixture ${index + 1}`,
            config: {},
          },
        })),
      )
      const { commands, firstRequest } = await interceptAgentStarts(page, mode)
      await page.reload()
      await selectors.chatMessage(page).waitFor()
      await openIsolatedDraft(page, { orchestration, projectId, providerInstanceId: providers[0]! })
      await selectAgent(page, 'reviewer')
      try {
        await sendPrompt(page, PROMPT)
        await firstRequest
        await interruptFirstAttempt(page, mode, orchestration)
        await selectProvider(page, 'Retry agent fixture 2')
        await selectProvider(page, 'Retry agent fixture 1')
        await selectors.draftAgent(page).filter({ hasText: 'Default agent' }).waitFor()
        await selectAgent(page, 'Default agent')
        await step('default-agent-selected-for-retry')
        await selectors.chatSend(page).click()
        await selectors.chatUserMessages(page).getByText(PROMPT).waitFor()
        assertAgentRetry(commands, mode)
        await step('retry-started-with-selected-agent')
      } finally {
        await cleanupAgentStarts(page, orchestration, commands)
      }
    },
  })
}

async function selectAgent(page: Page, name: string) {
  await selectors.draftAgent(page).click()
  await selectors.draftAgentChoice(page, name).click()
}

async function selectProvider(page: Page, name: string) {
  await selectors.modelPickerTrigger(page).click()
  await selectors.modelPickerProvider(page, name).click()
  await selectors.modelPickerOption(page, 'GPT-5.5').click()
}

async function interruptFirstAttempt(
  page: Page,
  mode: 'rejected' | 'ambiguous',
  orchestration: string,
) {
  if (mode === 'ambiguous') {
    await replaceTransport(page, new URL(orchestration).origin)
    return
  }
  await page.getByText(REFUSAL, { exact: true }).waitFor()
  await selectors.chatSend(page).click()
}

function assertAgentRetry(
  commands: readonly SessionTurnStartCommand[],
  mode: 'rejected' | 'ambiguous',
) {
  strictEqual(commands.length, mode === 'rejected' ? 3 : 2)
  const [first, second] = commands
  const final = commands.at(-1)
  strictEqual(first?.bootstrap?.createSession?.agent, 'reviewer')
  if (mode === 'rejected') {
    strictEqual(second?.bootstrap?.createSession?.agent, 'reviewer')
    notStrictEqual(second?.commandId, first?.commandId, 'A definitive refusal releases the receipt')
  }
  strictEqual(final?.bootstrap?.createSession?.agent, undefined)
  notStrictEqual(final?.commandId, first?.commandId)
  notStrictEqual(final?.sessionId, first?.sessionId)
  notStrictEqual(final?.message.messageId, first?.message.messageId)
}

async function interceptAgentStarts(page: Page, mode: 'rejected' | 'ambiguous') {
  const commands: SessionTurnStartCommand[] = []
  const firstRequest = Promise.withResolvers<void>()
  await routeDraftStarts(page, (command) => {
    if (command.message.text !== PROMPT) return 'forward'
    commands.push(command)
    firstRequest.resolve()
    if (mode === 'ambiguous' && commands.length === 1) return 'hold-request'
    if (mode === 'rejected' && commands.length <= 2) return { refuse: REFUSAL }
    return 'forward'
  })
  return { commands, firstRequest: firstRequest.promise }
}

async function cleanupAgentStarts(
  page: Page,
  orchestration: string,
  commands: readonly SessionTurnStartCommand[],
) {
  const owned = new Set(commands.map((command) => command.sessionId))
  const shell = await readShell(page, orchestration)
  for (const session of shell.sessions) {
    if (!owned.has(session.id)) continue
    await dispatch(page, orchestration, { type: 'session.runtime.stop', sessionId: session.id })
    await dispatch(page, orchestration, { type: 'session.delete', sessionId: session.id })
  }
}
