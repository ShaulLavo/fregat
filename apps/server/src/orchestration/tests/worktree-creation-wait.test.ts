import { commandIdSchema, worktreeIdSchema } from '@workspace/contracts'
import * as v from 'valibot'
import { afterEach, expect, test, vi } from 'vitest'
import { closeTestApps, createTestDatabase } from '../../../test/server'
import { initializePlatformDatabase } from '../../db/initialize'
import { OrchestrationEventStore } from '../event-store'
import { WorktreeCreationWait } from '../worktrees/worktree-creation-wait'

afterEach(closeTestApps)

test('an outstanding creation wait expires and releases its timer', async () => {
  const { db } = createTestDatabase()
  initializePlatformDatabase(db)
  const wait = new WorktreeCreationWait(new OrchestrationEventStore(db))
  const worktreeId = v.parse(worktreeIdSchema, crypto.randomUUID())
  const operationId = v.parse(commandIdSchema, 'unfinished-creation')

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const pending = wait.wait(worktreeId, operationId)
    await vi.runOnlyPendingTimersAsync()
    await expect(pending).resolves.toEqual({ state: 'timed-out' })
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    wait.close()
    vi.useRealTimers()
  }
})
