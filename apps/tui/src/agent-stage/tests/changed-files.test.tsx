import assert from 'node:assert/strict'
import { act } from 'react'
import { SelectRenderable } from '@opentui/core'
import { commandIdSchema, turnIdSchema } from '@workspace/contracts'
import { orchestrationForApp } from 'server/testing'
import * as v from 'valibot'
import { test, expect } from '../../../test/fixtures'
import { renderAgentStage } from '../../../test/factories/agent-stage'
import { runPaletteCommand } from '../../../test/actions'

test('session-wide changed files paginates past page one to reach checkpoint 1 of 101', async ({
  server,
}) => {
  const app = await renderAgentStage(server, { conversation: true })
  try {
    const engine = orchestrationForApp(server.app)
    assert(engine)
    const sessionId = app.submission?.command.sessionId
    assert(sessionId)
    const at = new Date().toISOString()
    await act(async () => {
      for (let turn = 1; turn <= 101; turn += 1) {
        await engine.dispatch({
          type: 'session.turn.diff.complete',
          commandId: v.parse(commandIdSchema, `checkpoint-${turn}`),
          sessionId,
          turnId: v.parse(turnIdSchema, `fixture-turn-${turn}`),
          checkpointRef: `refs/fixture/${turn}`,
          checkpointTurnCount: turn,
          completedAt: at,
          createdAt: at,
          files: [
            {
              path: `changed-in-turn-${turn}.txt`,
              kind: 'modified',
              additions: 1,
              deletions: 0,
            },
          ],
          status: 'ready',
        })
      }
    })
    await runPaletteCommand(app.frame, 'Show changed files')
    await expect
      .poll(
        async () => {
          await act(async () => {
            await app.frame.renderOnce()
          })
          const select = app.frame.renderer.root.findDescendantById('agent-changed-files')
          if (!(select instanceof SelectRenderable)) return []
          return select.options.map((option) => option.name)
        },
        { timeout: 5_000 },
      )
      .toEqual(expect.arrayContaining(['changed-in-turn-1.txt', 'changed-in-turn-101.txt']))
  } finally {
    await app.cleanup()
  }
})
