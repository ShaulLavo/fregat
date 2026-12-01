import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { startPendingProviderTurn } from '../../../test/factories/pending-provider'
import { MockProviderAdapter } from '../../provider/adapters/mock'
import { pendingProviderTurnFailure } from '../../../test/factories/provider-launch'
import { expect, onTestFinished, test } from 'vitest'
import * as v from 'valibot'
import {
  messageIdSchema,
  providerInstanceIdSchema,
  sessionIdSchema,
  turnIdSchema,
} from '@workspace/contracts'
import type { ProviderRuntimeEvent } from '../../provider/types'
import {
  createOrchestrationFixture,
  FIXTURE_SESSION_ID,
  mockRuntime,
  sessionFrom,
} from '../../../test/factories/orchestration'
import { createInternalError } from '../../observability/structured-errors'
import { ProviderAdapterRegistry } from '../../provider/provider-adapter-registry'
import { ProviderService } from '../../provider/provider-service'
import { ProviderSessionDirectory } from '../../provider/provider-session-directory'
import { ProviderRuntimeIngestion } from '../provider-runtime-ingestion'

const at = '2026-09-05T12:00:00.000Z'

test('stopping a queued turn settles cleanly and the next turn becomes working', async () => {
  const fixture = await createOrchestrationFixture()
  onTestFinished(() => fixture.close())
  const registration = await fixture.register()
  if (!registration.result) throw new TypeError('Missing worktree registration')
  await fixture.createSession(registration.result.worktreeId)
  await fixture.startTurn()
  await fixture.command({
    type: 'session.turn.interrupt',
    commandId: 'stop-queued-turn',
    sessionId: FIXTURE_SESSION_ID,
  })
  expect((await fixture.engine.shellSnapshot()).sessions[0]).toMatchObject({
    attentionState: 'settled',
    attentionReason: null,
    hasError: false,
  })

  await fixture.startTurn(FIXTURE_SESSION_ID, 'next-turn')
  expect((await fixture.engine.shellSnapshot()).sessions[0]).toMatchObject({
    attentionState: 'working',
    attentionReason: 'active',
    hasError: false,
  })
})

test('a provider callback accepted before a new claim cannot commit into the new runtime epoch', async () => {
  const fixture = await createOrchestrationFixture()
  const accepted = Promise.withResolvers<void>()
  const resumeDispatch = Promise.withResolvers<void>()
  try {
    const registration = await fixture.register()
    if (!registration.result) throw new TypeError('Missing worktree registration')
    await fixture.createSession(registration.result.worktreeId)
    await fixture.command({
      type: 'session.runtime.set',
      commandId: 'initial-runtime',
      sessionId: FIXTURE_SESSION_ID,
      createdAt: at,
      runtime: {
        sessionId: FIXTURE_SESSION_ID,
        providerInstanceId: 'codex',
        providerName: 'Codex',
        providerDriverKind: 'codex',
        providerBindingHandle: null,
        providerResumeCursor: null,
        providerConversationMarker: null,
        runtimeEpoch: 'old',
        status: 'idle',
        runtimeMode: 'full-access',
        activeTurnId: null,
        lastError: null,
        updatedAt: at,
      },
    })
    let model = await fixture.engine.readModelSnapshot()
    const initialRuntime = (await sessionFrom(fixture)).runtime
    const ingestion = new ProviderRuntimeIngestion(
      async (command, source) => {
        accepted.resolve()
        await resumeDispatch.promise
        return fixture.engine.dispatchProviderCommand(command, source)
      },
      { getReadModel: () => model },
    )
    const event = {
      type: 'runtime.started' as const,
      eventId: 'old-callback',
      runtimeEpoch: 'old',
      payload: {},
      sessionId: v.parse(sessionIdSchema, FIXTURE_SESSION_ID),
      providerInstanceId: v.parse(providerInstanceIdSchema, 'codex'),
      providerDriverKind: 'codex' as const,
      createdAt: at,
    }
    const oldCallback = ingestion.ingest(event)
    await accepted.promise
    await fixture.startTurn()
    const turn = (await sessionFrom(fixture)).latestTurn
    if (!turn) throw new TypeError('Missing queued turn')
    const claimed = await fixture.command({
      type: 'session.provider-start.claim',
      commandId: 'new-runtime-claim',
      sessionId: FIXTURE_SESSION_ID,
      turnId: turn.turnId,
      observedSequence: turn.providerStartSequence,
      generation: 1,
      runtimeEpoch: 'new',
      createdAt: at,
    })
    model = await fixture.engine.readModelSnapshot()
    resumeDispatch.resolve()
    await oldCallback

    const afterOldCallback = await sessionFrom(fixture)
    expect(afterOldCallback.latestTurn?.runtimeEpoch).toBe('new')
    expect(afterOldCallback.runtime).toEqual(initialRuntime)
    expect((await fixture.engine.shellSnapshot()).snapshotSequence).toBe(claimed.sequence)

    await ingestion.ingest({ ...event, eventId: 'new-callback', runtimeEpoch: 'new' })
    expect((await sessionFrom(fixture)).runtime).toMatchObject({
      runtimeEpoch: 'new',
      status: 'running',
    })
  } finally {
    resumeDispatch.resolve()
    await fixture.close()
  }
})

test.each(['session.runtime.stop', 'session.turn.interrupt'] as const)(
  '%s keeps a cancelled send failure out of the stopped session',
  async (type) => {
    const { fixture, failOldTurn } = await pendingProviderTurnFailure()
    await fixture.command({ type, commandId: 'deliberate-stop', sessionId: FIXTURE_SESSION_ID })
    failOldTurn()
    await fixture.engine.providerRuntimeIdle()
    const stopped = await sessionFrom(fixture)
    expect(stopped.latestTurn).toMatchObject({
      state: 'interrupted',
      endReason: type === 'session.runtime.stop' ? 'runtime-stopped' : 'user-stop',
    })
    expect(stopped.runtime?.lastError).toBeNull()
    expect(stopped.activities.filter((activity) => activity.tone === 'error')).toEqual([])
    expect((await fixture.engine.shellSnapshot()).sessions[0]).toMatchObject({
      hasError: false,
      attentionState: 'settled',
    })
  },
)

test('a delayed failure from an interrupted send cannot stamp the next runtime with an error', async () => {
  const { fixture, adapter, failOldTurn } = await pendingProviderTurnFailure()
  const oldEpoch = (await sessionFrom(fixture)).latestTurn?.runtimeEpoch
  expect(oldEpoch).toEqual(expect.any(String))
  const interrupted = Promise.withResolvers<void>()
  const completed = Promise.withResolvers<void>()
  const unsubscribe = fixture.engine.subscribeDomainEvents({
    name: 'runtime-epoch-test',
    handleEvents: (events) => {
      for (const event of events) {
        if (event.type !== 'session.runtime-set') continue
        const runtime = event.payload.runtime
        if (runtime.status === 'interrupted') interrupted.resolve()
        if (runtime.runtimeEpoch !== oldEpoch && runtime.status === 'ready') completed.resolve()
      }
    },
  })
  onTestFinished(unsubscribe)
  await fixture.command({
    type: 'session.turn.interrupt',
    commandId: 'interrupt-old-send',
    sessionId: FIXTURE_SESSION_ID,
    turnId: 'turn-1',
  })
  await interrupted.promise
  expect((await fixture.engine.shellSnapshot()).sessions[0]).toMatchObject({
    hasError: false,
    attentionState: 'settled',
    attentionReason: null,
  })
  await fixture.startTurn(FIXTURE_SESSION_ID, 'next-turn')
  await completed.promise
  const beforeLateFailure = await sessionFrom(fixture)
  expect((await fixture.engine.shellSnapshot()).sessions[0]?.hasError).toBe(false)
  expect(beforeLateFailure.latestTurn).toMatchObject({ turnId: 'next-turn', state: 'completed' })
  expect(beforeLateFailure.latestTurn?.runtimeEpoch).not.toBe(oldEpoch)
  expect(beforeLateFailure.runtime).toMatchObject({ status: 'ready', lastError: null })

  failOldTurn()
  await fixture.engine.providerRuntimeIdle()

  const afterLateFailure = await sessionFrom(fixture)
  expect(adapter.startedTurns).toHaveLength(2)
  expect(afterLateFailure.runtime).toEqual(beforeLateFailure.runtime)
  expect(afterLateFailure.latestTurn).toEqual(beforeLateFailure.latestTurn)
  expect(
    afterLateFailure.activities.some((activity) => activity.kind === 'provider.turn.start.failed'),
  ).toBe(false)
  expect(
    afterLateFailure.activities
      .filter((activity) => activity.tone === 'error')
      .map((activity) => ({
        kind: activity.kind,
        summary: activity.summary,
        payload: activity.payload,
      })),
  ).toEqual([])
  expect((await fixture.engine.shellSnapshot()).sessions[0]).toMatchObject({
    hasError: false,
    attentionState: 'settled',
  })
})

test('archiving an adopted turn preserves archive through a late provider failure', async () => {
  const { fixture, failOldTurn } = await pendingProviderTurnFailure()
  await fixture.command({
    type: 'session.archive',
    commandId: 'archive-adopted',
    sessionId: FIXTURE_SESSION_ID,
  })
  const before = await sessionFrom(fixture)
  expect(before.archivedAt).toEqual(expect.any(String))
  expect(before.latestTurn?.providerStartState).toBe('adopted')
  failOldTurn()
  await fixture.engine.providerRuntimeIdle()
  const after = await sessionFrom(fixture)
  expect(after.archivedAt).toBe(before.archivedAt)
  expect(after.runtime?.status).toBe('error')
  expect(after.messages).toEqual(before.messages)
  expect(after.activities.some((activity) => activity.kind === 'provider.turn.start.failed')).toBe(
    true,
  )
})

test('archiving an adopted turn retains the completed answer and archive after restart', async () => {
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const adapter = new MockProviderAdapter({
    beforeComplete: () => {
      started.resolve()
      return finish.promise
    },
  })
  const { fixture } = await startPendingProviderTurn({
    adapter,
    started: started.promise,
    release: () => finish.resolve(),
  })
  await fixture.command({
    type: 'session.archive',
    commandId: 'archive-before-completion',
    sessionId: FIXTURE_SESSION_ID,
  })
  const archivedAt = (await sessionFrom(fixture)).archivedAt
  expect(archivedAt).toEqual(expect.any(String))
  finish.resolve()
  await fixture.engine.providerRuntimeIdle()
  const completed = await sessionFrom(fixture)
  expect(completed.archivedAt).toBe(archivedAt)
  expect(completed.latestTurn?.state).toBe('completed')
  expect(
    completed.messages.some(
      (message) => message.role === 'assistant' && message.text === 'Mock response',
    ),
  ).toBe(true)
  await fixture.restart()
  const reloaded = await sessionFrom(fixture)
  expect(reloaded.archivedAt).toBe(archivedAt)
  expect(reloaded.messages).toEqual(completed.messages)
})

test('a turn cut off by server shutdown is recovered as interrupted, not recorded as an error', async () => {
  const started = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  const adapter = new MockProviderAdapter({
    beforeComplete: async () => {
      started.resolve()
      await stopped.promise
      throw createInternalError('Claude session stopped.')
    },
  })
  const adapterRegistry = new ProviderAdapterRegistry({
    services: { cwd: process.cwd() },
    adapters: [adapter],
  })
  const fixture = await createOrchestrationFixture()
  onTestFinished(() => fixture.close())
  const providerService = new ProviderService({
    adapterRegistry,
    sessionDirectory: new ProviderSessionDirectory(fixture.database),
  })
  providerService.start()
  const registration = await fixture.register()
  if (!registration.result) throw new TypeError('Missing worktree registration')
  await fixture.createSession(registration.result.worktreeId)
  await fixture.restart({ providerService })
  await fixture.startTurn()
  await started.promise

  const shutdown = providerService.shutdown()
  stopped.resolve()
  await shutdown
  await fixture.engine.providerRuntimeIdle()
  const cutOff = await sessionFrom(fixture)
  expect(cutOff.runtime?.lastError ?? null).toBeNull()
  expect(cutOff.activities.some((activity) => activity.kind === 'provider.turn.start.failed')).toBe(
    false,
  )

  await fixture.restart(mockRuntime())
  await fixture.engine.ready
  const recovered = await sessionFrom(fixture)
  expect(recovered.runtime).toMatchObject({
    status: 'interrupted',
    lastError: expect.stringContaining('The server restarted'),
  })
  expect(recovered.latestTurn?.state).toBe('interrupted')
})

class ControllableProviderAdapter extends MockProviderAdapter {
  emit(event: ProviderRuntimeEvent) {
    ;(this as unknown as { events: { publish: (e: ProviderRuntimeEvent) => void } }).events.publish(
      event,
    )
  }
}

test('fairness and epoch rollover: blocked session preparation never stalls another session or command', async () => {
  const sessionA = v.parse(sessionIdSchema, FIXTURE_SESSION_ID)
  const sessionB = v.parse(sessionIdSchema, '22222222-2222-4222-8222-222222222222')
  const sessionC = v.parse(sessionIdSchema, '33333333-3333-4333-8333-333333333333')
  const enteredA = Promise.withResolvers<void>()
  const releaseA = Promise.withResolvers<void>()
  const adapter = new ControllableProviderAdapter()
  let projectAId = ''
  const fixture = await createOrchestrationFixture({
    engineOptions: {
      responseStreamingMode: async (projectId) => {
        if (projectId === projectAId) {
          enteredA.resolve()
          await releaseA.promise
        }
        return 'token' as const
      },
    },
    runtime: mockRuntime(adapter),
  })
  onTestFinished(async () => {
    releaseA.resolve()
    await fixture.close()
  })

  const regA = await fixture.register()
  if (!regA.result) throw new TypeError('Missing registration A')
  projectAId = regA.result.projectId
  const checkoutB = path.join(fixture.root, 'checkout-b')
  await mkdir(checkoutB, { recursive: true })
  const regB = await fixture.register(checkoutB, 'register-project-b')
  if (!regB.result) throw new TypeError('Missing registration B')

  await fixture.createSession(regA.result.worktreeId, sessionA)
  await fixture.createSession(regB.result.worktreeId, sessionB)
  await fixture.createSession(regB.result.worktreeId, sessionC)

  // Seed epochs for both sessions
  await fixture.command({
    type: 'session.runtime.set',
    commandId: 'seed-epoch-a',
    sessionId: sessionA,
    createdAt: at,
    runtime: {
      sessionId: sessionA,
      providerInstanceId: 'codex',
      providerName: 'Codex',
      providerDriverKind: 'codex',
      providerBindingHandle: null,
      providerResumeCursor: null,
      providerConversationMarker: null,
      runtimeEpoch: 'epoch-a-old',
      status: 'running',
      runtimeMode: 'full-access',
      activeTurnId: 'turn-a',
      lastError: null,
      updatedAt: at,
    },
  })
  await fixture.command({
    type: 'session.runtime.set',
    commandId: 'seed-epoch-b',
    sessionId: sessionB,
    createdAt: at,
    runtime: {
      sessionId: sessionB,
      providerInstanceId: 'codex',
      providerName: 'Codex',
      providerDriverKind: 'codex',
      providerBindingHandle: null,
      providerResumeCursor: null,
      providerConversationMarker: null,
      runtimeEpoch: 'epoch-b-1',
      status: 'running',
      runtimeMode: 'full-access',
      activeTurnId: 'turn-b',
      lastError: null,
      updatedAt: at,
    },
  })

  // Emit overlapping events on Session A (blocked in precommit prep) and Session B (unblocked)
  adapter.emit({
    type: 'assistant.delta',
    eventId: 'a-blocked-1',
    sessionId: sessionA,
    turnId: v.parse(turnIdSchema, 'turn-a'),
    messageId: v.parse(messageIdSchema, 'assistant:turn-a'),
    delta: 'from-a-old ',
    createdAt: at,
    runtimeEpoch: 'epoch-a-old',
  })
  adapter.emit({
    type: 'assistant.delta',
    eventId: 'a-queued-2',
    sessionId: sessionA,
    turnId: v.parse(turnIdSchema, 'turn-a'),
    messageId: v.parse(messageIdSchema, 'assistant:turn-a'),
    delta: 'second-a-old',
    createdAt: at,
    runtimeEpoch: 'epoch-a-old',
  })
  await enteredA.promise

  const bCommitted = Promise.withResolvers<void>()
  const unsubscribe = fixture.engine.subscribeDomainEvents({
    name: 'observe-session-b-fairness',
    handleEvents: (events) => {
      if (
        events.some(
          (event) =>
            event.type === 'session.message-sent' &&
            event.payload.sessionId === sessionB &&
            event.payload.text === 'chunk-3',
        )
      )
        bCommitted.resolve()
    },
  })
  onTestFinished(unsubscribe)

  // Session B emits a stale-epoch event + 3 live-epoch events while Session A is still blocked
  adapter.emit({
    type: 'assistant.delta',
    eventId: 'b-stale',
    sessionId: sessionB,
    turnId: v.parse(turnIdSchema, 'turn-b'),
    messageId: v.parse(messageIdSchema, 'assistant:turn-b'),
    delta: 'must-drop',
    createdAt: at,
    runtimeEpoch: 'epoch-b-stale',
  })
  for (const index of [1, 2, 3]) {
    adapter.emit({
      type: 'assistant.delta',
      eventId: `b-live-${index}`,
      sessionId: sessionB,
      turnId: v.parse(turnIdSchema, 'turn-b'),
      messageId: v.parse(messageIdSchema, 'assistant:turn-b'),
      delta: `chunk-${index}`,
      createdAt: at,
      runtimeEpoch: 'epoch-b-1',
    })
  }

  // Unrelated client command on Session C also commits without waiting for Session A
  await fixture.engine.dispatchClientCommand({
    type: 'session.meta.update',
    commandId: 'cmd-c-while-a-blocked',
    sessionId: sessionC,
    title: 'Updated while A blocked',
  })
  await bCommitted.promise

  expect((await sessionFrom(fixture, sessionC)).title).toBe('Updated while A blocked')
  expect((await sessionFrom(fixture, sessionB)).messages[0]?.text).toBe('chunk-1chunk-2chunk-3')

  // Roll Session A to a new epoch while its old-epoch event is still blocked in preparation
  await fixture.command({
    type: 'session.runtime.set',
    commandId: 'roll-epoch-a-new',
    sessionId: sessionA,
    createdAt: at,
    runtime: {
      sessionId: sessionA,
      providerInstanceId: 'codex',
      providerName: 'Codex',
      providerDriverKind: 'codex',
      providerBindingHandle: null,
      providerResumeCursor: null,
      providerConversationMarker: null,
      runtimeEpoch: 'epoch-a-new',
      status: 'running',
      runtimeMode: 'full-access',
      activeTurnId: 'turn-a-2',
      lastError: null,
      updatedAt: at,
    },
  })

  // Release Session A: stale old-epoch events must be rejected; new-epoch events must commit in FIFO order
  releaseA.resolve()
  adapter.emit({
    type: 'assistant.delta',
    eventId: 'a-new-1',
    sessionId: sessionA,
    turnId: v.parse(turnIdSchema, 'turn-a-2'),
    messageId: v.parse(messageIdSchema, 'assistant:turn-a-2'),
    delta: 'fresh-1 ',
    createdAt: at,
    runtimeEpoch: 'epoch-a-new',
  })
  adapter.emit({
    type: 'assistant.delta',
    eventId: 'a-new-2',
    sessionId: sessionA,
    turnId: v.parse(turnIdSchema, 'turn-a-2'),
    messageId: v.parse(messageIdSchema, 'assistant:turn-a-2'),
    delta: 'fresh-2',
    createdAt: at,
    runtimeEpoch: 'epoch-a-new',
  })

  await fixture.engine.providerRuntimeIdle()

  const finalA = await sessionFrom(fixture, sessionA)
  expect(finalA.messages.map((message) => message.text)).toEqual(['fresh-1 fresh-2'])
  expect(fixture.engine.sessionWorkers.workerCount()).toBe(0)
})

test('graceful engine close drains accepted provider frames while fencing frames emitted after close starts', async () => {
  const adapter = new ControllableProviderAdapter()
  const fixture = await createOrchestrationFixture({
    engineOptions: { responseStreamingMode: () => 'token' as const },
    runtime: mockRuntime(adapter),
  })
  onTestFinished(() => fixture.close())
  const registration = await fixture.register()
  if (!registration.result) throw new TypeError('Missing worktree registration')
  const sessionId = v.parse(sessionIdSchema, '00000000-0000-4000-8000-000000000041')
  await fixture.createSession(registration.result.worktreeId, sessionId)

  const at = '2026-09-25T13:00:00.000Z'
  await fixture.command({
    type: 'session.runtime.set',
    commandId: 'runtime-close-drain',
    sessionId,
    createdAt: at,
    runtime: {
      sessionId,
      providerInstanceId: 'codex',
      providerName: 'Codex',
      providerDriverKind: 'codex',
      providerBindingHandle: null,
      providerResumeCursor: null,
      providerConversationMarker: null,
      runtimeEpoch: 'epoch-close-1',
      status: 'running',
      runtimeMode: 'full-access',
      activeTurnId: 'turn-close-1',
      lastError: null,
      updatedAt: at,
    },
  })

  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const held = fixture.engine.sessionWorkers.enqueue(sessionId, async () => {
    entered.resolve()
    await release.promise
  })
  await entered.promise

  adapter.emit({
    type: 'assistant.delta',
    eventId: 'accepted-before-close',
    sessionId,
    turnId: v.parse(turnIdSchema, 'turn-close-1'),
    messageId: v.parse(messageIdSchema, 'assistant:turn-close-1'),
    delta: 'accepted-before-close',
    createdAt: at,
    runtimeEpoch: 'epoch-close-1',
  })

  const closing = fixture.engine.close()

  adapter.emit({
    type: 'assistant.delta',
    eventId: 'emitted-after-close',
    sessionId,
    turnId: v.parse(turnIdSchema, 'turn-close-1'),
    messageId: v.parse(messageIdSchema, 'assistant:turn-close-1'),
    delta: 'emitted-after-close',
    createdAt: at,
    runtimeEpoch: 'epoch-close-1',
  })

  release.resolve()
  await Promise.all([closing, held])

  const persisted = await fixture.engine.sessionTranscript(sessionId)
  expect(persisted.session.messages.map((message) => message.text)).toEqual([
    'accepted-before-close',
  ])
  expect(fixture.engine.sessionWorkers.isClosed()).toBe(true)
  expect(fixture.engine.sessionWorkers.workerCount()).toBe(0)
})
