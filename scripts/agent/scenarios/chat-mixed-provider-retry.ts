import { deepStrictEqual, strictEqual } from 'node:assert/strict'
import type { Page } from 'playwright'
import * as v from 'valibot'
import {
  providerInstanceIdSchema,
  type ProviderInstanceId,
  type SessionTurnStartCommand,
} from '../../../packages/contracts/src/index'
import { selectors } from '../selectors'
import { replaceTransport } from './chat-multiple-models-lost-ack'
import {
  draftFixture,
  openIsolatedDraft,
  releaseStartedSessions,
  routeDraftStarts,
  startedSessions,
} from './draft-sessions'
import { isolatedNativeScenario, sendPrompt, writeSettings } from './native-provider-verification'

const PROMPT = 'Resume the remaining models after switching providers.'

export const chatMixedProviderRetry = isolatedNativeScenario({
  name: 'chat-multiple-models-mixed-provider-retry',
  description: 'Retry an already accepted model start after a different provider becomes primary.',
  fixture: new URL('../fixtures/native-codex.mjs', import.meta.url),
  prepareWorktree: () => draftFixture('multiple-models-mixed-provider-retry'),
  async drive(page, { step, orchestration, sessionId, projectId }) {
    const providerA = v.parse(providerInstanceIdSchema, `mock-a-${crypto.randomUUID()}`)
    const providerB = v.parse(providerInstanceIdSchema, `mock-b-${crypto.randomUUID()}`)
    await writeSettings(
      page,
      orchestration.replace(/\/orchestration$/, ''),
      [providerA, providerB].map((providerInstanceId, index) => ({
        kind: 'provider.setEnabled',
        providerInstanceId,
        enabled: true,
        createIfMissing: {
          driverKind: 'mock',
          displayLabel: `Retry fixture ${index + 1}`,
          config: {},
        },
      })),
    )
    const { withheld, retried } = await interceptStarts(page, providerA, providerB)
    await page.reload()
    await selectors.chatMessage(page).waitFor()
    await openIsolatedDraft(page, { orchestration, projectId, providerInstanceId: providerA })
    await selectors.draftAgent(page).click()
    await selectors.draftAgentChoice(page, 'reviewer').click()
    await seedExtraModels(page, providerA, providerB)

    let started: Awaited<ReturnType<typeof startedSessions>> = []
    try {
      await sendPrompt(page, PROMPT)
      started = await startedSessions(page, orchestration, { count: 2, projectId, sessionId })
      strictEqual(started.length, 2, 'Both provider A sessions committed before the owner changed')
      strictEqual(withheld[0]?.bootstrap?.createSession?.agent, 'reviewer')
      await replaceTransport(page, new URL(orchestration).origin)
      await selectors.draftAgent(page).filter({ hasText: 'Default agent' }).waitFor()
      await selectors.modelPickerTrigger(page).getByText('+1', { exact: true }).waitFor()
      await step('other-provider-promoted')

      await selectors.chatSend(page).click()
      started = await startedSessions(page, orchestration, { count: 3, projectId, sessionId })
      await selectors.chatUserMessages(page).getByText(PROMPT).waitFor()
      deepStrictEqual(
        retried,
        withheld,
        'The already accepted command keeps its original agent and IDs',
      )
      strictEqual(started.length, 3, 'The server kept one linked session per model')
      await step('original-mixed-provider-command-reused')
    } finally {
      await releaseStartedSessions(page, orchestration, started)
    }
  },
})

async function interceptStarts(page: Page, providerA: string, providerB: string) {
  let refused = false
  const withheld: SessionTurnStartCommand[] = []
  const retried: SessionTurnStartCommand[] = []
  await routeDraftStarts(page, (command) => {
    if (command.modelSelection?.providerInstanceId === providerB && !refused) {
      refused = true
      return { refuse: 'Fixture refused the first attempt.' }
    }
    if (
      command.modelSelection?.providerInstanceId !== providerA ||
      command.modelSelection.model !== 'gpt-5.5-mini'
    )
      return 'forward'
    if (withheld.length === 0) {
      withheld.push(command)
      return 'hold-reply'
    }
    retried.push(command)
    return 'forward'
  })
  return { withheld, retried }
}

async function seedExtraModels(
  page: Page,
  providerA: ProviderInstanceId,
  providerB: ProviderInstanceId,
) {
  await page.evaluate(
    async ({ providerA, providerB }) => {
      const draftsPath = '/src/features/chat/state/chat-input-draft-store.ts'
      const ownersPath = '/src/lib/chat-session/state/active-transports.ts'
      const { useChatInputDraftStore } = await import(draftsPath)
      const { activeTransports } = await import(ownersPath)
      const store = useChatInputDraftStore.getState()
      const drafts: Record<
        string,
        {
          identity: { id: string; rootPath: string; agent?: { providerInstanceId: string } } | null
        }
      > = store.draftsByKey
      const draft = Object.values(drafts).find(
        (value) => value.identity?.agent?.providerInstanceId === providerA,
      )
      const environmentId = activeTransports.getState().keys().next().value
      if (!draft?.identity || !environmentId) return
      const { id, rootPath } = draft.identity
      store.setAdditionalModelSelections({ environmentId, draftKey: id, rootPath }, [
        { providerInstanceId: providerB, model: 'gpt-5.5' },
        { providerInstanceId: providerA, model: 'gpt-5.5-mini' },
      ])
    },
    { providerA, providerB },
  )
  await selectors.modelPickerTrigger(page).getByText('+2', { exact: true }).waitFor()
}
