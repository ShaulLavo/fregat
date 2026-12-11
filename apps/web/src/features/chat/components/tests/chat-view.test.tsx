import { settingsDocumentKey } from '@/lib/settings-owner/state/owner-registry'
import { settingsSnapshot } from '../../../../../test/factories/settings'
import { providerListQueryOptions } from '@/lib/chat-session/provider-query'
import {
  resetChatInputDraftStore,
  useChatInputDraftStore,
} from '@/features/chat/state/chat-input-draft-store'
import { act, fireEvent, waitFor } from '@testing-library/react'
import { useComposerInboxStore } from '@/features/chat/state/composer-inbox-store'
import { afterEach, vi } from 'vitest'
import {
  chatMessageIntents,
  resetChatMessageIntents,
} from '@/features/chat/state/chat-message-intents'
import {
  eventIdSchema,
  sessionIdSchema,
  orchestrationProposedPlanSchema,
  messageIdSchema,
  type ClientOrchestrationCommand,
  type OrchestrationSessionDetailSnapshot,
} from '@workspace/contracts'
import * as v from 'valibot'
import { FakeOrchestrationSocket } from '@workspace/client-core/test/orchestration-socket'
import { registerChatTransport } from '@/lib/chat-session/state/active-transports'
import { useChatProjectionStore } from '@/lib/chat-session/state/chat-projection-store'
import { initializePromptStashStore } from '@/features/chat/state/prompt-stash-store'
import { environmentScopedStorage } from '@/lib/environments/state/scoped-storage'
import { createChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'
import { activeServerOrigin } from '@/lib/environments/client'
import { expect, test } from '../../../../../test/fixtures'
import {
  chatMessage,
  session,
  sessionActivity,
  sessionDetailSnapshot,
  providerSnapshot,
  shellSnapshot,
  TEST_ENVIRONMENT_ID,
} from '../../../../../test/factories/chat'
import { renderCachedChatSelection } from '../../../../../test/factories/chat-view'
import { stubEditorViewport } from '../../../../../test/env/editor-viewport'
import {
  rpcCommandRejection,
  snapshotWithAcceptedMessage,
  unsupportedChatTransport,
} from '../../../../../test/factories/chat-transport'

afterEach(() => {
  expect(chatMessageIntents.getState().active).toEqual([])
})

test('selecting a cached session keeps its transcript readable and resumes detail when a live transport returns', async () => {
  const previousProjection = useChatProjectionStore.getState()
  initializePromptStashStore(environmentScopedStorage(TEST_ENVIRONMENT_ID))
  const cached = session({
    latestTurn: null,
    runtime: null,
    messages: [chatMessage({ role: 'user', text: 'Cached question' })],
  })
  useChatProjectionStore.getState().syncShellSnapshot(
    TEST_ENVIRONMENT_ID,
    shellSnapshot({
      projects: [cached.project],
      worktrees: [cached.worktree],
      sessions: [cached],
    }),
  )
  useChatProjectionStore.getState().syncSessionDetailSnapshot(
    TEST_ENVIRONMENT_ID,
    sessionDetailSnapshot({
      session: cached,
      messages: cached.messages,
      snapshotSequence: 1,
    }),
  )
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600)
  const socket = new FakeOrchestrationSocket()
  const createSocket = vi.fn(() => socket)
  const closed = createChatSessionRuntime(activeServerOrigin(), { createSocket })
  closed.close()
  let disconnect = registerChatTransport(closed)
  const view = renderCachedChatSelection(cached.id)
  try {
    fireEvent.click(view.getByRole('button', { name: 'Open cached session' }))
    expect(await view.findByText('Cached question')).toBeInTheDocument()
    expect(view.getByText('Connection closed')).toBeInTheDocument()
    expect(view.getByRole('textbox', { name: 'Message' })).not.toHaveAttribute(
      'aria-readonly',
      'true',
    )
    expect(view.getByRole('textbox', { name: 'Message' })).not.toHaveAttribute('readonly')
    expect(createSocket).not.toHaveBeenCalled()
    const live = createChatSessionRuntime(activeServerOrigin(), { createSocket })
    live.start()
    act(() => {
      disconnect = registerChatTransport(live)
    })
    expect(createSocket).toHaveBeenCalledTimes(1)
    expect(view.getByText('Syncing messages…')).toBeInTheDocument()
    act(() => socket.open())
    await waitFor(() => {
      const frames = socket.sent.map((frame) => JSON.parse(frame))
      const subscribed = frames.some(
        (frame) =>
          frame.kind === 'subscribe' &&
          frame.method === 'subscribeStream' &&
          frame.sessions?.some(
            (entry: { sessionId: string; afterSequence?: number }) =>
              entry.sessionId === cached.id && entry.afterSequence === 1,
          ),
      )
      const updated = frames.some(
        (frame) =>
          frame.kind === 'subscription.interest' &&
          frame.add?.some(
            (entry: { sessionId: string; afterSequence?: number }) =>
              entry.sessionId === cached.id && entry.afterSequence === 1,
          ),
      )
      expect(subscribed || updated).toBe(true)
    })
    expect(view.getByText('Cached question')).toBeInTheDocument()
    const subscription = socket.sent
      .map((frame) => JSON.parse(frame))
      .find((frame) => frame.kind === 'subscribe')
    const interest =
      subscription.sessions?.find(
        (entry: { sessionId: string }) => entry.sessionId === cached.id,
      ) ??
      socket.sent
        .map((frame) => JSON.parse(frame))
        .find((frame) => frame.kind === 'subscription.interest')
        ?.add?.find((entry: { sessionId: string }) => entry.sessionId === cached.id)
    act(() =>
      socket.deliver({
        kind: 'subscription.next',
        deliveryId: 1,
        subscriptionId: subscription.subscriptionId,
        item: {
          scope: {
            kind: 'session',
            sessionId: cached.id,
            interestGeneration: interest.interestGeneration,
          },
          kind: 'snapshot',
          snapshot: sessionDetailSnapshot({
            session: cached,
            messages: cached.messages.concat([
              chatMessage({
                id: v.parse(messageIdSchema, 'recovered-message'),
                text: 'Recovered reply',
              }),
            ]),
            snapshotSequence: 2,
          }),
        },
      }),
    )
    await waitFor(() => expect(view.getByText('Recovered reply')).toBeInTheDocument())
    expect(view.queryByText('Syncing messages…')).not.toBeInTheDocument()
  } finally {
    view.unmount()
    disconnect()
    height.mockRestore()
    useChatProjectionStore.setState(previousProjection, true)
  }
})

test('a provider interrupt failure restores Stop and a retry waits for its own outcome', async () => {
  const previousProjection = useChatProjectionStore.getState()
  initializePromptStashStore(environmentScopedStorage(TEST_ENVIRONMENT_ID))
  const running = session()
  const turn = running.latestTurn!
  const oldFailure = sessionActivity({
    kind: 'provider.turn.interrupt.failed',
    payload: { commandId: 'older-stop', detail: 'Previous interruption failed' },
    summary: 'Provider turn interrupt failed',
    tone: 'error',
  })
  let snapshot: OrchestrationSessionDetailSnapshot = sessionDetailSnapshot({
    session: running,
    activities: [oldFailure],
    snapshotSequence: 1,
  })
  useChatProjectionStore.getState().syncShellSnapshot(
    TEST_ENVIRONMENT_ID,
    shellSnapshot({
      projects: [running.project],
      worktrees: [running.worktree],
      sessions: [running],
    }),
  )
  useChatProjectionStore.getState().syncSessionDetailSnapshot(TEST_ENVIRONMENT_ID, snapshot)
  const dispatched: ClientOrchestrationCommand[] = []
  const transport = unsupportedChatTransport({
    close: () => {},
    dispatchCommand: async (command) => {
      dispatched.push(command)
      return { deduped: false, result: null, sequence: snapshot.snapshotSequence }
    },
    retainSessionDetail: () => () => {},
  })
  const disconnect = registerChatTransport(transport)
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600)
  const view = renderCachedChatSelection(running.id)
  try {
    fireEvent.click(view.getByRole('button', { name: 'Open cached session' }))
    fireEvent.click(view.getByRole('button', { name: 'Stop current turn' }))
    await waitFor(() => expect(dispatched).toHaveLength(1))
    expect(view.getByRole('button', { name: 'Stopping…' })).toHaveAttribute('aria-disabled', 'true')

    const failed = sessionActivity({
      id: v.parse(eventIdSchema, 'current-stop-failed'),
      kind: 'provider.turn.interrupt.failed',
      payload: { commandId: dispatched[0]!.commandId, detail: 'Provider refused interruption' },
      sequence: 2,
      summary: 'Provider turn interrupt failed',
      tone: 'error',
    })
    snapshot = sessionDetailSnapshot({
      session: {
        ...running,
        latestTurn: { ...turn, completedAt: failed.createdAt, state: 'interrupted' },
      },
      activities: [oldFailure, failed],
      snapshotSequence: 2,
    })
    act(() => {
      useChatProjectionStore.getState().syncSessionDetailSnapshot(TEST_ENVIRONMENT_ID, snapshot)
    })
    expect(view.getByRole('button', { name: 'Stop current turn' })).toBeEnabled()
    expect(view.getByText('Provider refused interruption')).toBeVisible()

    fireEvent.click(view.getByRole('button', { name: 'Stop current turn' }))
    await waitFor(() => expect(dispatched).toHaveLength(2))
    expect(view.getByRole('button', { name: 'Stopping…' })).toHaveAttribute('aria-disabled', 'true')
    act(() => {
      transport.store.setState((current) => ({
        ...current,
        detailSyncBySessionId: {
          ...current.detailSyncBySessionId,
          [running.id]: {
            attempt: 1,
            error: 'Connection lost',
            status: 'reconnecting',
          },
        },
      }))
    })
    expect(view.getByText('Reconnecting chat…')).toBeVisible()
    snapshot = { ...snapshot, snapshotSequence: 3 }
    act(() => {
      useChatProjectionStore.getState().syncSessionDetailSnapshot(TEST_ENVIRONMENT_ID, snapshot)
      transport.store.setState((current) => ({
        ...current,
        detailSyncBySessionId: {
          ...current.detailSyncBySessionId,
          [running.id]: {
            attempt: 0,
            error: null,
            status: 'live',
          },
        },
      }))
    })
    expect(view.getByRole('button', { name: 'Stopping…' })).toHaveAttribute('aria-disabled', 'true')

    snapshot = sessionDetailSnapshot({
      session: {
        ...snapshot.head.session,
        runtime: null,
      },
      activities: [oldFailure, failed],
      snapshotSequence: 4,
    })
    act(() => {
      useChatProjectionStore.getState().syncShellSnapshot(TEST_ENVIRONMENT_ID, {
        ...shellSnapshot({
          projects: [running.project],
          worktrees: [running.worktree],
          sessions: [snapshot.head.session],
        }),
        snapshotSequence: snapshot.snapshotSequence,
      })
      useChatProjectionStore.getState().syncSessionDetailSnapshot(TEST_ENVIRONMENT_ID, snapshot)
    })
    expect(view.queryByRole('button', { name: 'Stopping…' })).not.toBeInTheDocument()
    expect(view.getByRole('textbox', { name: 'Message' })).not.toHaveAttribute(
      'aria-readonly',
      'true',
    )
    expect(view.getByRole('textbox', { name: 'Message' })).not.toHaveAttribute('readonly')
  } finally {
    view.unmount()
    disconnect()
    height.mockRestore()
    useChatProjectionStore.setState(previousProjection, true)
  }
})

test('correction retry consumes content while model and mode choices reach the next new turn', async () => {
  const previousProjection = useChatProjectionStore.getState()
  resetChatInputDraftStore()
  initializePromptStashStore(environmentScopedStorage(TEST_ENVIRONMENT_ID))
  const running = session()
  running.latestTurn = { ...running.latestTurn!, providerStartState: 'adopted' }
  const target = {
    environmentId: TEST_ENVIRONMENT_ID,
    draftKey: running.id,
    rootPath: '/repo/platform',
  }
  useChatInputDraftStore.getState().setPrompt(target, 'Use the existing files.')
  const nextModel = {
    ...running.modelSelection,
    model: 'next-turn-model',
    options: { reasoningEffort: 'high' },
  }
  useChatInputDraftStore.getState().setModelSelection(target, nextModel)
  useChatInputDraftStore.getState().setRuntimeMode(target, 'approval-required')
  useChatInputDraftStore.getState().setInteractionMode(target, 'plan')
  useChatInputDraftStore.getState().addTerminalContexts(target, [
    {
      id: 'captured-error',
      source: 'terminal-1',
      lineStart: 1,
      lineEnd: 1,
      text: 'Missing file',
    },
  ])
  let snapshot: OrchestrationSessionDetailSnapshot = sessionDetailSnapshot({
    session: running,
    snapshotSequence: 1,
  })
  useChatProjectionStore.getState().syncShellSnapshot(
    TEST_ENVIRONMENT_ID,
    shellSnapshot({
      projects: [running.project],
      worktrees: [running.worktree],
      sessions: [running],
    }),
  )
  useChatProjectionStore.getState().syncSessionDetailSnapshot(TEST_ENVIRONMENT_ID, snapshot)
  const commands: ClientOrchestrationCommand[] = []
  const transport = unsupportedChatTransport({
    close: () => {},
    retainSessionDetail: () => () => {},
    dispatchCommand: async (command) => {
      commands.push(command)
      if (commands.length === 1)
        return rpcCommandRejection({
          code: 'STEER_TURN_NOT_ACTIVE',
          status: 409,
          message: 'Your message was not sent.',
        })(command)
      if (command.type === 'session.turn.steer' || command.type === 'session.turn.start') {
        snapshot = snapshotWithAcceptedMessage(snapshot, command)
        useChatProjectionStore.getState().syncSessionDetailSnapshot(TEST_ENVIRONMENT_ID, snapshot)
      }
      return { deduped: false, result: null, sequence: snapshot.snapshotSequence }
    },
  })
  const disconnect = registerChatTransport(transport)
  stubEditorViewport({ height: 120, width: 400 })
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600)
  const view = renderCachedChatSelection(running.id)
  await view.queryClient.cancelQueries({ queryKey: settingsDocumentKey(view.queryClient) })
  view.queryClient.setQueryData(
    settingsDocumentKey(view.queryClient),
    settingsSnapshot({
      userRaw: { 'chat.followUpBehavior': 'steer', 'chat.planModeEnabled': true },
      values: { 'chat.followUpBehavior': 'steer', 'chat.planModeEnabled': true },
    }),
  )
  view.queryClient.setQueryData(providerListQueryOptions().queryKey, {
    providers: [providerSnapshot()],
  })
  try {
    fireEvent.click(view.getByRole('button', { name: 'Open cached session' }))
    await waitFor(() => expect(view.getByRole('button', { name: 'Send correction' })).toBeEnabled())
    fireEvent.click(view.getByRole('button', { name: 'Send correction' }))
    await waitFor(() => expect(view.getByText('Your message was not sent.')).toBeVisible())
    await waitFor(() =>
      expect(view.getByTestId('chat-input-editor')).toHaveTextContent('Use the existing files.'),
    )
    expect(useChatInputDraftStore.getState().getDraft(target).prompt).toBe(
      'Use the existing files.',
    )
    expect(useChatInputDraftStore.getState().getDraft(target).terminalContexts).toHaveLength(1)
    expect(view.getByRole('button', { name: 'Stop current turn' })).toBeEnabled()
    fireEvent.click(view.getByRole('button', { name: 'Send correction' }))
    await waitFor(() => expect(useChatInputDraftStore.getState().getDraft(target).prompt).toBe(''))
    expect(commands).toHaveLength(2)
    expect(
      commands.every(
        (command) =>
          command.type === 'session.turn.steer' && command.turnId === running.latestTurn?.turnId,
      ),
    ).toBe(true)
    await waitFor(() => expect(view.getByTestId('chat-input-editor')).toHaveTextContent(''))
    await waitFor(() => expect(view.getByText('Use the existing files.')).toBeVisible())
    expect(useChatInputDraftStore.getState().getDraft(target)).toMatchObject({
      prompt: '',
      modelSelection: nextModel,
      runtimeMode: 'approval-required',
      interactionMode: 'plan',
      terminalContexts: [],
    })

    snapshot = {
      ...snapshot,
      snapshotSequence: 3,
      head: {
        ...snapshot.head,
        session: {
          ...snapshot.head.session,
          runtime: null,
          latestTurn: { ...running.latestTurn, state: 'completed' },
        },
      },
    }
    act(() => {
      useChatProjectionStore.getState().syncShellSnapshot(TEST_ENVIRONMENT_ID, {
        ...shellSnapshot({
          projects: [running.project],
          worktrees: [running.worktree],
          sessions: [snapshot.head.session],
        }),
        snapshotSequence: snapshot.snapshotSequence,
      })
      useChatProjectionStore.getState().syncSessionDetailSnapshot(TEST_ENVIRONMENT_ID, snapshot)
    })
    act(() => {
      useComposerInboxStore.getState().queueText('Now implement it.', {
        environmentId: target.environmentId,
        rootPath: target.rootPath,
      })
    })
    await waitFor(() =>
      expect(useChatInputDraftStore.getState().getDraft(target).prompt).toBe('Now implement it. '),
    )
    expect(view.getByRole('button', { name: 'Send message' })).toBeEnabled()
    fireEvent.click(view.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(commands).toHaveLength(3))
    expect(commands[2]).toMatchObject({
      type: 'session.turn.start',
      modelSelection: nextModel,
      runtimeMode: 'approval-required',
      interactionMode: 'plan',
      message: { text: 'Now implement it.' },
    })
    await waitFor(() =>
      expect(useChatInputDraftStore.getState().getDraft(target)).toMatchObject({
        prompt: '',
        modelSelection: null,
        runtimeMode: null,
        interactionMode: null,
      }),
    )
    await waitFor(() => expect(view.getByTestId('chat-input-editor').textContent).toBe(''))
  } finally {
    view.unmount()
    disconnect()
    height.mockRestore()
    resetChatInputDraftStore()
    resetChatMessageIntents()
    useChatProjectionStore.setState(previousProjection, true)
  }
})

test('switching sessions removes the previous plan banner and keeps one composer', () => {
  const previousProjection = useChatProjectionStore.getState()
  const consoleErrors = vi.spyOn(console, 'error')
  initializePromptStashStore(environmentScopedStorage(TEST_ENVIRONMENT_ID))
  const planned = session({ latestTurn: null, runtime: null })
  const next = session({
    id: v.parse(sessionIdSchema, '02000000-0000-4000-8000-000000000001'),
    latestTurn: null,
    runtime: null,
  })
  const projection = useChatProjectionStore.getState()
  projection.syncShellSnapshot(
    TEST_ENVIRONMENT_ID,
    shellSnapshot({
      projects: [planned.project],
      worktrees: [planned.worktree],
      sessions: [planned, next],
    }),
  )
  const plan = v.parse(orchestrationProposedPlanSchema, {
    id: 'pending-plan',
    sessionId: planned.id,
    turnId: null,
    planMarkdown: '# Previous session plan',
    createdAt: '2026-05-28T00:00:02.000Z',
    updatedAt: '2026-05-28T00:00:02.000Z',
  })
  for (const current of [planned, next]) {
    projection.syncSessionDetailSnapshot(
      TEST_ENVIRONMENT_ID,
      sessionDetailSnapshot({
        session: current,
        proposedPlans: current === planned ? [plan] : [],
        actionableProposedPlan: current === planned ? plan : null,
        snapshotSequence: 1,
      }),
    )
  }
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600)
  const closed = createChatSessionRuntime(activeServerOrigin(), {
    createSocket: () => new FakeOrchestrationSocket(),
  })
  closed.close()
  const disconnect = registerChatTransport(closed)
  const view = renderCachedChatSelection(planned.id, next.id)
  try {
    fireEvent.click(view.getByRole('button', { name: 'Open cached session' }))
    expect(view.getByRole('status', { name: 'Plan ready' })).toHaveTextContent(
      'Previous session plan',
    )
    fireEvent.click(view.getByRole('button', { name: 'Open next session' }))
    expect(view.queryByRole('status', { name: 'Plan ready' })).not.toBeInTheDocument()
    expect(view.getAllByRole('textbox', { name: 'Message' })).toHaveLength(1)
    fireEvent.click(view.getByRole('button', { name: 'Open cached session' }))
    expect(view.getAllByRole('status', { name: 'Plan ready' })).toHaveLength(1)
    expect(view.getAllByRole('textbox', { name: 'Message' })).toHaveLength(1)
    expect(
      consoleErrors.mock.calls.filter(([message]) =>
        String(message).includes('Encountered two children with the same key'),
      ),
    ).toEqual([])
  } finally {
    view.unmount()
    disconnect()
    height.mockRestore()
    consoleErrors.mockRestore()
    useChatProjectionStore.setState(previousProjection, true)
  }
})
