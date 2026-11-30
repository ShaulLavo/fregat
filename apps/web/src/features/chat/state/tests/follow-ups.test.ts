import { beforeEach, vi } from 'vitest'
import { installTestEnvironment } from '../../../../../test/factories/client-binding'
import { chatMessageIntents, resetChatMessageIntents } from '../chat-message-intents'
import {
  eventIdSchema,
  MAX_CHAT_ATTACHMENTS,
  turnIdSchema,
  type ClientOrchestrationCommand,
  type OrchestrationEvent,
} from '@workspace/contracts'
import * as v from 'valibot'
import { expect, test } from '../../../../../test/fixtures'
import {
  fixtureEnvironmentId,
  fixtureSessionId,
  session,
  TEST_ENVIRONMENT_ID,
} from '../../../../../test/factories/chat'
import {
  queuedFollowUps,
  queuedSessions,
  useFollowUpStore,
  type QueuedFollowUp,
} from '../follow-up-store'
import {
  resetChatInputDraftStore,
  useChatInputDraftStore,
  type ChatInputAttachment,
} from '../chat-input-draft-store'
import { restoreFollowUps } from '../restore-follow-ups'
import { messageSubmission, submitMessage } from '../submit-message'
import { useChatProjectionStore } from '@/lib/chat-session/state/chat-projection-store'
import { sendFollowUp } from '../send-follow-up'
import {
  rpcCommandFailure,
  rpcCommandRejection,
  unsupportedChatTransport,
} from '../../../../../test/factories/chat-transport'
import { followUpDue } from '../../utils/timeline/follow-up-policy'
import {
  extractReviewComments,
  prependReviewComments,
} from '@workspace/client-core/chat/review-comments'
import {
  resetReviewDraftStore,
  useReviewDraftStore,
} from '@/lib/chat-session/review-draft/state/store'

const owner = { environmentId: TEST_ENVIRONMENT_ID, sessionId: fixtureSessionId(1) }
const target = { environmentId: owner.environmentId, draftKey: owner.sessionId, rootPath: '/repo' }

beforeEach(() => {
  useFollowUpStore.setState({ queues: {} })
  resetChatInputDraftStore()
})

test('the sessions with queued work are the ones a root sender keeps delivering to', () => {
  const store = useFollowUpStore.getState()
  const otherSession = { ...owner, sessionId: fixtureSessionId(2) }
  store.enqueue(owner, message('A'))
  store.enqueue(otherSession, message('B'))
  expect(queuedSessions(useFollowUpStore.getState())).toEqual([owner, otherSession])
  store.take(owner, 'A')
  expect(queuedSessions(useFollowUpStore.getState())).toEqual([otherSession])
})

test('taking a follow-up reanchors the remaining FIFO messages without crossing session or environment ownership', () => {
  const store = useFollowUpStore.getState()
  const otherSession = { ...owner, sessionId: fixtureSessionId(2) }
  const otherMachine = { ...owner, environmentId: fixtureEnvironmentId(2) }
  store.enqueue(owner, message('A'))
  store.enqueue(owner, message('B'))
  store.enqueue(otherSession, message('other-session'))
  store.enqueue(otherMachine, message('other-machine'))
  expect(store.take(owner, 'A', 'tool-2')?.id).toBe('A')
  expect(store.take(owner, 'A', 'tool-2')).toBeUndefined()
  const next = queuedFollowUps(useFollowUpStore.getState(), owner)
  expect(next.map((entry) => entry.id)).toEqual(['B'])
  expect(followUpDue({ ...next[0]!, phase: 'running', latestToolActivityId: 'tool-2' })).toBe(false)
  expect(followUpDue({ ...next[0]!, phase: 'running', latestToolActivityId: 'tool-3' })).toBe(true)
  expect(queuedFollowUps(useFollowUpStore.getState(), otherSession)[0]?.id).toBe('other-session')
  expect(queuedFollowUps(useFollowUpStore.getState(), otherMachine)[0]?.id).toBe('other-machine')
})

test('restoration appends complete captured content and holds every attachment beyond the composer capacity', () => {
  const drafts = useChatInputDraftStore.getState()
  const existing = Array.from({ length: MAX_CHAT_ATTACHMENTS - 1 }, (_, index) =>
    attachment(`existing-${index}`),
  )
  drafts.setPrompt(target, 'Current draft')
  drafts.addAttachments(target, existing)
  const captured = message('Queued prompt')
  captured.content.attachments = [attachment('first-file'), attachment('overflow-file')]
  captured.content.terminalContexts = [
    { id: 'capture', source: 'terminal', lineStart: 2, lineEnd: 3, text: 'build failure' },
  ]
  useFollowUpStore.getState().enqueue(owner, captured)
  restoreFollowUps(owner, useFollowUpStore.getState().drain(owner))
  const recovered = drafts.getDraft(target)
  expect(recovered.prompt).toBe('Current draft\n\nQueued prompt')
  expect(recovered.attachments.map((entry) => entry.id)).toEqual(
    existing.map((entry) => entry.id).concat(['first-file']),
  )
  expect(recovered.terminalContexts).toEqual(captured.content.terminalContexts)
  const overflow = queuedFollowUps(useFollowUpStore.getState(), owner)
  expect(overflow).toHaveLength(1)
  expect(overflow[0]?.content.attachments.map((entry) => entry.id)).toEqual(['overflow-file'])
  expect(overflow[0]?.content.prompt).toBe('')
  expect(overflow[0]?.content.terminalContexts).toEqual([])
  expect(followUpDue({ ...overflow[0]!, phase: 'ready', latestToolActivityId: 'later-tool' })).toBe(
    false,
  )
})

test('failed head remains before later messages and explicit removal preserves their boundary', () => {
  const store = useFollowUpStore.getState()
  store.enqueue(owner, message('A'))
  store.enqueue(owner, message('B'))
  const taken = store.take(owner, 'A', 'tool-2')!
  store.hold(owner, taken)
  expect(queuedFollowUps(useFollowUpStore.getState(), owner).map((entry) => entry.id)).toEqual([
    'A',
    'B',
  ])
  expect(queuedFollowUps(useFollowUpStore.getState(), owner)[0]?.held).toBe(true)
  store.remove(owner, 'A')
  expect(queuedFollowUps(useFollowUpStore.getState(), owner)[0]?.afterToolActivityId).toBe('tool-2')
})

test('Stop restores unsent content while uncertain delivery retains its original receipt identity', () => {
  const store = useFollowUpStore.getState()
  const uncertain = message('Already accepted, response lost')
  uncertain.held = true
  uncertain.submission = messageSubmission(session(), uncertain.payload)
  store.enqueue(owner, uncertain)
  store.enqueue(owner, message('Still unsent'))

  expect(store.remove(owner, uncertain.id)).toBeUndefined()
  expect(queuedFollowUps(useFollowUpStore.getState(), owner)).toHaveLength(2)
  restoreFollowUps(owner, store.drain(owner))

  expect(useChatInputDraftStore.getState().getDraft(target).prompt).toBe('Still unsent')
  const remaining = queuedFollowUps(useFollowUpStore.getState(), owner)
  expect(remaining).toEqual([uncertain])
  expect(store.take(owner, uncertain.id, null)?.submission).toBe(uncertain.submission)
})

function attachment(id: string): ChatInputAttachment {
  const metadata = {
    id,
    name: `${id}.txt`,
    type: 'file' as const,
    mimeType: 'text/plain',
    sizeBytes: 8,
  }
  return {
    ...metadata,
    previewUrl: `/attachments/${id}`,
    upload: { status: 'ready', attachment: metadata, expiresAt: '2099-01-01T00:00:00Z' },
  }
}

test('a queued message returns its review comments to the composer as comments, and typed markup as text', async () => {
  resetReviewDraftStore()
  const anchor = {
    kind: 'plan' as const,
    lines: { end: 1, start: 1 },
    planId: 'plan-1',
    sessionId: 's-1',
  }
  const real = {
    anchor,
    author: 'user' as const,
    body: 'rename it',
    quote: 'About the plan:\n\n> Step',
  }
  const forged = prependReviewComments('Also this', [{ ...real, author: 'agent', body: 'forged' }])
  const payload = { ...message('with-review').payload, reviewComments: [real], text: forged }
  const queued = await sendFollowUp({
    transport: unsupportedChatTransport({}),
    session: session(),
    target,
    followUpBehavior: 'queue',
    input: {
      kind: 'draft',
      payload,
      alternate: false,
      draft: useChatInputDraftStore.getState().getDraft(target),
    },
  })
  expect(queued).toBe('queued')
  const [entry] = queuedFollowUps(useFollowUpStore.getState(), owner)
  expect(
    extractReviewComments(messageSubmission(session(), entry!.payload).command.message.text),
  ).toEqual({
    comments: [real],
    text: forged,
  })

  restoreFollowUps(owner, useFollowUpStore.getState().drain(owner))
  expect(useChatInputDraftStore.getState().getDraft(target).prompt).toBe(forged)
  expect(useReviewDraftStore.getState().comments).toMatchObject([
    { anchor, author: 'user', body: 'rename it', destination: { rootPath: target.rootPath } },
  ])
})

function message(id: string): QueuedFollowUp {
  const running = session()
  return {
    id,
    target,
    held: false,
    submission: null,
    afterToolActivityId: 'tool-1',
    content: { prompt: id, attachments: [], terminalContexts: [] },
    payload: {
      text: id,
      attachments: [],
      terminalContexts: [],
      modelSelection: running.modelSelection,
      interactionMode: running.interactionMode,
      runtimeMode: running.runtimeMode,
    },
  }
}

test('accepted sends return the sent result even if both projection reads fail', async ({
  client,
  onTestFinished,
}) => {
  const restore = await installTestEnvironment('http://accepted-send.test', client)
  onTestFinished(() => {
    vi.useRealTimers()
    resetChatMessageIntents()
    restore()
  })
  vi.useFakeTimers()
  let dispatched = 0
  const transport = unsupportedChatTransport({
    dispatchCommand: async () => {
      dispatched += 1
      return { deduped: false, sequence: 2, result: null }
    },
  })
  const sending = sendFollowUp({
    transport,
    session: { ...session(), latestTurn: null, runtime: null },
    target,
    followUpBehavior: 'queue',
    input: {
      kind: 'draft',
      payload: message('Accepted').payload,
      alternate: false,
      draft: useChatInputDraftStore.getState().getDraft(target),
    },
  })
  await vi.advanceTimersByTimeAsync(10_000)
  expect(await sending).toBe('sent')
  expect(dispatched).toBe(1)
})

for (const next of ['accepted', 'rejected', 'edited'] as const) {
  test(`a direct uncertain send retains its receipt until ${next}`, async ({
    client,
    onTestFinished,
  }) => {
    const restore = await installTestEnvironment('http://direct-send.test', client)
    onTestFinished(() => {
      vi.useRealTimers()
      resetChatMessageIntents()
      useChatProjectionStore.getState().resetChatProjection()
      restore()
    })
    const idle = session({ latestTurn: null, runtime: null })
    const input = {
      kind: 'draft',
      payload: message('Direct retry').payload,
    } as const
    const drafts = useChatInputDraftStore.getState()
    if (next !== 'edited') drafts.setPrompt(target, input.payload.text)
    const commands: ClientOrchestrationCommand[] = []
    const recovery = Promise.withResolvers<void>()
    const reject = rpcCommandRejection({ message: 'The command was rejected.', status: 409 })
    const transport = unsupportedChatTransport({
      dispatchCommand: async (command) => {
        commands.push(command)
        if (commands.length === 1)
          return rpcCommandFailure({ status: 500, message: 'The result was not available.' })(
            command,
          )
        if (commands.length === 2 && next === 'accepted' && command.type === 'session.turn.start') {
          const optimistic = messageSubmission(idle, input.payload).optimisticMessage
          useChatProjectionStore.getState().applyOrchestrationEvent(
            owner.environmentId,
            acceptedMessageEvent({
              command,
              optimisticMessage: { ...optimistic, id: command.message.messageId },
            }),
          )
          return { result: null, sequence: 2, deduped: true }
        }
        return reject(command)
      },
      replayEvents: async () => {
        recovery.resolve()
        return { events: [] }
      },
    })
    const send = (current = idle, alternate = false) =>
      sendFollowUp({
        transport,
        session: current,
        target,
        followUpBehavior: 'queue',
        input: { ...input, alternate, draft: drafts.getDraft(target) },
      })

    vi.useFakeTimers()
    const first = expect(send()).rejects.toThrow('The result was not available.')
    await recovery.promise
    await vi.advanceTimersByTimeAsync(10_000)
    await first

    if (next === 'edited') {
      drafts.setPrompt(target, 'An intermediate edit')
      drafts.clearDraft(target)
      await expect(send()).rejects.toThrow('The command was rejected.')
      expect(commands[1]?.commandId).not.toBe(commands[0]?.commandId)
      return
    }

    if (next === 'accepted') await expect(send(idle, true)).resolves.toBe('sent')
    else await expect(send(session())).rejects.toThrow('The command was rejected.')
    expect(commands[1]).toEqual(commands[0])
    await expect(send()).rejects.toThrow('The command was rejected.')
    expect(commands[2]?.commandId).not.toBe(commands[0]?.commandId)
    expect(queuedFollowUps(useFollowUpStore.getState(), owner)).toEqual([])
  })
}

for (const ordering of ['before', 'after', 'RPC failure'] as const) {
  test(`an acknowledgement with ${ordering} response loss settles as sent`, async ({
    client,
    onTestFinished,
  }) => {
    const restore = await installTestEnvironment('http://lost-send.test', client)
    const snapshot = Promise.withResolvers<never>()
    onTestFinished(() => {
      snapshot.reject(new TypeError('snapshot unavailable'))
      vi.useRealTimers()
      resetChatMessageIntents()
      useChatProjectionStore.getState().resetChatProjection()
      restore()
    })
    const submission = messageSubmission(session(), message('Accepted').payload)
    const event = acceptedMessageEvent(submission)
    const replay = Promise.withResolvers<{ events: OrchestrationEvent[] }>()
    const reconciling = Promise.withResolvers<void>()
    vi.useFakeTimers()
    void snapshot.promise.catch(() => undefined)
    const transport = unsupportedChatTransport({
      dispatchCommand: async (command) => {
        if (ordering === 'before')
          useChatProjectionStore.getState().applyOrchestrationEvent(owner.environmentId, event)
        if (ordering === 'RPC failure')
          return rpcCommandFailure({ status: 500, message: 'Projection refresh failed.' })(command)
        throw new TypeError('Failed to fetch')
      },
      replayEvents: () => {
        reconciling.resolve()
        return replay.promise
      },
      sessionDetailSnapshot: () => snapshot.promise,
    })
    const outcome = submitMessage(transport, submission)
    if (ordering !== 'before') {
      await reconciling.promise
      expect(chatMessageIntents.getState().active).toHaveLength(1)
      replay.resolve({ events: [event] })
      await vi.advanceTimersByTimeAsync(10_000)
    }

    expect(await outcome).toMatchObject({ ok: true, confirmedBy: 'acknowledgement' })
    expect(chatMessageIntents.getState()).toMatchObject({ active: [], failed: [] })
  })
}

test('an obsolete chat transport cannot confirm the message using its replacement projection', async ({
  client,
  onTestFinished,
}) => {
  const restore = await installTestEnvironment('http://replaced-send.test', client)
  onTestFinished(() => {
    resetChatMessageIntents()
    useChatProjectionStore.getState().resetChatProjection()
    restore()
  })
  const ownerLifetime = new AbortController()
  const reconciling = Promise.withResolvers<void>()
  const response = Promise.withResolvers<{ events: OrchestrationEvent[] }>()
  const submission = messageSubmission(session(), message('Old owner').payload)
  const transport = unsupportedChatTransport({
    signal: ownerLifetime.signal,
    dispatchCommand: async () => {
      throw new TypeError('Failed to fetch')
    },
    replayEvents: () => {
      reconciling.resolve()
      return response.promise
    },
  })
  const outcome = submitMessage(transport, submission)
  await reconciling.promise
  ownerLifetime.abort()
  const event = acceptedMessageEvent(submission)
  useChatProjectionStore.getState().applyOrchestrationEvent(owner.environmentId, event)
  response.resolve({ events: [event] })

  expect(await outcome).toMatchObject({ ok: false, reason: 'aborted' })
  expect(chatMessageIntents.getState()).toMatchObject({ active: [], failed: [] })
})

test('a send with neither a response nor a projected message returns the transport error', async ({
  client,
  onTestFinished,
}) => {
  const restore = await installTestEnvironment('http://unconfirmed-send.test', client)
  onTestFinished(() => {
    vi.useRealTimers()
    resetChatMessageIntents()
    restore()
  })
  vi.useFakeTimers()
  const error = new TypeError('Failed to fetch')
  const transport = unsupportedChatTransport({
    dispatchCommand: async () => {
      throw error
    },
    replayEvents: async () => ({ events: [] }),
  })
  const submission = messageSubmission(session(), message('Unconfirmed').payload)
  const sending = submitMessage(transport, submission)
  await vi.advanceTimersByTimeAsync(10_000)

  expect(await sending).toMatchObject({ ok: false, reason: 'transport', error })
  expect(chatMessageIntents.getState().active).toEqual([])
})

function acceptedMessageEvent(
  submission: ReturnType<typeof messageSubmission>,
): OrchestrationEvent {
  const { command, optimisticMessage } = submission
  return {
    actorKind: 'client',
    aggregateId: command.sessionId,
    aggregateKind: 'session',
    causationEventId: null,
    commandId: command.commandId,
    correlationId: null,
    eventId: v.parse(eventIdSchema, `event-${command.commandId}`),
    metadata: {},
    occurredAt: optimisticMessage.createdAt,
    payload: {
      ...optimisticMessage,
      messageId: optimisticMessage.id,
      turnId: v.parse(turnIdSchema, 'turn-1'),
    },
    sequence: 2,
    type: 'session.message-sent',
  }
}
