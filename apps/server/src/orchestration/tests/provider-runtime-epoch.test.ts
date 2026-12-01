import { startPendingProviderTurn } from '../../../test/factories/pending-provider'
import { MockProviderAdapter } from '../../provider/adapters/mock'
import { pendingProviderTurnFailure } from '../../../test/factories/provider-launch'
import { expect, onTestFinished, test } from 'vitest'
import * as v from 'valibot'
import { providerInstanceIdSchema, sessionIdSchema } from '@workspace/contracts'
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
