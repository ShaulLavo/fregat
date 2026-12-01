import { useChatInputDraftStore } from '@/features/chat/state/chat-input-draft-store'
import {
  sessionDetailSnapshot,
  shellSnapshot,
  TEST_ENVIRONMENT_ID as FIXTURE_ENVIRONMENT_ID,
} from '../../../../../test/factories/chat'
import { act, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  approvalRequestIdSchema,
  turnIdSchema,
  type ClientOrchestrationCommand,
  type OrchestrationPendingUserInput,
  type UserInputQuestion,
} from '@workspace/contracts'
import * as v from 'valibot'

import { PendingUserInputPanel } from '@/features/chat/components/requests/pending-user-input-panel'
import { ChatPendingRequestsProvider } from '@/features/chat/components/requests/pending-requests-provider'
import { unsupportedChatTransport } from '../../../../../test/factories/chat-transport'
import { useChatProjectionStore } from '@/lib/chat-session/state/chat-projection-store'
import { expect, test } from '../../../../../test/fixtures'
import { session as sessionFactory } from '../../../../../test/factories/chat'
import { renderWithProviders } from '../../../../../test/render'

const REQUEST_ID = 'user-input-1'

test('a single-select question renders its options and submits the chosen value', async () => {
  const { dispatched } = renderPanel([pendingUserInput([framework()])])

  const card = screen.getByRole('region', { name: 'Agent question' })
  const arrival = within(card).getByRole('status')
  expect(arrival).toHaveTextContent('Which test runner should this use?')
  expect(within(arrival).queryByRole('button')).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: /Vitest/ }))
  await userEvent.click(screen.getByRole('button', { name: 'Submit' }))

  expect(dispatched[0]).toMatchObject({
    answers: { framework: 'vitest' },
    requestId: REQUEST_ID,
    type: 'session.user-input.respond',
  })
  expect(await screen.findByText('Response sent. Waiting for agent…')).toBeVisible()
})

test('submit stays disabled until every question is answered', async () => {
  renderPanel([pendingUserInput([framework(), notes()])])

  expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled()

  await userEvent.click(screen.getByRole('button', { name: /Vitest/ }))
  await userEvent.type(screen.getByLabelText('Your answer'), 'cover the revert path')

  expect(screen.getByRole('button', { name: 'Submit' })).toBeEnabled()
})

test('a multi-question prompt walks both answers into one response', async () => {
  const { dispatched } = renderPanel([pendingUserInput([framework(), notes()])])

  expect(screen.getByText('1/2')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: /Vitest/ }))
  await userEvent.type(screen.getByLabelText('Your answer'), 'cover the revert path')
  await userEvent.click(screen.getByRole('button', { name: 'Submit' }))

  expect(dispatched[0]).toMatchObject({
    answers: { framework: 'vitest', notes: 'cover the revert path' },
    type: 'session.user-input.respond',
  })
})

test('a multi-select keeps collecting values instead of advancing', async () => {
  const { dispatched } = renderPanel([pendingUserInput([targets()])])

  await userEvent.click(screen.getByRole('button', { name: /Server/ }))
  await userEvent.click(screen.getByRole('button', { name: /Web/ }))
  await userEvent.click(screen.getByRole('button', { name: 'Submit' }))

  expect(dispatched[0]).toMatchObject({
    answers: { targets: ['server', 'web'] },
  })
})

test('a resolved prompt leaves nothing to answer', () => {
  renderPanel([])

  expect(screen.queryByRole('region', { name: 'Agent question' })).not.toBeInTheDocument()
})

test('next cannot skip an unanswered question', async () => {
  renderPanel([pendingUserInput([notes(), framework()])])

  expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
  await userEvent.type(screen.getByLabelText('Your answer'), 'Check the editor')
  expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled()
})

test('a failed response keeps the answer and reports why it can be retried', async () => {
  renderPanel([pendingUserInput([notes()])], () => Promise.reject('offline'))

  await userEvent.type(screen.getByLabelText('Your answer'), 'Keep this answer')
  await userEvent.click(screen.getByRole('button', { name: 'Submit' }))

  expect(await screen.findByText('Could not send your response. offline')).toBeVisible()
  expect(screen.getByLabelText('Your answer')).toHaveValue('Keep this answer')
  expect(screen.getByRole('button', { name: 'Submit' })).toBeEnabled()
})

function framework(): UserInputQuestion {
  return {
    allowOther: false,
    answerKind: 'single-select',
    header: 'Framework',
    id: 'framework',
    options: [
      { label: 'Vitest', value: 'vitest' },
      { label: 'Bun test', value: 'bun-test' },
    ],
    prompt: 'Which test runner should this use?',
    secret: false,
  }
}

function targets(): UserInputQuestion {
  return {
    allowOther: false,
    answerKind: 'multi-select',
    header: 'Targets',
    id: 'targets',
    options: [
      { label: 'Server', value: 'server' },
      { label: 'Web', value: 'web' },
    ],
    prompt: 'Which targets should this cover?',
    secret: false,
  }
}

function notes(): UserInputQuestion {
  return {
    allowOther: false,
    answerKind: 'text',
    header: 'Notes',
    id: 'notes',
    options: [],
    prompt: 'Anything else the agent should know?',
    secret: false,
  }
}

function pendingUserInput(
  questions: readonly UserInputQuestion[],
  overrides: Partial<OrchestrationPendingUserInput> = {},
): OrchestrationPendingUserInput {
  return {
    createdAt: '2026-05-28T00:00:03.000Z',
    questions: Array.from(questions),
    requestId: v.parse(approvalRequestIdSchema, REQUEST_ID),
    responseMode: 'native',
    turnId: v.parse(turnIdSchema, 'turn-1'),
    ...overrides,
  }
}

function renderPanel(
  userInputs: OrchestrationPendingUserInput[],
  dispatch?: () => Promise<{
    result: null
    deduped: boolean
    sequence: number
  }>,
) {
  const seeded = sessionFactory()
  useChatProjectionStore.getState().resetChatProjection()
  useChatProjectionStore.getState().syncShellSnapshot(
    FIXTURE_ENVIRONMENT_ID,
    shellSnapshot({
      projects: [seeded.project],
      worktrees: [seeded.worktree],
      sessions: [seeded],
    }),
  )
  useChatProjectionStore.getState().syncSessionDetailSnapshot(
    FIXTURE_ENVIRONMENT_ID,
    sessionDetailSnapshot({
      session: seeded,
      outstandingRequests: { approvals: [], userInputs },
      snapshotSequence: 1,
    }),
  )

  const dispatched: ClientOrchestrationCommand[] = []

  renderWithProviders(
    <ChatPendingRequestsProvider
      transport={unsupportedChatTransport({
        dispatchCommand: async (command) => {
          dispatched.push(command)
          if (dispatch) return dispatch()
          return { result: null, deduped: false, sequence: 1 }
        },
      })}
      sessionId={seeded.id}
    >
      <PendingUserInputPanel />
    </ChatPendingRequestsProvider>,
  )

  return { dispatched, sessionId: seeded.id }
}

test('only message-mode questions offer dismissal and dispatch without an answer', async () => {
  const { dispatched } = renderPanel([pendingUserInput([framework()], { responseMode: 'message' })])
  await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(dispatched[0]).toMatchObject({
    type: 'session.user-input.dismiss',
    requestId: REQUEST_ID,
  })
  expect(dispatched[0]).not.toHaveProperty('answers')
})

test('native callback questions do not offer dismissal', () => {
  renderPanel([pendingUserInput([framework()])])
  expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument()
})

test('number shortcuts select visible choices but ignore editable fields and modifiers', async () => {
  renderPanel([pendingUserInput([{ ...framework(), allowOther: true }])])
  act(() => screen.getByRole('button', { name: 'Vitest' }).focus())
  await userEvent.keyboard('2')
  expect(screen.getByRole('button', { name: 'Bun test' })).toHaveAttribute('aria-pressed', 'true')
  await userEvent.click(screen.getByLabelText('Other'))
  await userEvent.keyboard('1')
  expect(screen.getByLabelText('Other')).toHaveValue('1')
  act(() => screen.getByRole('button', { name: 'Bun test' }).focus())
  await userEvent.keyboard('{Control>}1{/Control}')
  expect(screen.getByRole('button', { name: 'Vitest' })).toHaveAttribute('aria-pressed', 'false')
})

test('question digits yield outside the card and decline missing options', async () => {
  renderPanel([pendingUserInput([framework()])])
  await userEvent.keyboard('2')
  expect(screen.getByRole('button', { name: 'Bun test' })).toHaveAttribute('aria-pressed', 'false')
  act(() => screen.getByRole('button', { name: 'Vitest' }).focus())
  await userEvent.keyboard('9')
  expect(screen.getByRole('button', { name: 'Vitest' })).toHaveAttribute('aria-pressed', 'false')
  await userEvent.keyboard('2')
  expect(screen.getByRole('button', { name: 'Bun test' })).toHaveAttribute('aria-pressed', 'true')
})

test('number shortcuts answer only the visible request when two requests are pending', async () => {
  const secondQuestion = {
    ...framework(),
    id: 'second',
    prompt: 'Second pending question?',
  }
  const { dispatched } = renderPanel([
    pendingUserInput([framework()]),
    pendingUserInput([secondQuestion], {
      createdAt: '2026-05-28T00:00:05.000Z',
      requestId: v.parse(approvalRequestIdSchema, 'user-input-2'),
    }),
  ])

  expect(screen.getAllByRole('region', { name: 'Agent question' })).toHaveLength(1)
  expect(screen.queryByText('Second pending question?')).not.toBeInTheDocument()
  act(() => screen.getByRole('button', { name: 'Vitest' }).focus())
  await userEvent.keyboard('2')
  await userEvent.click(screen.getByRole('button', { name: 'Submit' }))
  expect(dispatched).toHaveLength(1)
  expect(dispatched[0]).toMatchObject({
    requestId: REQUEST_ID,
    answers: { framework: 'bun-test' },
  })
})

test('independent question attachments can answer without text and survive failed response', async () => {
  const { dispatched, sessionId } = renderPanel(
    [pendingUserInput([notes(), { ...notes(), id: 'second', prompt: 'Second question?' }])],
    async () => {
      throw new TypeError('Response rejected')
    },
  )
  function stage(questionId: string, name: string) {
    const attachment = {
      type: 'image' as const,
      id: `test-${questionId}`,
      name,
      mimeType: 'image/png',
      sizeBytes: 5,
    }
    act(() =>
      useChatInputDraftStore.getState().addAttachments(
        {
          environmentId: FIXTURE_ENVIRONMENT_ID,
          rootPath: '',
          draftKey: `${sessionId}:question:${REQUEST_ID}:${questionId}`,
        },
        [
          {
            ...attachment,
            previewUrl: 'data:image/png;base64,AA==',
            upload: { status: 'ready', attachment, expiresAt: '2099-01-01T00:00:00Z' },
          },
        ],
      ),
    )
  }
  stage('notes', 'first.png')
  await screen.findByRole('button', { name: 'Remove first.png' })
  await userEvent.click(screen.getByRole('button', { name: 'Next' }))
  expect(screen.queryByRole('button', { name: 'Remove first.png' })).not.toBeInTheDocument()
  stage('second', 'second.png')
  await screen.findByRole('button', { name: 'Remove second.png' })
  await userEvent.click(screen.getByRole('button', { name: 'Submit' }))
  expect(dispatched[0]).toMatchObject({
    answers: { notes: '', second: '' },
    attachmentsByQuestionId: {
      notes: [expect.objectContaining({ name: 'first.png' })],
      second: [expect.objectContaining({ name: 'second.png' })],
    },
  })
  expect(screen.getByRole('button', { name: 'Remove second.png' })).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Back' }))
  expect(screen.getByRole('button', { name: 'Remove first.png' })).toBeInTheDocument()
})
