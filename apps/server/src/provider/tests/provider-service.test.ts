import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Database } from 'bun:sqlite'
import type { WideEvent } from 'evlog'
import { readFsLogs } from 'evlog/fs'
import { describe, expect, it, vi } from 'vitest'
import {
  createOrchestrationFixture,
  FIXTURE_SESSION_ID,
  mockRuntime,
  sessionFrom,
} from '../../../test/factories/orchestration'
import {
  flushObservability,
  initializeObservability,
  resetObservabilityForTests,
} from '../../observability/runtime'
import { OrchestrationProjectionPipeline } from '../../orchestration/projection-pipeline'
import {
  domainBootstrap,
  domainEvent,
  DOMAIN_IDS,
} from '../../orchestration/tests/factories/session-domain'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import * as v from 'valibot'
import {
  DEFAULT_INTERACTION_MODE,
  DEFAULT_PROVIDER_INSTANCE_ID,
  DEFAULT_RUNTIME_MODE,
  providerInstanceIdSchema,
  sessionIdSchema,
  turnIdSchema,
  worktreeIdSchema,
} from '@workspace/contracts'
import { initializePlatformDatabase } from '../../db/initialize'
import * as schema from '../../db/schema'
import { WorktreeExecutionGate } from '../../orchestration/worktrees/worktree-execution-gate'
import { MockProviderAdapter } from '../adapters/mock'
import { MOCK_DRIVER_KIND, mockDriver } from '../drivers/mock'
import { ProviderAdapterRegistry } from '../provider-adapter-registry'
import { ProviderService } from '../provider-service'
import { ProviderSessionDirectory } from '../provider-session-directory'
import { ProviderRuntimeEventStream } from '../provider-runtime-event-stream'
import type { ProviderRuntimeEvent, ProviderTurnInput } from '../types'

describe('ProviderService', () => {
  it('removes a stopped task before returning, while preserving failed stops and other tasks', async () => {
    const fixture = createFixture()
    const stream = new ProviderRuntimeEventStream()
    const stop = vi.fn(async () => {})
    const adapter = Object.assign(new MockProviderAdapter(), { stopBackgroundTask: stop })
    const subscribe = adapter.subscribeEvents.bind(adapter)
    adapter.subscribeEvents = (subscriber) => {
      const off = subscribe(subscriber)
      const offTasks = stream.subscribe(subscriber)
      return () => {
        off()
        offTasks()
      }
    }
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    const input = providerTurnInput()
    try {
      await service.ensureRuntime({
        providerInstanceId: input.providerInstanceId,
        runtimeMode: input.runtimeMode,
        runtimePayload: providerSessionPayload(input),
        runtimeEpoch: input.runtimeEpoch,
        sessionId: input.sessionId,
      })
      stream.publish({
        type: 'tasks.roster',
        eventId: 'tasks',
        createdAt: new Date().toISOString(),
        sessionId: input.sessionId,
        runtimeEpoch: input.runtimeEpoch,
        payload: {
          tasks: [
            { taskId: 'one', taskType: 'shell', description: 'Watch files' },
            { taskId: 'two', taskType: 'shell', description: 'Run tests' },
          ],
        },
      })
      await service.drainRuntimeEvents()
      stop.mockRejectedValueOnce(new Error('stop rejected'))
      await expect(
        service.stopBackgroundTask({ sessionId: input.sessionId, taskId: 'one' }),
      ).rejects.toThrow('stop rejected')
      expect(service.backgroundTaskRoster(input.sessionId).tasks).toHaveLength(2)
      await service.stopBackgroundTask({ sessionId: input.sessionId, taskId: 'one' })
      expect(service.backgroundTaskRoster(input.sessionId)).toEqual({
        supported: true,
        tasks: [{ taskId: 'two', taskType: 'shell', description: 'Run tests' }],
      })
    } finally {
      await service.shutdown()
      fixture.close()
    }
  })

  it('reclaims an idle runtime periodically without another launch and clears its timer on shutdown', async () => {
    vi.useFakeTimers()
    const fixture = createFixture()
    const adapter = new MockProviderAdapter()
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    try {
      const input = await startReadyRuntime(service, fixture.database)
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
      expect(await adapter.hasRuntime({ sessionId: input.sessionId })).toBe(true)
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
      expect(await adapter.hasRuntime({ sessionId: input.sessionId })).toBe(false)
      await service.shutdown()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      await service.shutdown()
      fixture.close()
      vi.useRealTimers()
    }
  })

  it('holds silent monitor rosters through periodic and launch sweeps, then releases empty rosters', async () => {
    vi.useFakeTimers()
    const fixture = createFixture()
    const adapter = new MockProviderAdapter()
    const stream = new ProviderRuntimeEventStream()
    const subscribe = adapter.subscribeEvents.bind(adapter)
    adapter.subscribeEvents = (subscriber) => {
      const original = subscribe(subscriber)
      const off = stream.subscribe(subscriber)
      return () => {
        original()
        off()
      }
    }
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    try {
      const input = await startReadyRuntime(service, fixture.database)
      const roster: Extract<ProviderRuntimeEvent, { type: 'tasks.roster' }> = {
        type: 'tasks.roster',
        eventId: 'monitor-roster',
        createdAt: new Date().toISOString(),
        sessionId: input.sessionId,
        runtimeEpoch: input.runtimeEpoch,
        payload: { tasks: [{ taskId: 'watch', taskType: 'monitor', description: 'Watch logs' }] },
      }
      stream.publish(roster)
      await service.drainRuntimeEvents()
      expect(service.backgroundLiveness(input.sessionId)).toBe('monitoring')
      await vi.advanceTimersByTimeAsync(35 * 60 * 1000)
      expect(await adapter.hasRuntime({ sessionId: input.sessionId })).toBe(true)
      const other = providerTurnInput()
      await service.ensureRuntime({
        providerInstanceId: other.providerInstanceId,
        runtimeMode: other.runtimeMode,
        runtimeEpoch: other.runtimeEpoch,
        sessionId: other.sessionId,
        runtimePayload: providerSessionPayload(other),
      })
      await service.drainRuntimeEvents()
      expect(await adapter.hasRuntime({ sessionId: input.sessionId })).toBe(true)
      expect(service.backgroundLiveness(other.sessionId)).toBeNull()
      stream.publish({ ...roster, runtimeEpoch: 'stale-epoch', payload: { tasks: [] } })
      await service.drainRuntimeEvents()
      expect(service.backgroundLiveness(input.sessionId)).toBe('monitoring')
      stream.publish({ ...roster, payload: { tasks: [] } })
      stream.publish({
        ...roster,
        type: 'task.started',
        payload: { taskId: 'watch', taskType: 'monitor' },
      })
      await service.drainRuntimeEvents()
      expect(service.backgroundLiveness(input.sessionId)).toBeNull()
      await vi.advanceTimersByTimeAsync(35 * 60 * 1000)
      expect(await adapter.hasRuntime({ sessionId: input.sessionId })).toBe(false)
      expect(service.backgroundLiveness(input.sessionId)).toBeNull()
    } finally {
      await service.shutdown()
      fixture.close()
      vi.useRealTimers()
    }
  })

  it('drops a native roster when a released session identity moves to another provider instance', async () => {
    const fixture = createFixture()
    const adapter = new MockProviderAdapter()
    const replacementId = v.parse(providerInstanceIdSchema, 'replacement')
    const replacement = new MockProviderAdapter({ providerInstanceId: replacementId })
    const stream = new ProviderRuntimeEventStream()
    const subscribe = adapter.subscribeEvents.bind(adapter)
    adapter.subscribeEvents = (subscriber) => {
      const off = subscribe(subscriber)
      const offTasks = stream.subscribe(subscriber)
      return () => {
        off()
        offTasks()
      }
    }
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter, replacement],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    try {
      const input = await startReadyRuntime(service, fixture.database)
      const roster: Extract<ProviderRuntimeEvent, { type: 'tasks.roster' }> = {
        type: 'tasks.roster',
        eventId: 'old-roster',
        createdAt: new Date().toISOString(),
        sessionId: input.sessionId,
        runtimeEpoch: input.runtimeEpoch,
        payload: {
          tasks: [{ taskId: 'old-watch', taskType: 'monitor', description: 'Watch logs' }],
        },
      }
      stream.publish(roster)
      await service.drainRuntimeEvents()
      expect(service.backgroundLiveness(input.sessionId)).toBe('monitoring')
      await service.stopRuntime({ sessionId: input.sessionId })
      service.deleteBinding(input.sessionId)
      await service.ensureRuntime({
        sessionId: input.sessionId,
        runtimeEpoch: 'replacement-epoch',
        providerInstanceId: replacementId,
        runtimeMode: input.runtimeMode,
        runtimePayload: {
          ...providerSessionPayload(input),
          modelSelection: {
            ...input.modelSelection,
            providerInstanceId: replacementId,
          },
        },
      })
      await service.drainRuntimeEvents()
      expect(service.backgroundLiveness(input.sessionId)).toBeNull()
      stream.publish(roster)
      await service.drainRuntimeEvents()
      expect(service.backgroundLiveness(input.sessionId)).toBeNull()
      expect(await replacement.hasRuntime({ sessionId: input.sessionId })).toBe(true)
    } finally {
      await service.shutdown()
      fixture.close()
    }
  })

  it('keeps a silent background runtime during periodic sweeps and reaps it after work ends', async () => {
    vi.useFakeTimers()
    const fixture = createFixture()
    const hasBackgroundWork = vi.fn(async () => true)
    const adapter = Object.assign(new MockProviderAdapter(), { hasBackgroundWork })
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    try {
      const input = await startReadyRuntime(service, fixture.database)
      await vi.advanceTimersByTimeAsync(35 * 60 * 1000)
      expect(hasBackgroundWork).toHaveBeenCalledWith({ sessionId: input.sessionId })
      expect(await adapter.hasRuntime({ sessionId: input.sessionId })).toBe(true)
      hasBackgroundWork.mockResolvedValue(false)
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
      expect(await adapter.hasRuntime({ sessionId: input.sessionId })).toBe(false)
    } finally {
      await service.shutdown()
      fixture.close()
      vi.useRealTimers()
    }
  })

  it.each(['runtime-activity', 'child-task', 'concurrent-resume', 'shutdown'] as const)(
    'rechecks %s after an asynchronous silent terminal check',
    async (activity) => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const fixture = createFixture()
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<boolean>()
      const adapter = Object.assign(new MockProviderAdapter(), {
        hasBackgroundWork: async () => {
          entered.resolve()
          return release.promise
        },
      })
      const stream = new ProviderRuntimeEventStream()
      const subscribe = adapter.subscribeEvents.bind(adapter)
      adapter.subscribeEvents = (subscriber) => {
        const original = subscribe(subscriber),
          tasks = stream.subscribe(subscriber)
        return () => {
          original()
          tasks()
        }
      }
      const directory = new ProviderSessionDirectory(fixture.database)
      const service = startedProviderService({
        adapterRegistry: new ProviderAdapterRegistry({
          adapters: [adapter],
          services: { cwd: process.cwd() },
        }),
        sessionDirectory: directory,
      })
      try {
        const input = await startReadyRuntime(service, fixture.database)
        const stop = service.stopRuntime({
          sessionId: input.sessionId,
          idleBefore: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        })
        await entered.promise
        let shutdown: Promise<void> | undefined
        if (activity === 'runtime-activity') {
          vi.setSystemTime(Date.now() + 6_000)
          directory.markSeen(input.sessionId)
        }
        if (activity === 'child-task') {
          stream.publish({
            type: 'task.started',
            eventId: 'silent-check-child',
            createdAt: new Date().toISOString(),
            sessionId: input.sessionId,
            runtimeEpoch: input.runtimeEpoch,
            payload: { taskId: 'child', taskType: 'agent', status: 'running' },
          })
          await service.drainRuntimeEvents()
        }
        if (activity === 'concurrent-resume')
          await service.ensureRuntime({
            providerInstanceId: input.providerInstanceId,
            runtimeMode: input.runtimeMode,
            runtimeEpoch: 'resumed-epoch',
            sessionId: input.sessionId,
            runtimePayload: providerSessionPayload(input),
          })
        if (activity === 'shutdown') shutdown = service.shutdown()
        release.resolve(false)
        expect(await stop).toBeNull()
        if (shutdown) await shutdown
        else expect(await adapter.hasRuntime({ sessionId: input.sessionId })).toBe(true)
      } finally {
        release.resolve(false)
        await service.shutdown()
        fixture.close()
        vi.useRealTimers()
      }
    },
  )

  it('names the schedules a settings change ends, on the new runtime’s timeline', async () => {
    const fixture = createFixture()
    const adapter = new MockProviderAdapter({ wakeupMinutes: 30 })
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    const events: ProviderRuntimeEvent[] = []
    service.subscribeRuntimeEvents((event) => {
      events.push(event)
    })
    const turn = providerTurnInput()
    try {
      await service.sendTurn(turn)
      await service.drainRuntimeEvents()
      expect(service.sleepingUntil(turn.sessionId)).not.toBeNull()

      await service.ensureRuntime({
        providerInstanceId: turn.providerInstanceId,
        runtimeMode: turn.runtimeMode,
        runtimeEpoch: 'runtime-epoch-2',
        sessionId: turn.sessionId,
        runtimePayload: {
          ...providerSessionPayload(turn),
          modelSelection: { ...turn.modelSelection, model: 'gpt-5.5' },
        },
      })
      await service.drainRuntimeEvents()

      expect(events.filter((event) => event.type === 'runtime.warning')).toMatchObject([
        {
          payload: { message: 'The agent restarted with the new settings and ended its schedule.' },
          runtimeEpoch: 'runtime-epoch-2',
        },
      ])
      expect(service.sleepingUntil(turn.sessionId)).toBeNull()
    } finally {
      await service.shutdown()
      fixture.close()
    }
  })

  it('keeps a sleeping runtime past the idle deadline, and reclaims it once its schedules end', async () => {
    vi.useFakeTimers()
    const fixture = createFixture()
    const stream = new ProviderRuntimeEventStream()
    const adapter = new MockProviderAdapter()
    const subscribe = adapter.subscribeEvents.bind(adapter)
    adapter.subscribeEvents = (subscriber) => {
      const off = subscribe(subscriber)
      const offSchedules = stream.subscribe(subscriber)
      return () => {
        off()
        offSchedules()
      }
    }
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    try {
      const input = await startReadyRuntime(service, fixture.database)
      const report = (schedules: { id: string; schedule: string }[]) =>
        stream.publish({
          type: 'schedules.updated',
          eventId: crypto.randomUUID(),
          createdAt: new Date().toISOString(),
          sessionId: input.sessionId,
          runtimeEpoch: input.runtimeEpoch,
          payload: {
            schedules: schedules.map((item) => ({ ...item, prompt: 'poll', recurring: true })),
          },
        })
      report([{ id: 'hourly', schedule: '0 * * * *' }])
      await service.drainRuntimeEvents()
      expect(service.sleepingUntil(input.sessionId)).not.toBeNull()
      expect(service.sessionSchedules(input.sessionId).schedules).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(40 * 60 * 1000)
      expect(await adapter.hasRuntime({ sessionId: input.sessionId })).toBe(true)

      report([])
      await service.drainRuntimeEvents()
      expect(service.sleepingUntil(input.sessionId)).toBeNull()
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
      expect(await adapter.hasRuntime({ sessionId: input.sessionId })).toBe(false)
    } finally {
      await service.shutdown()
      fixture.close()
      vi.useRealTimers()
    }
  })

  it('reads a goal set with /goal, and pauses and clears it through the service', async () => {
    const fixture = createFixture()
    const adapter = new MockProviderAdapter()
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    const turn = { ...providerTurnInput(), messageText: '/goal Make the suite green' }
    try {
      await service.sendTurn(turn)
      await service.drainRuntimeEvents()
      expect(service.sessionGoal(turn.sessionId)).toMatchObject({
        controllable: true,
        goal: { objective: 'Make the suite green', status: 'active' },
      })
      expect(
        await service.controlGoal({ action: 'pause', sessionId: turn.sessionId }),
      ).toMatchObject({ goal: { status: 'paused' } })
      expect(
        await service.controlGoal({ action: 'clear', sessionId: turn.sessionId }),
      ).toMatchObject({ goal: null })
    } finally {
      await service.shutdown()
      fixture.close()
    }
  })

  it('keeps a runtime working toward an active goal, and reclaims it once the goal pauses', async () => {
    vi.useFakeTimers()
    const fixture = createFixture()
    const stream = new ProviderRuntimeEventStream()
    const adapter = new MockProviderAdapter()
    const subscribe = adapter.subscribeEvents.bind(adapter)
    adapter.subscribeEvents = (subscriber) => {
      const off = subscribe(subscriber)
      const offGoals = stream.subscribe(subscriber)
      return () => {
        off()
        offGoals()
      }
    }
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    try {
      const input = await startReadyRuntime(service, fixture.database)
      const report = (status: 'active' | 'paused') =>
        stream.publish({
          type: 'goal.updated',
          eventId: crypto.randomUUID(),
          createdAt: new Date().toISOString(),
          sessionId: input.sessionId,
          runtimeEpoch: input.runtimeEpoch,
          payload: {
            goal: {
              objective: 'Ship',
              status,
              tokenBudget: null,
              tokensUsed: 1,
              timeUsedSeconds: 1,
              iterations: null,
              lastReason: null,
            },
          },
        })
      report('active')
      await service.drainRuntimeEvents()
      expect(service.sessionGoal(input.sessionId)).toMatchObject({
        controllable: true,
        goal: { objective: 'Ship', status: 'active' },
      })
      await vi.advanceTimersByTimeAsync(40 * 60 * 1000)
      expect(await adapter.hasRuntime({ sessionId: input.sessionId })).toBe(true)

      report('paused')
      await service.drainRuntimeEvents()
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
      expect(await adapter.hasRuntime({ sessionId: input.sessionId })).toBe(false)
      expect(service.sessionGoal(input.sessionId).goal).toBeNull()
    } finally {
      await service.shutdown()
      fixture.close()
      vi.useRealTimers()
    }
  })

  it('closes a launch that resolves after the shutdown wait times out', async () => {
    const fixture = createFixture()
    const adapter = new MockProviderAdapter({ operationTimeoutMs: 5 })
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const originalStart = adapter.startRuntime.bind(adapter)
    adapter.startRuntime = async (input) => {
      entered.resolve()
      await release.promise
      return originalStart(input)
    }
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    const turn = providerTurnInput()
    let databaseClosed = false
    const launch = service
      .ensureRuntime({
        providerInstanceId: turn.providerInstanceId,
        runtimeMode: turn.runtimeMode,
        runtimePayload: providerSessionPayload(turn),
        runtimeEpoch: turn.runtimeEpoch,
        sessionId: turn.sessionId,
      })
      .then(
        () => null,
        (error: unknown) => error,
      )
    try {
      await entered.promise
      await service.shutdown()
      fixture.close()
      databaseClosed = true
      release.resolve()
      expect(await launch).toMatchObject({ code: 'provider.SERVICE_CLOSED' })
      expect(await adapter.hasRuntime({ sessionId: turn.sessionId })).toBe(false)
    } finally {
      release.resolve()
      await launch
      await adapter.stopAll()
      if (!databaseClosed) fixture.close()
    }
  })

  it('offers the current epoch only for a live runtime with every launch option unchanged', async () => {
    const fixture = createFixture()
    const adapter = new MockProviderAdapter()
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    const turn = providerTurnInput()
    const input = {
      providerInstanceId: turn.providerInstanceId,
      runtimeMode: turn.runtimeMode,
      runtimePayload: providerSessionPayload(turn),
      runtimeEpoch: turn.runtimeEpoch,
      sessionId: turn.sessionId,
    }
    try {
      await service.ensureRuntime(input)
      expect(await service.reusableRuntimeEpoch(input)).toBe(turn.runtimeEpoch)
      expect(
        await service.reusableRuntimeEpoch({ ...input, runtimeMode: 'approval-required' }),
      ).toBeNull()
      expect(
        await service.reusableRuntimeEpoch({
          ...input,
          runtimePayload: { ...input.runtimePayload, cwd: '/other' },
        }),
      ).toBeNull()
      expect(
        await service.reusableRuntimeEpoch({
          ...input,
          runtimePayload: { ...input.runtimePayload, interactionMode: 'plan' },
        }),
      ).toBeNull()
      expect(
        await service.reusableRuntimeEpoch({
          ...input,
          runtimePayload: {
            ...input.runtimePayload,
            modelSelection: { ...turn.modelSelection, options: { reasoningEffort: 'high' } },
          },
        }),
      ).toBeNull()
      await service.stopRuntime({ sessionId: turn.sessionId })
      expect(await service.reusableRuntimeEpoch(input)).toBeNull()
    } finally {
      await service.shutdown()
      fixture.close()
    }
  })

  it('fences cleanup behind a pending runtime launch without treating it as no binding', async () => {
    const fixture = createFixture()
    const adapter = new MockProviderAdapter({ operationTimeoutMs: 5 })
    const release = Promise.withResolvers<void>()
    const originalStart = adapter.startRuntime.bind(adapter)
    adapter.startRuntime = async (input) => {
      await release.promise
      return originalStart(input)
    }
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    const turn = providerTurnInput()
    const launch = service.ensureRuntime({
      providerInstanceId: turn.providerInstanceId,
      runtimeMode: turn.runtimeMode,
      runtimePayload: providerSessionPayload(turn),
      runtimeEpoch: turn.runtimeEpoch,
      sessionId: turn.sessionId,
    })
    try {
      expect(await service.hasActiveRuntimeForInstance(turn.providerInstanceId)).toBe(true)
      await expect(service.hasRuntime({ sessionId: turn.sessionId })).rejects.toMatchObject({
        code: 'provider.OPERATION_TIMED_OUT',
      })
      await expect(service.stopRuntime({ sessionId: turn.sessionId })).rejects.toMatchObject({
        code: 'provider.OPERATION_TIMED_OUT',
      })
      release.resolve()
      await launch
      expect(await service.hasRuntime({ sessionId: turn.sessionId })).toBe(true)
      await service.stopRuntime({ sessionId: turn.sessionId })
      expect(await adapter.hasRuntime({ sessionId: turn.sessionId })).toBe(false)
    } finally {
      release.resolve()
      await launch
      await service.shutdown()
      fixture.close()
    }
  })

  it('reuses compatible session bindings and resets incompatible ones', async () => {
    const fixture = createFixture()
    const adapter = new MockProviderAdapter()
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    const input = providerTurnInput()
    const first = await service.ensureRuntime({
      providerInstanceId: input.providerInstanceId,
      runtimeMode: input.runtimeMode,
      runtimePayload: providerSessionPayload(input),
      sessionId: input.sessionId,
      runtimeEpoch: input.runtimeEpoch,
    })
    const reused = await service.ensureRuntime({
      providerInstanceId: input.providerInstanceId,
      runtimeMode: input.runtimeMode,
      runtimePayload: providerSessionPayload(input),
      sessionId: input.sessionId,
      runtimeEpoch: input.runtimeEpoch,
    })
    const reset = await service.ensureRuntime({
      providerInstanceId: input.providerInstanceId,
      runtimeMode: input.runtimeMode,
      runtimePayload: {
        ...providerSessionPayload(input),
        cwd: '/other-workspace',
      },
      sessionId: input.sessionId,
      runtimeEpoch: input.runtimeEpoch,
    })

    expect(first).toMatchObject({ reused: false })
    expect(reused).toMatchObject({ reused: true })
    expect(reset).toMatchObject({
      binding: { runtimePayload: expect.objectContaining({ cwd: '/other-workspace' }) },
      reused: false,
    })
    fixture.close()
  })

  it('reuses session bindings when only model option key order changes', async () => {
    const fixture = createFixture()
    const adapter = new MockProviderAdapter()
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    const turn = providerTurnInput()
    const input = {
      providerInstanceId: turn.providerInstanceId,
      runtimeMode: turn.runtimeMode,
      runtimeEpoch: turn.runtimeEpoch,
      sessionId: turn.sessionId,
      runtimePayload: providerSessionPayload(turn),
    }
    try {
      await service.ensureRuntime({
        ...input,
        runtimePayload: {
          ...input.runtimePayload,
          modelSelection: { ...turn.modelSelection, options: { effort: 'high', budget: 100 } },
        },
      })
      const reused = await service.ensureRuntime({
        ...input,
        runtimePayload: {
          ...input.runtimePayload,
          modelSelection: { ...turn.modelSelection, options: { budget: 100, effort: 'high' } },
        },
      })

      expect(reused).toMatchObject({ reused: true })
    } finally {
      await service.shutdown()
      fixture.close()
    }
  })

  it('carries the resume cursor across a mid-conversation model switch', async () => {
    const fixture = createFixture()
    const adapter = new MockProviderAdapter()
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    const input = providerTurnInput()
    const started = await service.ensureRuntime({
      providerInstanceId: input.providerInstanceId,
      runtimeMode: input.runtimeMode,
      runtimePayload: providerSessionPayload(input),
      sessionId: input.sessionId,
      runtimeEpoch: input.runtimeEpoch,
    })
    const switched = await service.ensureRuntime({
      providerInstanceId: input.providerInstanceId,
      runtimeMode: input.runtimeMode,
      runtimePayload: {
        ...providerSessionPayload(input),
        modelSelection: { ...input.modelSelection, model: 'gpt-5.5' },
      },
      sessionId: input.sessionId,
      runtimeEpoch: input.runtimeEpoch,
    })

    expect(started.binding.providerResumeCursor).toBe(
      'mock-conversation:ee84050b-1b17-5fe8-9f71-0983f1fceccc',
    )
    expect(switched).toMatchObject({ reused: false })
    // The session restarts, the conversation does not.
    expect(adapter.startedSessions.map((session) => session.providerResumeCursor)).toEqual([
      null,
      'mock-conversation:ee84050b-1b17-5fe8-9f71-0983f1fceccc',
    ])
    expect(switched.binding.providerResumeCursor).toBe(
      'mock-conversation:ee84050b-1b17-5fe8-9f71-0983f1fceccc',
    )
    fixture.close()
  })

  it('uses the captured native boundary only on the first start', async () => {
    const fixture = createFixture()
    const adapter = new MockProviderAdapter()
    const directory = new ProviderSessionDirectory(fixture.database)
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: directory,
    })
    const input = providerTurnInput()
    const source = v.parse(sessionIdSchema, '5b2b1c8e-4b5a-4d8a-9d0e-8a7c1a2b3c4d')
    directory.upsert({
      adapterKey: adapter.adapterKey,
      providerDriverKind: adapter.driverKind,
      providerInstanceId: input.providerInstanceId,
      providerBindingHandle: `mock:${source}`,
      providerResumeCursor: 'source-conversation',
      runtimeMode: input.runtimeMode,
      runtimePayload: providerSessionPayload(input),
      sessionId: source,
      runtimeEpoch: 'source-epoch',
    })
    const fork = {
      native: { conversationId: 'captured-conversation', boundaryId: 'captured-turn' },
      sessionId: source,
      turnId: input.turnId,
    }
    const ensure = (runtimeEpoch: string) =>
      service.ensureRuntime({
        fork,
        providerInstanceId: input.providerInstanceId,
        runtimeMode: input.runtimeMode,
        runtimePayload: providerSessionPayload(input),
        runtimeEpoch,
        sessionId: input.sessionId,
      })

    await ensure(input.runtimeEpoch)
    await ensure('second-epoch')

    expect(adapter.startedSessions.map((session) => session.fork ?? null)).toEqual([
      fork.native,
      null,
    ])
    fixture.close()
  })

  it('hands a turn the cursor of the conversation it continues', async () => {
    const fixture = createFixture()
    const adapter = new MockProviderAdapter()
    const directory = new ProviderSessionDirectory(fixture.database)
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: directory,
    })
    const input = providerTurnInput()
    // A binding that outlived the process that created it: no adapter session
    // exists any more, so the turn itself has to carry the cursor.
    directory.upsert({
      adapterKey: adapter.adapterKey,
      providerDriverKind: adapter.driverKind,
      providerInstanceId: input.providerInstanceId,
      providerBindingHandle: 'mock:ee84050b-1b17-5fe8-9f71-0983f1fceccc',
      providerResumeCursor: 'mock-conversation:ee84050b-1b17-5fe8-9f71-0983f1fceccc',
      runtimeMode: input.runtimeMode,
      runtimePayload: providerSessionPayload(input),
      sessionId: input.sessionId,
      runtimeEpoch: input.runtimeEpoch,
    })

    await service.sendTurn(input)

    expect(adapter.startedTurns[0]?.providerResumeCursor).toBe(
      'mock-conversation:ee84050b-1b17-5fe8-9f71-0983f1fceccc',
    )
    expect(adapter.startedSessions[0]?.providerResumeCursor).toBe(
      'mock-conversation:ee84050b-1b17-5fe8-9f71-0983f1fceccc',
    )
    fixture.close()
  })

  it('keeps a session parked on an approval reusable and listed', async () => {
    const fixture = createFixture()
    const adapter = new MockProviderAdapter()
    const directory = new ProviderSessionDirectory(fixture.database)
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: directory,
    })
    const input = providerTurnInput()
    const ensureInput = {
      providerInstanceId: input.providerInstanceId,
      runtimeMode: input.runtimeMode,
      runtimePayload: providerSessionPayload(input),
      sessionId: input.sessionId,
      runtimeEpoch: input.runtimeEpoch,
    }

    await service.ensureRuntime(ensureInput)
    expect(await service.listActiveRuntimes()).toContainEqual(
      expect.objectContaining({ sessionId: input.sessionId }),
    )
    expect(await service.ensureRuntime(ensureInput)).toMatchObject({ reused: true })
    await adapter.stopRuntime({ sessionId: input.sessionId })
    expect(await service.listActiveRuntimes()).toEqual([])
    fixture.close()
  })

  it('refuses to repoint a session at another provider instance', async () => {
    const fixture = createFixture()
    const codex = new MockProviderAdapter()
    const other = new MockProviderAdapter({
      providerInstanceId: v.parse(providerInstanceIdSchema, 'codex-personal'),
    })
    const directory = new ProviderSessionDirectory(fixture.database)
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [codex, other],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: directory,
    })
    const input = providerTurnInput()
    await service.ensureRuntime({
      providerInstanceId: input.providerInstanceId,
      runtimeMode: input.runtimeMode,
      runtimePayload: providerSessionPayload(input),
      sessionId: input.sessionId,
      runtimeEpoch: input.runtimeEpoch,
    })

    await expect(
      service.ensureRuntime({
        providerInstanceId: other.adapterKey,
        runtimeMode: input.runtimeMode,
        runtimePayload: {
          ...providerSessionPayload(input),
          modelSelection: { ...input.modelSelection, providerInstanceId: other.adapterKey },
        },
        sessionId: input.sessionId,
        runtimeEpoch: input.runtimeEpoch,
      }),
    ).rejects.toThrow('This session belongs to another provider')

    expect(other.startedSessions).toHaveLength(0)
    fixture.close()
  })

  it('routes provider turns and controls through the registered Codex adapter', async () => {
    const fixture = createFixture()
    const adapter = new MockProviderAdapter({ responseText: 'Service response' })
    const directory = new ProviderSessionDirectory(fixture.database)
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: directory,
    })
    const input = providerTurnInput()
    const fanOutEvents: ProviderRuntimeEvent[] = []
    const unsubscribe = service.subscribeRuntimeEvents((event) => {
      fanOutEvents.push(event)
    })

    await service.ensureRuntime({
      providerInstanceId: input.providerInstanceId,
      runtimeMode: input.runtimeMode,
      runtimePayload: providerSessionPayload(input),
      sessionId: input.sessionId,
      runtimeEpoch: input.runtimeEpoch,
    })
    await service.sendTurn(input)
    await waitForRuntimeEvent(fanOutEvents, 'turn.completed')
    const activeSessions = await service.listActiveRuntimes()
    await service.interruptTurn({ sessionId: input.sessionId, turnId: input.turnId })
    await service.stopRuntime({ sessionId: input.sessionId })
    unsubscribe()

    expect(adapter.startedTurns).toHaveLength(1)
    expect(adapter.startedTurns[0]).toMatchObject({
      messageText: 'Say hello',
      providerInstanceId: DEFAULT_PROVIDER_INSTANCE_ID,
      turnId: input.turnId,
    })
    expect(adapter.interruptedSessions).toEqual([input.sessionId, input.sessionId])
    expect(fanOutEvents.map((event) => event.type)).toContain('turn.started')
    expect(fanOutEvents.map((event) => event.type)).toContain('assistant.delta')
    expect(fanOutEvents.map((event) => event.type)).toContain('assistant.complete')
    expect(fanOutEvents.map((event) => event.type)).toContain('turn.completed')
    expect(fanOutEvents.map((event) => event.type).slice(-5)).toEqual([
      'assistant.delta',
      'assistant.complete',
      'usage.totals',
      'conversation.token-usage.updated',
      'turn.completed',
    ])
    expect(activeSessions).toContainEqual(expect.objectContaining({ sessionId: input.sessionId }))
    expect(directory.getBinding(input.sessionId)).not.toHaveProperty('status')
    expect(await service.hasRuntime({ sessionId: input.sessionId })).toBe(false)
    fixture.close()
  })

  it('bounds cleanup and liveness checks by the adapter operation timeout', async () => {
    class UnresponsiveAdapter extends MockProviderAdapter {
      unresponsive = false
      override async stopRuntime() {
        await new Promise(() => {})
      }
      override async hasRuntime(input: { sessionId: ProviderTurnInput['sessionId'] }) {
        if (this.unresponsive) return new Promise<boolean>(() => {})
        return super.hasRuntime(input)
      }
    }
    const fixture = createFixture()
    const adapter = new UnresponsiveAdapter({ operationTimeoutMs: 5 })
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    const input = providerTurnInput()
    await service.ensureRuntime({
      providerInstanceId: input.providerInstanceId,
      runtimeMode: input.runtimeMode,
      runtimePayload: providerSessionPayload(input),
      sessionId: input.sessionId,
      runtimeEpoch: input.runtimeEpoch,
    })
    adapter.unresponsive = true
    await expect(service.stopRuntime({ sessionId: input.sessionId })).rejects.toThrow(
      'The agent took too long to answer',
    )
    await expect(service.hasRuntime({ sessionId: input.sessionId })).rejects.toThrow(
      'The agent took too long to answer',
    )
    fixture.close()
  })

  it('retains the execution lease across failed stop and releases only after a successful retry', async () => {
    class StopAdapter extends MockProviderAdapter {
      failStop = true
      override async stopRuntime(input: { sessionId: ProviderTurnInput['sessionId'] }) {
        if (this.failStop) throw new TypeError('process still alive')
        return super.stopRuntime(input)
      }
    }
    const fixture = createFixture()
    const adapter = new StopAdapter()
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    const gate = new WorktreeExecutionGate()
    const worktreeId = v.parse(worktreeIdSchema, '10000000-0000-4000-8000-000000000001')
    service.setWorktreeExecution({
      acquire: () => ({ worktreeId, ...gate.acquireShared(worktreeId, 'provider') }),
    })
    const input = providerTurnInput()
    await service.ensureRuntime({
      providerInstanceId: input.providerInstanceId,
      runtimeMode: input.runtimeMode,
      runtimePayload: providerSessionPayload(input),
      runtimeEpoch: input.runtimeEpoch,
      sessionId: input.sessionId,
    })
    await expect(service.stopRuntime({ sessionId: input.sessionId })).rejects.toThrow(
      'process still alive',
    )
    expect(service.hasWorktreeLease(worktreeId)).toBe(true)
    expect(gate.tryAcquireExclusive(worktreeId)).toEqual({
      acquired: false,
      reason: 'active-runtime',
    })
    adapter.failStop = false
    await service.stopRuntime({ sessionId: input.sessionId })
    expect(service.hasWorktreeLease(worktreeId)).toBe(false)
    const cleanup = gate.tryAcquireExclusive(worktreeId)
    expect(cleanup.acquired).toBe(true)
    if (cleanup.acquired) cleanup.release()
    await service.shutdown()
    fixture.close()
  })

  it('stops an ephemeral process even when startup fails after creating its runtime', async () => {
    class LateFailureAdapter extends MockProviderAdapter {
      override async startRuntime(
        input: Parameters<MockProviderAdapter['startRuntime']>[0],
      ): Promise<never> {
        await super.startRuntime(input)
        throw new TypeError('late launch failure')
      }
    }
    const fixture = createFixture()
    const adapter = new LateFailureAdapter()
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    const input = providerTurnInput()
    await expect(
      service.generateText({
        purpose: 'title',
        messageText: 'Describe this diff',
        modelSelection: input.modelSelection,
      }),
    ).rejects.toThrow('late launch failure')
    const started = adapter.startedSessions[0]
    if (!started) throw new TypeError('Missing start')
    expect(await adapter.hasRuntime({ sessionId: started.sessionId })).toBe(false)
    await expect(stat(started.cwd)).rejects.toMatchObject({ code: 'ENOENT' })
    await service.shutdown()
    fixture.close()
  })

  it('retains an isolated generation directory when stop remains unconfirmed', async () => {
    const fixture = createFixture()
    const adapter = new MockProviderAdapter({ stopError: 'stop failed' })
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    const input = providerTurnInput()
    await service.generateText({
      purpose: 'title',
      messageText: 'Describe this diff',
      modelSelection: input.modelSelection,
    })
    const started = adapter.startedSessions[0]
    if (!started) throw new TypeError('Missing start')
    expect(started.cwd).not.toBe(input.cwd)
    expect((await stat(started.cwd)).isDirectory()).toBe(true)
    expect(await adapter.hasRuntime({ sessionId: started.sessionId })).toBe(true)
    await adapter.stopAll()
    await rm(started.cwd, { recursive: true, force: true })
    await service.shutdown()
    fixture.close()
  })

  it('marks isolated text generation ephemeral without creating a chat binding', async () => {
    const fixture = createFixture()
    const adapter = new MockProviderAdapter({ responseText: 'Generated title' })
    const directory = new ProviderSessionDirectory(fixture.database)
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: directory,
    })
    const input = providerTurnInput()
    const usage: Array<{ purpose: string; runtimeListenerSawIt: boolean }> = []
    const runtimeEventTypes: string[] = []
    service.subscribeRuntimeEvents((event) => {
      runtimeEventTypes.push(event.type)
    })
    service.subscribeUsage((_event, purpose) =>
      usage.push({ purpose, runtimeListenerSawIt: runtimeEventTypes.includes('usage.totals') }),
    )

    const result = await service.generateText({
      purpose: 'title',
      messageText: 'Describe this diff',
      modelSelection: input.modelSelection,
    })

    expect(result).toEqual({ text: 'Generated title' })
    // The generation stays out of chat, but what it cost is still reported, labelled.
    expect(usage).toEqual([{ purpose: 'title', runtimeListenerSawIt: false }])
    expect(runtimeEventTypes).toEqual([])
    expect(adapter.startedSessions).toHaveLength(1)
    expect(path.dirname(adapter.startedSessions[0]!.cwd)).toBe(tmpdir())
    expect(path.basename(adapter.startedSessions[0]!.cwd)).toMatch(/^platform-provider-text-/)
    expect(adapter.startedSessions[0]?.cwd).not.toBe(input.cwd)
    expect(adapter.startedTurns[0]?.cwd).toBe(adapter.startedSessions[0]?.cwd)
    expect(adapter.startedSessions[0]).toMatchObject({
      ephemeral: true,
      runtimeMode: 'approval-required',
    })
    expect(adapter.startedTurns).toHaveLength(1)
    expect(adapter.startedTurns[0]).toMatchObject({
      ephemeral: true,
      runtimeMode: 'approval-required',
    })
    const generatedSessionId = adapter.startedTurns[0]!.sessionId
    expect(directory.getBinding(generatedSessionId)).toBeNull()
    expect(await adapter.hasRuntime({ sessionId: generatedSessionId })).toBe(false)
    fixture.close()
  })

  it('closes an isolated session when cancellation lands before provider completion', async () => {
    const fixture = createFixture()
    const gate = Promise.withResolvers<void>()
    const adapter = new MockProviderAdapter({ beforeComplete: () => gate.promise })
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    const input = providerTurnInput()
    const controller = new AbortController()
    const generation = service.generateText({
      purpose: 'title',
      messageText: 'Describe this diff',
      modelSelection: input.modelSelection,
      signal: controller.signal,
    })

    await waitForCondition(() => adapter.startedTurns.length === 1, 'provider turn did not start')
    const generatedSessionId = adapter.startedTurns[0]!.sessionId
    controller.abort()
    await waitForCondition(
      async () => !(await adapter.hasRuntime({ sessionId: generatedSessionId })),
      'cancelled provider session stayed open',
    )
    gate.resolve()

    await expect(generation).rejects.toThrow('Provider text generation was cancelled.')
    expect(adapter.interruptedSessions).toEqual([generatedSessionId, generatedSessionId])
    await service.shutdown()
    fixture.close()
  })

  it('leases an adapter while isolated generation survives settings reconciliation', async () => {
    const fixture = createFixture()
    const gate = Promise.withResolvers<void>()
    const adapter = new MockProviderAdapter({ beforeComplete: () => gate.promise })
    const registry = new ProviderAdapterRegistry({
      adapters: [adapter],
      services: { cwd: process.cwd() },
    })
    const service = startedProviderService({
      adapterRegistry: registry,
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    const input = providerTurnInput()
    const generation = service.generateText({
      purpose: 'title',
      messageText: 'Describe this diff',
      modelSelection: input.modelSelection,
    })

    await waitForCondition(() => adapter.startedTurns.length === 1, 'provider turn did not start')
    await registry.reconcile([])
    expect(registry.adapter(DEFAULT_PROVIDER_INSTANCE_ID)).toBe(adapter)

    gate.resolve()
    await expect(generation).resolves.toEqual({ text: 'Mock response' })
    await waitForCondition(
      () => registry.adapter(DEFAULT_PROVIDER_INSTANCE_ID) === null,
      'deferred provider removal was not replayed after lease release',
    )
    await service.shutdown()
    fixture.close()
  })
})

/** A launched runtime the projection reports `ready`, so the reaper may take it once it goes quiet. */
async function startReadyRuntime(
  service: ProviderService,
  database: ReturnType<typeof createFixture>['database'],
) {
  const input = { ...providerTurnInput(), sessionId: v.parse(sessionIdSchema, DOMAIN_IDS.session) }
  const pipeline = new OrchestrationProjectionPipeline(database)
  pipeline.applyEvents(domainBootstrap())
  await service.ensureRuntime({
    providerInstanceId: input.providerInstanceId,
    runtimeMode: input.runtimeMode,
    runtimePayload: providerSessionPayload(input),
    runtimeEpoch: input.runtimeEpoch,
    sessionId: input.sessionId,
  })
  await service.drainRuntimeEvents()
  pipeline.applyEvents([
    domainEvent(
      'session.runtime-set',
      {
        sessionId: input.sessionId,
        runtime: {
          sessionId: input.sessionId,
          status: 'ready',
          providerName: 'codex',
          providerInstanceId: input.providerInstanceId,
          runtimeMode: input.runtimeMode,
          runtimeEpoch: input.runtimeEpoch,
          providerBindingHandle: null,
          providerConversationMarker: null,
          providerResumeCursor: null,
          activeTurnId: null,
          lastError: null,
          updatedAt: new Date().toISOString(),
        },
        updatedAt: new Date().toISOString(),
      },
      4,
    ),
  ])
  return input
}

/** Server log lines written from here on, read back from a real file drain. */
async function captureLogs() {
  const dir = await mkdtemp(path.join(tmpdir(), 'provider-service-logs-'))
  initializeObservability({
    OBSERVABILITY_CONSOLE: 'false',
    OBSERVABILITY_DIR: dir,
    OBSERVABILITY_ENABLED: 'true',
    OBSERVABILITY_INFO_SAMPLE_RATE: '100',
    NODE_ENV: 'production',
  })
  return {
    read: async (actionPrefix: string) => {
      await flushObservability()
      const events: WideEvent[] = []
      for await (const event of readFsLogs({ dir })) {
        if (String(event.action).startsWith(actionPrefix)) events.push(event)
      }
      return events
    },
    close: async () => {
      await resetObservabilityForTests()
      await rm(dir, { force: true, recursive: true })
    },
  }
}

function providerTurnInput(): ProviderTurnInput {
  const sessionId = v.parse(sessionIdSchema, 'ee84050b-1b17-5fe8-9f71-0983f1fceccc')
  const turnId = v.parse(turnIdSchema, 'turn-1')
  const modelSelection = {
    model: 'gpt-5-codex',
    providerInstanceId: DEFAULT_PROVIDER_INSTANCE_ID,
  }

  return {
    attachments: [],
    cwd: '/workspace',
    interactionMode: DEFAULT_INTERACTION_MODE,
    messageText: 'Say hello',
    modelSelection,
    providerInstanceId: DEFAULT_PROVIDER_INSTANCE_ID,
    runtimeMode: DEFAULT_RUNTIME_MODE,
    sessionId,
    runtimeEpoch: 'runtime-epoch',
    turnId,
  }
}

async function settleRuntimeEvents() {
  await Promise.resolve()
  await Promise.resolve()
}

async function waitForRuntimeEvent(
  events: ProviderRuntimeEvent[],
  type: ProviderRuntimeEvent['type'],
) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (events.some((event) => event.type === type)) return
    await settleRuntimeEvents()
  }
}

async function waitForCondition(predicate: () => boolean | Promise<boolean>, message: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await predicate()) return

    await new Promise((resolve) => setTimeout(resolve, 2))
  }

  expect.unreachable(message)
}

function providerSessionPayload(input: ProviderTurnInput) {
  return {
    cwd: input.cwd,
    interactionMode: input.interactionMode,
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode,
  }
}

function createFixture() {
  const sqlite = new Database(':memory:', { create: true })
  const database = drizzle({ client: sqlite, schema })
  initializePlatformDatabase(database)

  return {
    close: () => sqlite.close(),
    database,
  }
}

describe('ProviderService reaper give-up', () => {
  const SWEEP_MS = 5 * 60 * 1000
  const IDLE_MS = 30 * 60 * 1000

  it('stops a binding whose provider instance was removed once, then leaves it alone', async () => {
    vi.useFakeTimers()
    const logs = await captureLogs()
    const fixture = createFixture()
    const adapter = new MockProviderAdapter()
    const registry = new ProviderAdapterRegistry({
      adapters: [adapter],
      services: { cwd: process.cwd() },
    })
    const service = startedProviderService({
      adapterRegistry: registry,
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    const exits: ProviderRuntimeEvent[] = []
    service.subscribeRuntimeEvents((event) => {
      if (event.type === 'runtime.exited') exits.push(event)
    })
    try {
      const input = await startReadyRuntime(service, fixture.database)
      registry.unregister(input.providerInstanceId)
      await vi.advanceTimersByTimeAsync(IDLE_MS + SWEEP_MS * 4)
      vi.useRealTimers()
      await service.drainRuntimeEvents()

      expect(await service.hasRuntime({ sessionId: input.sessionId })).toBe(false)
      // The exit projects the runtime `stopped`, which is what keeps it quiet across restarts.
      expect(exits).toEqual([
        expect.objectContaining({
          providerInstanceId: input.providerInstanceId,
          runtimeEpoch: input.runtimeEpoch,
          sessionId: input.sessionId,
        }),
      ])
      // Kept for its resume cursor, in case the instance comes back under the same id.
      expect(service.bindingForSession(input.sessionId)).not.toBeNull()
      const events = await logs.read('chat.pipeline.provider_s')
      expect(events.filter((event) => event.level !== 'info')).toEqual([
        expect.objectContaining({
          action: 'chat.pipeline.provider_service.stop.instance_missing',
          level: 'warn',
          providerInstanceId: input.providerInstanceId,
          sessionId: input.sessionId,
        }),
      ])
      const sweeps = events.filter(
        (event) => event.action === 'chat.pipeline.provider_session_reaper.sweep',
      )
      expect(sweeps).toEqual([expect.objectContaining({ sessionIds: [input.sessionId] })])
    } finally {
      vi.useRealTimers()
      await service.shutdown()
      await logs.close()
      fixture.close()
    }
  })

  it('orphans a binding after two identical stop failures and retries it only once touched', async () => {
    vi.useFakeTimers()
    const logs = await captureLogs()
    const fixture = createFixture()
    const adapter = new MockProviderAdapter({ stopError: 'process still alive' })
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [adapter],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    try {
      const input = await startReadyRuntime(service, fixture.database)
      await vi.advanceTimersByTimeAsync(IDLE_MS + SWEEP_MS * 4)
      const orphaned = await logs.read('chat.pipeline.provider_session_reaper.')
      // Four sweeps past the deadline: two attempts, then nothing, not even a sweep line.
      expect(orphaned.map((event) => [event.action, event.level, event.failures])).toEqual([
        ['chat.pipeline.provider_session_reaper.stop_failed', 'info', 1],
        ['chat.pipeline.provider_session_reaper.sweep', 'info', undefined],
        ['chat.pipeline.provider_session_reaper.orphaned', 'warn', 2],
        ['chat.pipeline.provider_session_reaper.sweep', 'info', undefined],
      ])
      expect(await adapter.hasRuntime({ sessionId: input.sessionId })).toBe(true)

      service.markRuntimeSeen(input.sessionId)
      await vi.advanceTimersByTimeAsync(IDLE_MS + SWEEP_MS)
      const retried = await logs.read('chat.pipeline.provider_session_reaper.')
      expect(retried.slice(orphaned.length).map((event) => [event.action, event.failures])).toEqual(
        [
          ['chat.pipeline.provider_session_reaper.stop_failed', 1],
          ['chat.pipeline.provider_session_reaper.sweep', undefined],
        ],
      )
    } finally {
      vi.useRealTimers()
      await service.shutdown()
      await logs.close()
      fixture.close()
    }
  })

  it('projects a runtime whose instance is gone as stopped, so no later reaper lists it', async () => {
    const fixture = await createOrchestrationFixture()
    const registry = new ProviderAdapterRegistry({
      adapters: [new MockProviderAdapter()],
      services: { cwd: process.cwd() },
    })
    const service = startedProviderService({
      adapterRegistry: registry,
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    try {
      const registration = await fixture.register()
      if (!registration.result) throw new TypeError('Missing registration')
      await fixture.createSession(registration.result.worktreeId)
      await fixture.restart({ providerService: service })
      await fixture.startTurn()
      await fixture.engine.providerRuntimeIdle()
      const sessionId = v.parse(sessionIdSchema, FIXTURE_SESSION_ID)
      const directory = new ProviderSessionDirectory(fixture.database)
      const later = new Date(Date.now() + IDLE_MS).toISOString()
      expect((await sessionFrom(fixture)).runtime?.status).toBe('ready')
      expect(directory.listIdleSince(later, 'ready').map((binding) => binding.sessionId)).toEqual([
        sessionId,
      ])

      const providerInstanceId = directory.getBinding(sessionId)?.providerInstanceId
      if (!providerInstanceId) throw new TypeError('Missing binding')
      registry.unregister(providerInstanceId)
      await service.stopRuntime({ sessionId, idleBefore: later })
      await fixture.engine.providerRuntimeIdle()

      expect((await sessionFrom(fixture)).runtime?.status).toBe('stopped')
      // The reaper's only input, read the way a fresh one after a restart would.
      expect(directory.listIdleSince(later, 'ready')).toEqual([])
      expect(directory.getBinding(sessionId)).not.toBeNull()
    } finally {
      await service.shutdown()
      await fixture.close()
    }
  })

  it('names steering unsupported when the instance is present but cannot steer', async () => {
    const fixture = createFixture()
    const service = startedProviderService({
      adapterRegistry: new ProviderAdapterRegistry({
        adapters: [new MockProviderAdapter()],
        services: { cwd: process.cwd() },
      }),
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    try {
      const input = await startReadyRuntime(service, fixture.database)
      expect(() => service.requireSteeringAvailable(input.sessionId)).toThrow(
        expect.objectContaining({
          code: 'provider.STEERING_UNAVAILABLE',
          internal: expect.objectContaining({ route: 'unsupported' }),
        }),
      )
    } finally {
      await service.shutdown()
      fixture.close()
    }
  })

  it('removes the binding of a deleted session once its runtime is released', async () => {
    const fixture = await createOrchestrationFixture()
    try {
      const registration = await fixture.register()
      if (!registration.result) throw new TypeError('Missing registration')
      await fixture.createSession(registration.result.worktreeId)
      await fixture.restart(mockRuntime(new MockProviderAdapter()))
      await fixture.startTurn()
      await fixture.engine.providerRuntimeIdle()
      const directory = new ProviderSessionDirectory(fixture.database)
      const sessionId = v.parse(sessionIdSchema, FIXTURE_SESSION_ID)
      expect(directory.getBinding(sessionId)).not.toBeNull()

      await fixture.command({
        type: 'session.delete',
        commandId: 'delete-session',
        sessionId: FIXTURE_SESSION_ID,
      })
      await fixture.engine.providerRuntimeIdle()

      expect((await sessionFrom(fixture)).deletion).toMatchObject({ providerStop: 'completed' })
      expect(directory.getBinding(sessionId)).toBeNull()
    } finally {
      await fixture.close()
    }
  })
})

describe('ProviderService adapter streams', () => {
  it('follows an instance whose adapter is replaced in place', async () => {
    const fixture = createFixture()
    const home = await mkdtemp(path.join(tmpdir(), 'provider-stream-'))
    const registry = new ProviderAdapterRegistry({
      services: { cwd: process.cwd() },
      drivers: [mockDriver],
    })
    const service = startedProviderService({
      adapterRegistry: registry,
      sessionDirectory: new ProviderSessionDirectory(fixture.database),
    })
    const seen: ProviderRuntimeEvent[] = []
    service.subscribeRuntimeEvents((event) => {
      seen.push(event)
    })

    try {
      await registry.reconcile([mockInstance({ credentialsPath: path.join(home, 'a.json') })])
      const first = registry.getByInstance(MOCK_INSTANCE)

      // A config change on an idle instance disposes its adapter and builds another under the
      // same id, so the id never leaves the live set and nothing re-points the stream by id alone.
      await registry.reconcile([mockInstance({ credentialsPath: path.join(home, 'b.json') })])
      expect(registry.getByInstance(MOCK_INSTANCE)).not.toBe(first)

      const input = providerTurnInput()
      await service.ensureRuntime({
        providerInstanceId: MOCK_INSTANCE,
        runtimeMode: input.runtimeMode,
        runtimePayload: {
          ...providerSessionPayload(input),
          modelSelection: { ...input.modelSelection, providerInstanceId: MOCK_INSTANCE },
        },
        sessionId: input.sessionId,
        runtimeEpoch: input.runtimeEpoch,
      })
      await service.drainRuntimeEvents()

      expect(seen.length).toBeGreaterThan(0)
    } finally {
      await service.shutdown()
      await rm(home, { force: true, recursive: true })
      fixture.close()
    }
  })
})

describe('ProviderAdapterRegistry leases', () => {
  it('does not replay deferred desired state after disposal begins', async () => {
    const registry = new ProviderAdapterRegistry({
      services: { cwd: process.cwd() },
      drivers: [mockDriver],
    })
    await registry.reconcile([mockInstance({ responseText: 'before' })])
    const lease = registry.acquireInstanceLease(MOCK_INSTANCE)
    await registry.reconcile([mockInstance({ responseText: 'after' })])

    const disposal = registry.dispose()
    lease.release()
    await disposal
    await registry.reconcile([mockInstance({ responseText: 'after' })])

    expect(registry.listInstances()).toEqual([])
  })
})

const MOCK_INSTANCE = v.parse(providerInstanceIdSchema, 'mock-work')

function mockInstance(config: Record<string, unknown>) {
  return {
    config,
    displayLabel: MOCK_INSTANCE,
    driverKind: MOCK_DRIVER_KIND,
    providerInstanceId: MOCK_INSTANCE,
  }
}

function startedProviderService(options: ConstructorParameters<typeof ProviderService>[0] = {}) {
  const service = new ProviderService(options)
  service.start()
  return service
}
