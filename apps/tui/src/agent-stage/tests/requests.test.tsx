import assert from 'node:assert/strict'
import { act } from 'react'
import { approvalRequestIdSchema, turnIdSchema } from '@workspace/contracts'
import * as v from 'valibot'
import { test, expect } from '../../../test/fixtures'
import { makeTestServer } from '../../../test/server'
import { appendAgentRequest, renderAgentStage } from '../../../test/factories/agent-stage'
import { runPaletteCommand } from '../../../test/actions'

// The SDK's defaultToNo: an ask it marked risky must not be one stray digit from approval.
test('a risky approval takes no digit shortcut', async () => {
  const server = await makeTestServer({ providerRuntime: true })
  const app = await renderAgentStage(server, { conversation: true, width: 60 })
  const { frame, submission } = app
  assert(submission)
  try {
    await act(async () => {
      await appendAgentRequest(server, {
        sessionId: submission.command.sessionId,
        turnId: v.parse(turnIdSchema, 'approval-risky-turn'),
        kind: 'approval.requested',
        payload: {
          requestId: v.parse(approvalRequestIdSchema, 'approval-risky'),
          requestKind: 'command',
          detail: 'rm -rf build',
          defaultToNo: true,
        },
      })
    })
    await expectFocus(frame, 'agent-approval')
    await act(async () => {
      frame.mockInput.pressKey('4')
      await frame.renderOnce()
    })
    expect(frame.captureCharFrame()).not.toContain('4 Allow')
    expect(server.providerAdapter.approvalResponses).toHaveLength(0)
  } finally {
    await app.cleanup()
    await server.cleanup()
  }
})

// Digits in queued composer input must never accept a newly arrived approval.
test('an approval waits for typing to stop, preserves the draft, and sends only the intentional decision', async () => {
  const server = await makeTestServer({ providerRuntime: true })
  const app = await renderAgentStage(server, { conversation: true, width: 60 })
  const { frame, submission } = app
  assert(submission)
  try {
    await expectFocus(frame, 'agent-composer')
    const requestId = v.parse(approvalRequestIdSchema, 'approval-native')
    const approvalTurnId = v.parse(turnIdSchema, 'approval-native-turn')
    await act(async () => {
      await frame.mockInput.typeText('Keep typing ')
      await appendAgentRequest(server, {
        sessionId: submission.command.sessionId,
        turnId: approvalTurnId,
        kind: 'approval.requested',
        payload: { requestId, requestKind: 'command', detail: 'Run pwd?' },
      })
      await frame.mockInput.typeText('123 more draft')
    })
    await act(async () => {
      await frame.renderOnce()
    })
    expect(frame.captureCharFrame()).toContain('Keep typing 123 more draft')
    expect(server.providerAdapter.approvalResponses).toHaveLength(0)
    await expectFocus(frame, 'agent-approval')
    expect(server.providerAdapter.approvalResponses).toHaveLength(0)
    await runPaletteCommand(frame, 'Toggle session rail')
    await expectFocus(frame, 'agent-rail')
    await runPaletteCommand(frame, 'Toggle session rail')
    await expectFocus(frame, 'agent-approval')
    expect(server.providerAdapter.approvalResponses).toHaveLength(0)
    // Default options are Cancel, Deny, Allow for this session, Allow; 2 is Deny.
    await act(async () => {
      frame.mockInput.pressKey('2')
    })
    await expect.poll(() => server.providerAdapter.approvalResponses.length).toBe(1)
    expect(server.providerAdapter.approvalResponses[0]).toMatchObject({
      requestId,
      decision: 'decline',
    })
    await act(async () => {
      await appendAgentRequest(server, {
        sessionId: submission.command.sessionId,
        turnId: approvalTurnId,
        kind: 'approval.resolved',
        payload: { requestId },
      })
    })
    await expect
      .poll(async () => {
        await act(async () => {
          await frame.renderOnce()
        })
        return frame.captureCharFrame()
      })
      .toContain('Keep typing 123 more draft')
    await expectFocus(frame, 'agent-composer')
    await act(async () => {
      await frame.mockInput.typeText(' continued')
    })
    await act(async () => {
      await frame.renderOnce()
    })
    expect(frame.captureCharFrame()).toContain('Keep typing 123 more draft continued')
  } finally {
    await app.cleanup()
    await server.cleanup()
  }
})

test('secret questions mask every character and send the complete answer on immediate Enter', async () => {
  const server = await makeTestServer({ providerRuntime: true })
  const app = await renderAgentStage(server, { conversation: true })
  const { frame, submission } = app
  assert(submission)
  try {
    const requestId = v.parse(approvalRequestIdSchema, 'question-native')
    await act(async () => {
      await appendAgentRequest(server, {
        sessionId: submission.command.sessionId,
        turnId: submission.command.turnId,
        kind: 'user-input.requested',
        payload: {
          requestId,
          questions: [
            {
              id: 'credential',
              prompt: 'Enter the test credential',
              secret: true,
              answerKind: 'text',
            },
          ],
        },
      })
    })
    await expectFocus(frame, 'agent-question')
    await act(async () => {
      await frame.mockInput.typeText('private-value-29')
    })
    await act(async () => {
      await frame.renderOnce()
    })
    expect(frame.captureCharFrame()).not.toContain('private-value-29')
    expect(frame.captureCharFrame()).toContain('••••')
    await act(async () => {
      await frame.mockInput.typeText('!')
      frame.mockInput.pressEnter()
    })
    await expect.poll(() => server.providerAdapter.userInputResponses.length).toBe(1)
    expect(server.providerAdapter.userInputResponses[0]).toMatchObject({
      requestId,
      answers: { credential: 'private-value-29!' },
    })
  } finally {
    await app.cleanup()
    await server.cleanup()
  }
})

test('leaving a session during the typing cooldown keeps focus in the new draft', async ({
  server,
}) => {
  const app = await renderAgentStage(server, { conversation: true, width: 60 })
  const { frame, submission } = app
  assert(submission)
  const requestId = v.parse(approvalRequestIdSchema, 'approval-left-session')
  try {
    await act(async () => {
      await appendAgentRequest(server, {
        sessionId: submission.command.sessionId,
        turnId: submission.command.turnId,
        kind: 'approval.requested',
        payload: { requestId, requestKind: 'command', detail: 'Run pwd?' },
      })
    })
    await frame.renderOnce()
    expect(frame.captureCharFrame()).toContain('Pause typing')
    await runPaletteCommand(frame, 'New session')
    await expectFocus(frame, 'agent-composer')
    await act(async () => {
      await frame.mockInput.typeText('2 in the new draft')
    })
    await frame.renderOnce()
    expect(frame.captureCharFrame()).toContain('2 in the new draft')
    expect(frame.captureCharFrame()).not.toContain('Approval needed')
    expect(server.providerAdapter.approvalResponses).toHaveLength(0)
  } finally {
    await app.cleanup()
  }
})

test('out-of-range question shortcuts preserve the supported choices', async ({ server }) => {
  const app = await renderAgentStage(server, { conversation: true })
  assert(app.submission)
  const ids = { sessionId: app.submission.command.sessionId, turnId: app.submission.command.turnId }
  try {
    await act(async () => {
      await appendAgentRequest(server, {
        ...ids,
        kind: 'user-input.requested',
        payload: {
          requestId: v.parse(approvalRequestIdSchema, 'choice-shortcuts'),
          questions: [
            {
              id: 'choice',
              prompt: 'Choose one',
              answerKind: 'single-select',
              allowOther: false,
              options: [
                { label: 'Alpha', value: 'a' },
                { label: 'Beta', value: 'b' },
              ],
            },
          ],
        },
      })
    })
    await expectFocus(app.frame, 'agent-question')
    await act(async () => {
      app.frame.mockInput.pressKey('9')
    })
    await act(async () => {
      await app.frame.renderOnce()
    })
    expect(app.frame.captureCharFrame()).toContain('Alpha')
    expect(app.frame.captureCharFrame()).toContain('Beta')
    expect(app.frame.captureCharFrame()).not.toContain('Type your answer')
    await act(async () => {
      app.frame.mockInput.pressKey('2')
    })
    await act(async () => {
      await app.frame.renderOnce()
    })
    expect(app.frame.captureCharFrame()).toContain('[x] 2 Beta')
  } finally {
    await app.cleanup()
  }
})

test.for([
  { overlay: 'command-palette', origin: 'agent-approval' },
  { overlay: 'agent-model-filter', origin: 'agent-approval' },
  { overlay: 'command-palette', origin: 'agent-rail' },
])(
  'approval resolution preserves $overlay focus opened from $origin',
  async ({ overlay, origin }, { server }) => {
    const app = await renderAgentStage(server, { conversation: true, width: 60 })
    assert(app.submission)
    const { frame } = app
    const ids = {
      sessionId: app.submission.command.sessionId,
      turnId: app.submission.command.turnId,
    }
    const requestId = v.parse(approvalRequestIdSchema, `approval-${overlay}`)
    try {
      await act(async () => {
        await appendAgentRequest(server, {
          ...ids,
          kind: 'approval.requested',
          payload: { requestId, requestKind: 'command', detail: 'Run pwd?' },
        })
      })
      await expectFocus(frame, 'agent-approval')
      if (origin === 'agent-rail') await runPaletteCommand(frame, 'Toggle session rail')
      if (overlay === 'command-palette')
        await act(async () => {
          frame.mockInput.pressKey('F1')
        })
      if (overlay === 'agent-model-filter') await runPaletteCommand(frame, 'Choose model')
      await expectFocus(frame, overlay)
      await act(async () => {
        await appendAgentRequest(server, {
          ...ids,
          kind: 'approval.resolved',
          payload: { requestId },
        })
      })
      await act(async () => {
        await frame.renderOnce()
      })
      expect(frame.renderer.currentFocusedRenderable?.id).toBe(overlay)
      await act(async () => {
        frame.mockInput.pressKey('ESCAPE')
      })
      await expectFocus(frame, origin === 'agent-approval' ? 'agent-composer' : 'agent-rail')
    } finally {
      await app.cleanup()
    }
  },
)

async function expectFocus(
  frame: Awaited<ReturnType<typeof renderAgentStage>>['frame'],
  widget: string,
) {
  await expect
    .poll(
      async () => {
        await frame.renderOnce()
        return frame.renderer.currentFocusedRenderable?.id
      },
      { timeout: 5_000 },
    )
    .toBe(widget)
}
