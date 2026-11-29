import { deepStrictEqual, notStrictEqual, ok, strictEqual } from 'node:assert/strict'
import type { Page } from 'playwright'
import type { SessionTurnStartCommand } from '../../../packages/contracts/src/index'
import { selectors } from '../selectors'
import { replaceTransport } from './chat-multiple-models-lost-ack'
import { dispatch, readShell } from './chat-verification'
import { draftFixture, openIsolatedDraft, routeDraftStarts } from './draft-sessions'
import { isolatedNativeScenario, sendPrompt, writeSettings } from './native-provider-verification'

const PROMPT = 'Retry this draft using the selected agent.'
const REFUSAL = 'The fixture refused this draft.'
const POST_COMMIT_ERROR = 'The fixture lost the reply after committing this draft.'

type RetryMode = 'rejected' | 'ambiguous' | 'after-commit'

export const chatRejectedAgentRetry = agentRetryScenario('rejected')
export const chatAmbiguousAgentRetry = agentRetryScenario('ambiguous')
export const chatPostCommitErrorRetry = agentRetryScenario('after-commit')

function agentRetryScenario(mode: RetryMode) {
  return isolatedNativeScenario({
    name: `chat-agent-retry-${mode}`,
    description:
      mode === 'after-commit'
        ? 'Retry a committed draft after a generic RPC error and confirm it keeps the same command.'
        : 'Retry a draft after an explicit agent re-selection and verify the submitted command.',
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
      const { commands, firstRequest, resumeRecovery } = await interceptAgentStarts(page, mode)
      await page.reload()
      await selectors.chatMessage(page).waitFor()
      await openIsolatedDraft(page, { orchestration, projectId, providerInstanceId: providers[0]! })
      await selectAgent(page, 'reviewer')
      try {
        await sendPrompt(page, PROMPT)
        await firstRequest
        if (mode === 'after-commit') {
          await retryAfterCommit({ page, orchestration, commands, resumeRecovery, step })
          return
        }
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

async function retryAfterCommit({
  page,
  orchestration,
  commands,
  resumeRecovery,
  step,
}: {
  page: Page
  orchestration: string
  commands: readonly SessionTurnStartCommand[]
  resumeRecovery: () => void
  step: (label: string) => Promise<void>
}) {
  await page.getByText(POST_COMMIT_ERROR, { exact: true }).waitFor({ timeout: 20_000 })
  const original = commands[0]
  ok(original, 'The original command was submitted')
  ok(
    (await readShell(page, orchestration)).sessions.some(
      (session) => session.id === original.sessionId,
    ),
  )
  await step('committed-start-awaiting-retry')
  resumeRecovery()
  await selectors.chatSend(page).click()
  await selectors.chatUserMessages(page).getByText(PROMPT).waitFor()
  deepStrictEqual(commands, [original, original])
  const sentSessions = new Set(commands.map((command) => command.sessionId))
  const matching = (await readShell(page, orchestration)).sessions.filter((session) =>
    sentSessions.has(session.id),
  )
  strictEqual(matching.length, 1)
  await step('retry-reused-the-committed-command')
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

async function interceptAgentStarts(page: Page, mode: RetryMode) {
  const commands: SessionTurnStartCommand[] = []
  const firstRequest = Promise.withResolvers<void>()
  let blockRecovery = mode === 'after-commit'
  const blocksSession = (sessionId: string | null | undefined) =>
    blockRecovery && sessionId !== undefined && sessionId === commands[0]?.sessionId
  await page.route(/\/orchestration\/session-detail(?:\?|$)/, (route) => {
    const sessionId = new URL(route.request().url()).searchParams.get('sessionId')
    return blocksSession(sessionId) ? route.abort('connectionreset') : route.continue()
  })
  await routeDraftStarts(
    page,
    (command) => {
      if (command.message.text !== PROMPT) return 'forward'
      commands.push(command)
      firstRequest.resolve()
      if (mode === 'ambiguous' && commands.length === 1) return 'hold-request'
      if (mode === 'rejected' && commands.length <= 2) return { refuse: REFUSAL }
      if (mode === 'after-commit' && commands.length === 1)
        return { failAfterCommit: POST_COMMIT_ERROR }
      return 'forward'
    },
    blocksSession,
  )
  return {
    commands,
    firstRequest: firstRequest.promise,
    resumeRecovery: () => {
      blockRecovery = false
    },
  }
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
