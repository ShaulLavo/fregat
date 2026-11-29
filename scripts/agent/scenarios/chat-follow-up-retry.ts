import { deepStrictEqual, ok } from 'node:assert/strict'
import type { Page } from 'playwright'
import * as v from 'valibot'
import {
  orchestrationSessionTranscriptSchema,
  type SessionTurnStartCommand,
} from '../../../packages/contracts/src/index'
import { selectors } from '../selectors'
import { draftFixture, routeDraftStarts, routeSessionSnapshots } from './draft-sessions'
import { isolatedNativeScenario, sendPrompt } from './native-provider-verification'

const PROMPT = 'The committed follow-up must appear once.'
const SEND_ERROR = 'The fixture lost the reply after committing the follow-up.'

export const chatFollowUpRetry = isolatedNativeScenario({
  name: 'chat-follow-up-retry',
  description:
    'Retry a button send with the alternate shortcut after the committed reply is replaced with an RPC error.',
  fixture: new URL('../fixtures/native-conversation.mjs', import.meta.url),
  prepareWorktree: () => draftFixture('chat-follow-up-retry'),
  async drive(page, { orchestration, sessionId, step }) {
    let blockConfirmation = true
    const commands: SessionTurnStartCommand[] = []
    const blocked = (id: string | null | undefined) =>
      blockConfirmation && commands.length > 0 && id === sessionId
    await routeSessionSnapshots(page, blocked)
    await routeDraftStarts(
      page,
      (command) => {
        if (command.sessionId !== sessionId || command.message.text !== PROMPT) return 'forward'
        commands.push(command)
        if (commands.length === 1) return { failAfterCommit: SEND_ERROR }
        blockConfirmation = false
        return 'forward'
      },
      blocked,
    )
    await page.reload()
    await selectors.chatMessage(page).waitFor()

    await sendPrompt(page, PROMPT)
    await page.getByText(SEND_ERROR, { exact: true }).waitFor({ timeout: 20_000 })
    const original = commands[0]
    ok(original)
    deepStrictEqual(await committedMessages(page, orchestration, sessionId), [
      original.message.messageId,
    ])
    await step('committed-follow-up-awaiting-retry')

    await selectors.chatComposerSurface(page).click()
    await page.keyboard.press('Control+Enter')
    await selectors.chatComposerSurface(page).getByText(PROMPT).waitFor({ state: 'detached' })
    await selectors.chatUserMessages(page).getByText(PROMPT).waitFor()
    deepStrictEqual(commands, [original, original])
    deepStrictEqual(await committedMessages(page, orchestration, sessionId), [
      original.message.messageId,
    ])
    await step('follow-up-retry-confirmed-once')
  },
})

async function committedMessages(page: Page, orchestration: string, sessionId: string) {
  const url = new URL(`${orchestration}/session-transcript`)
  url.searchParams.set('sessionId', sessionId)
  const response = await page.request.get(url.toString(), {
    headers: { Origin: new URL(page.url()).origin },
  })
  ok(response.ok(), 'The server returned the transcript')
  const { session } = v.parse(orchestrationSessionTranscriptSchema, await response.json())
  return session.messages
    .filter((message) => message.role === 'user' && message.text === PROMPT)
    .map((message) => message.id)
}
