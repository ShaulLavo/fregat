import {
  sessionDetailSnapshot,
  shellSnapshot,
  TEST_ENVIRONMENT_ID as FIXTURE_ENVIRONMENT_ID,
} from '../../../../../test/factories/chat'
import { act, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  approvalRequestIdSchema,
  eventIdSchema,
  turnIdSchema,
  type ClientOrchestrationCommand,
  type OrchestrationPendingApproval,
  type OrchestrationSessionActivity,
} from '@workspace/contracts'
import * as v from 'valibot'

import { PendingApprovalPanel } from '@/features/chat/components/requests/pending-approval-panel'
import { ChatPendingRequestsProvider } from '@/features/chat/components/requests/pending-requests-provider'
import { unsupportedChatTransport } from '../../../../../test/factories/chat-transport'
import { useChatProjectionStore } from '@/lib/chat-session/state/chat-projection-store'
import { expect, test } from '../../../../../test/fixtures'
import { sessionActivity, session as sessionFactory } from '../../../../../test/factories/chat'
import { renderWithProviders } from '../../../../../test/render'

const REQUEST_ID = 'approval-1'

test('an open approval renders its command and offers every decision', () => {
  renderPanel([pendingApproval()])

  expect(screen.getByRole('alert', { name: 'Pending approvals' })).toBeInTheDocument()
  expect(screen.getByLabelText('Command')).toHaveTextContent('rm -rf build')
  for (const label of ['Allow', 'Allow for this session', 'Deny', 'Cancel']) {
    expect(screen.getByRole('button', { name: label })).toBeEnabled()
  }
})

test('app access renders only advertised decisions and dispatches permanent approval', async () => {
  const { dispatched } = renderPanel([
    pendingApproval({
      requestKind: 'app-access',
      requestType: 'mcp_elicitation_approval',
      detail: 'Safari access',
      options: [
        { decision: 'decline', label: 'Decline' },
        { decision: 'acceptAlways', label: 'Always allow Safari' },
        { decision: 'accept', label: 'Allow once' },
      ],
    }),
  ])
  expect(screen.getByRole('region', { name: 'App access' })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Allow for this session' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Always allow Safari' }))
  expect(dispatched).toMatchObject([
    { requestId: REQUEST_ID, decision: 'acceptAlways', type: 'session.approval.respond' },
  ])
})

test('allowing dispatches the respond command for that request', async () => {
  const { dispatched } = renderPanel([pendingApproval()])

  await userEvent.click(screen.getByRole('button', { name: 'Allow' }))

  expect(dispatched).toHaveLength(1)
  expect(dispatched[0]).toMatchObject({
    decision: 'accept',
    requestId: REQUEST_ID,
    type: 'session.approval.respond',
  })
  expect(await screen.findByText('Response sent. Waiting for agent…')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Allow' })).toBeDisabled()
})

test('an accepted response becomes retryable when the provider rejects that attempt', async () => {
  const { dispatched, update } = renderPanel([pendingApproval()])
  await userEvent.click(screen.getByRole('button', { name: 'Allow' }))
  await screen.findByText('Response sent. Waiting for agent…')
  act(() =>
    update(
      [pendingApproval()],
      [
        sessionActivity({
          id: v.parse(eventIdSchema, 'approval-attempt-failed'),
          kind: 'provider.approval.respond.failed',
          tone: 'error',
          payload: {
            commandId: dispatched[0]?.commandId,
            requestId: REQUEST_ID,
            detail: 'The provider could not accept the response.',
          },
        }),
      ],
    ),
  )
  expect(screen.getByRole('button', { name: 'Allow' })).toBeEnabled()
  expect(screen.getByText(/The provider could not accept the response\./u)).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Allow' }))
  expect(dispatched).toHaveLength(2)
  expect(screen.getByRole('button', { name: 'Allow' })).toBeDisabled()
})

test('each decision sends its own verb', async () => {
  const { dispatched } = renderPanel([pendingApproval()])

  await userEvent.click(screen.getByRole('button', { name: 'Deny' }))

  expect(dispatched[0]).toMatchObject({ decision: 'decline', type: 'session.approval.respond' })
})

test('a resolved approval leaves nothing to answer', () => {
  renderPanel([])

  expect(screen.queryByRole('alert', { name: 'Pending approvals' })).not.toBeInTheDocument()
})

test('only the oldest approval is shown and resolving it reveals the next request', () => {
  const nextApproval = pendingApproval({
    createdAt: '2026-05-28T00:00:05.000Z',
    detail: 'cat package.json',
    requestId: v.parse(approvalRequestIdSchema, 'approval-2'),
  })
  const { update } = renderPanel([pendingApproval(), nextApproval])

  expect(screen.getByText('1/2')).toBeInTheDocument()
  expect(screen.getByLabelText('Command')).toHaveTextContent('rm -rf build')
  expect(screen.queryByText('cat package.json')).not.toBeInTheDocument()
  expect(screen.getAllByRole('button', { name: 'Allow' })).toHaveLength(1)

  act(() => update([nextApproval]))

  expect(screen.queryByText('1/2')).not.toBeInTheDocument()
  expect(screen.getByLabelText('Command')).toHaveTextContent('cat package.json')
  expect(screen.queryByText('rm -rf build')).not.toBeInTheDocument()
})

test('the complete approval detail is keyboard accessible without truncation', () => {
  const detail = `bun run build\n${'echo checking workspace\n'.repeat(30)}bun run install-release`
  renderPanel([pendingApproval({ detail })])

  expect(screen.getByLabelText('Command').textContent).toBe(detail)
  expect(screen.getByLabelText('Command')).toHaveAttribute('tabindex', '0')
})

test('the decisions stay disabled while a response is in flight', async () => {
  // Never settles, so the row is observed mid-dispatch rather than after it.
  renderPanel([pendingApproval()], () => new Promise(() => {}))

  await userEvent.click(screen.getByRole('button', { name: 'Allow' }))

  expect(await screen.findByRole('button', { name: 'Allow' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Deny' })).toBeDisabled()
  expect(screen.getByText('Sending response…')).toBeVisible()
})

test('a failed dispatch re-enables the row so the agent can still be unblocked', async () => {
  renderPanel([pendingApproval()], () => Promise.reject(new Error('offline')))

  await userEvent.click(screen.getByRole('button', { name: 'Allow' }))

  expect(await screen.findByRole('button', { name: 'Allow' })).toBeEnabled()
  expect(screen.getByText('Could not send your response. offline')).toBeVisible()
})

function pendingApproval(
  overrides: Partial<OrchestrationPendingApproval> = {},
): OrchestrationPendingApproval {
  return {
    args: [],
    createdAt: '2026-05-28T00:00:03.000Z',
    defaultToNo: false,
    detail: 'rm -rf build',
    options: [
      { decision: 'accept', label: 'Allow' },
      { decision: 'acceptForSession', label: 'Allow for this session' },
      { decision: 'decline', label: 'Deny' },
      { decision: 'cancel', label: 'Cancel' },
    ],
    requestId: v.parse(approvalRequestIdSchema, REQUEST_ID),
    requestKind: 'command',
    requestType: 'exec_command_approval',
    submittedDecision: null,
    turnId: v.parse(turnIdSchema, 'turn-1'),
    ...overrides,
  }
}

function renderPanel(
  approvals: OrchestrationPendingApproval[],
  dispatch?: () => Promise<{ result: null; deduped: boolean; sequence: number }>,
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
  let seq = 1
  const sync = (
    nextApprovals: OrchestrationPendingApproval[],
    activities: OrchestrationSessionActivity[] = [],
  ) => {
    useChatProjectionStore.getState().syncSessionDetailSnapshot(
      FIXTURE_ENVIRONMENT_ID,
      sessionDetailSnapshot({
        session: seeded,
        activities,
        outstandingRequests: { approvals: nextApprovals, userInputs: [] },
        snapshotSequence: seq++,
      }),
    )
  }
  sync(approvals)

  const dispatched: ClientOrchestrationCommand[] = []
  const dispatchCommand = async (command: ClientOrchestrationCommand) => {
    dispatched.push(command)
    if (dispatch) return dispatch()
    return { result: null, deduped: false, sequence: seq }
  }

  renderWithProviders(
    <ChatPendingRequestsProvider
      transport={unsupportedChatTransport({ dispatchCommand })}
      sessionId={seeded.id}
    >
      <PendingApprovalPanel />
    </ChatPendingRequestsProvider>,
  )

  return { dispatched, update: sync }
}
