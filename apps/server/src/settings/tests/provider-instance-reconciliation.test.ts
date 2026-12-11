import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  DEFAULT_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  providerInstanceIdSchema,
  REDACTED_SETTINGS_VALUE,
  sessionIdSchema,
  type ProviderInstanceId,
} from '@workspace/contracts'
import * as v from 'valibot'
import { afterEach, describe, expect, it } from 'vitest'
import { Database } from 'bun:sqlite'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { closeTestApps, createTestServer } from '../../../test/server'
import { providerSettingsReconciler } from '../../app'
import { initializePlatformDatabase } from '../../db/initialize'
import * as schema from '../../db/schema'
import { createInternalError } from '../../observability/structured-errors'
import { MockProviderAdapter } from '../../provider/adapters/mock'
import { DEFAULT_PROVIDER_INSTANCES } from '../../provider/drivers/built-in'
import type { ProviderInstanceConfig } from '../../provider/driver'
import { ProviderAdapterRegistry } from '../../provider/provider-adapter-registry'
import { ProviderRuntimeEventStream } from '../../provider/provider-runtime-event-stream'
import { ProviderService } from '../../provider/provider-service'
import { ProviderSessionDirectory } from '../../provider/provider-session-directory'
import type { ProviderRuntimeEvent } from '../../provider/types'
import { mergeProviderInstanceConfigs } from '../../provider/utils/instance-config-merge'
import { SettingsStore } from '../store'
import { testSettingsOptions } from '../testing'

const stores: SettingsStore[] = []
const roots: string[] = []
const cleanups: Array<() => Promise<void> | void> = []
let writeSequence = 0

async function createSettings() {
  const root = await mkdtemp(path.join(tmpdir(), 'settings-store-'))
  roots.push(root)
  const store = new SettingsStore({
    userFilePath: path.join(root, 'settings.json'),
    watch: false,
  })
  stores.push(store)

  return store
}

function instanceWithToken(value: string) {
  return {
    driverKind: 'codex',
    environment: [{ name: 'CODEX_TOKEN', value }],
    providerInstanceId: 'codex-work',
  }
}

const writeInstances = (store: SettingsStore, instances: unknown) => {
  const { revision } = store.rawLayer('user')
  writeSequence += 1
  return store.writeRaw({
    baseRevision: revision,
    target: 'user',
    text: `${JSON.stringify({ 'providers.instances': instances }, null, 2)}\n`,
    writeId: `provider-test-${writeSequence}`,
  })
}

/** The one variable `instanceWithToken` sets, wherever that list came from. */
function environmentValue(instances: unknown): unknown {
  const instance = Array.isArray(instances)
    ? instances.find((entry) => entry?.providerInstanceId === 'codex-work')
    : undefined

  return instance?.environment?.[0]?.value
}

afterEach(async () => {
  await closeTestApps()
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup()
  for (const store of stores.splice(0)) store.close()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('provider instances from settings', () => {
  it('tells a subscriber about every write, so a saved list is not inert', async () => {
    const settings = await createSettings()
    const seen: number[] = []
    settings.onChange((event) => seen.push(event.snapshot.values['providers.instances'].length))

    await writeInstances(settings, [{ driverKind: 'codex', providerInstanceId: 'codex-work' }])

    // Without this the settings UI writes a document the server reads only on
    // the next restart, which is what made every configurable field inert.
    expect(seen).toEqual([1])
    expect(settings.snapshot().values['providers.instances'][0]?.providerInstanceId).toBe(
      'codex-work',
    )
  })

  it('keeps a write durable when a subscriber throws', async () => {
    const settings = await createSettings()
    settings.onChange(() => {
      throw new Error('reconcile blew up')
    })

    // The file is already written by the time listeners run. Reporting "save
    // failed" would have the user retry a write that already happened.
    await expect(
      writeInstances(settings, [{ driverKind: 'codex', providerInstanceId: 'codex-work' }]),
    ).resolves.toBeDefined()
    expect(settings.snapshot().values['providers.instances']).toHaveLength(1)
  })
})

const CODEX_WORK = v.parse(providerInstanceIdSchema, 'codex-work')

async function seedInstanceWithToken(store: SettingsStore, secret: string) {
  await writeInstances(store, [instanceWithToken('')])
  await store.writeProviderSecret({
    action: 'set',
    providerInstanceId: CODEX_WORK,
    target: 'user',
    value: secret,
    variableName: 'CODEX_TOKEN',
  })
}

describe('provider secrets stay out of the document', () => {
  it('never sends a stored environment value to a client', async () => {
    const settings = await createSettings()
    await seedInstanceWithToken(settings, 'sk-live-abc123')

    const snapshot = settings.snapshot()

    expect(JSON.stringify(snapshot)).not.toContain('sk-live-abc123')
    expect(snapshot.values['providers.instances'][0]?.environment[0]?.value).toBe(
      REDACTED_SETTINGS_VALUE,
    )
    // The server can still launch the provider, because the spawn path resolves
    // the value from the secret store rather than from the document.
    const forSpawn = await settings.providerInstancesForSpawn()
    expect(forSpawn[0]?.environment[0]?.value).toBe('sk-live-abc123')
  })

  it('keeps the value out of the settings file itself, not just off the wire', async () => {
    const settings = await createSettings()
    await seedInstanceWithToken(settings, 'sk-live-abc123')

    // The raw text is what `GET /settings/raw`, the JSON editor tab and export
    // all serve. Redaction protects the wire; this is what protects the disk.
    expect(settings.rawLayer('user').text).not.toContain('sk-live-abc123')
  })

  it('keeps the secret when the masked document is saved back unchanged', async () => {
    const settings = await createSettings()
    await seedInstanceWithToken(settings, 'sk-live-abc123')

    // Exactly what an editor does: read, change something unrelated, save. The
    // value it holds for the token is the mask, and writing that through would
    // destroy the secret on the first save after every read.
    await writeInstances(settings, settings.snapshot().values['providers.instances'])

    const forSpawn = await settings.providerInstancesForSpawn()
    expect(forSpawn[0]?.environment[0]?.value).toBe('sk-live-abc123')
  })

  it('distinguishes a variable that is set from one that is empty', async () => {
    const settings = await createSettings()
    await writeInstances(settings, [
      {
        driverKind: 'codex',
        environment: [
          { name: 'CODEX_TOKEN', value: '' },
          { name: 'CODEX_UNSET', value: '' },
        ],
        providerInstanceId: 'codex-work',
      },
    ])
    await settings.writeProviderSecret({
      action: 'set',
      providerInstanceId: CODEX_WORK,
      target: 'user',
      value: 'secret',
      variableName: 'CODEX_TOKEN',
    })

    const environment = settings.snapshot().values['providers.instances'][0]?.environment ?? []

    // "not set" and "set to something I am not showing you" are different facts;
    // masking both would make the editor lie about which.
    expect(environment[0]?.value).toBe(REDACTED_SETTINGS_VALUE)
    expect(environment[1]?.value).toBe('')
  })

  it('hands the real value to the spawn path synchronously, for the boot registry', async () => {
    // `createApp` is synchronous and builds the provider registry inline, so the
    // boot path cannot await. Reading the masked snapshot there launched every
    // provider with the redaction glyph as its credential, for the whole session.
    const settings = await createSettings()
    await seedInstanceWithToken(settings, 'sk-live-abc')

    const spawned = settings.providerInstancesForSpawnSync()

    expect(environmentValue(spawned)).toBe('sk-live-abc')
    expect(environmentValue(settings.snapshot().values['providers.instances'])).toBe(
      REDACTED_SETTINGS_VALUE,
    )
  })

  it('keeps the stored secret across a redacted round-trip without a restart', async () => {
    const settings = await createSettings()
    await seedInstanceWithToken(settings, 'sk-first')
    await writeInstances(settings, [instanceWithToken(REDACTED_SETTINGS_VALUE)])

    expect(environmentValue(settings.snapshot().values['providers.instances'])).toBe(
      REDACTED_SETTINGS_VALUE,
    )
    expect(environmentValue(settings.providerInstancesForSpawnSync())).toBe('sk-first')
  })

  it('preserves a stored secret when a semantic toggle edits only enabled', async () => {
    const settings = await createSettings()
    await seedInstanceWithToken(settings, 'sk-live-abc123')
    const instanceId = settings.snapshot().values['providers.instances'][0]?.providerInstanceId
    expect(instanceId).toBe('codex-work')
    await settings.write({
      mutationId: 'toggle-provider',
      operations: [
        {
          enabled: false,
          kind: 'provider.setEnabled',
          providerInstanceId: instanceId!,
        },
      ],
      target: 'user',
    })

    expect(settings.snapshot().values['providers.instances'][0]?.enabled).toBe(false)
    const forSpawn = await settings.providerInstancesForSpawn()
    expect(forSpawn[0]?.environment[0]?.value).toBe('sk-live-abc123')
  })
})

describe('merging saved instances over the built-ins', () => {
  it('never reconciles the registry down to nothing', () => {
    // Every install starts with an empty settings document, and a bad write
    // leaves one behind. Replacing rather than layering would leave the app
    // with no provider at all and no way to reach a model.
    expect(mergeProviderInstanceConfigs(DEFAULT_PROVIDER_INSTANCES, [])).toEqual(
      DEFAULT_PROVIDER_INSTANCES,
    )
  })

  it('lets a saved entry override a built-in and adds the rest', () => {
    const first = DEFAULT_PROVIDER_INSTANCES[0]
    expect(first).toBeDefined()
    const disabled = { ...first!, enabled: false }
    const extra = { ...first!, providerInstanceId: parseInstanceId('codex-second') }

    const merged = mergeProviderInstanceConfigs(DEFAULT_PROVIDER_INSTANCES, [disabled, extra])

    // Overrides land in place — the picker's order is the defaults' order —
    // and genuinely new instances follow.
    expect(merged[0]).toEqual(disabled)
    expect(merged).toHaveLength(DEFAULT_PROVIDER_INSTANCES.length + 1)
    expect(merged.at(-1)?.providerInstanceId).toBe('codex-second')
  })
})

function parseInstanceId(value: string) {
  return value as (typeof DEFAULT_PROVIDER_INSTANCES)[number]['providerInstanceId']
}

describe('reconcile against a live session', () => {
  it('keeps an adapter while a session is live, then removes it once the session stops', async () => {
    const spy = disposeSpy()
    const { registry, service } = await createLiveSessionHarness(spy.driver)
    await registry.reconcile([spiedInstance({ enabled: true })])
    const sessionId = parseSessionId('11111111-1111-4111-8111-111111111111')
    await startLiveSession(service, SPIED_INSTANCE, sessionId, 'epoch-1')

    await registry.reconcile([])

    expect(registry.listInstances()).toContain(SPIED_INSTANCE)
    expect(spy.disposals).toBe(0)

    await service.stopRuntime({ sessionId })

    expect(registry.listInstances()).not.toContain(SPIED_INSTANCE)
    expect(spy.disposals).toBe(1)
  })

  it('disposes immediately when nothing is using it', async () => {
    const registry = new ProviderAdapterRegistry({
      services: { cwd: process.cwd() },
      adapters: [new MockProviderAdapter()],
    })
    cleanups.push(() => registry.dispose())
    expect(registry.listInstances()).toHaveLength(1)

    await registry.reconcile([])

    expect(registry.listInstances()).toHaveLength(0)
  })

  it('defers disabling while a session is live and applies it once the session stops', async () => {
    const spy = disposeSpy()
    const { registry, service } = await createLiveSessionHarness(spy.driver)
    await registry.reconcile([spiedInstance({ enabled: true })])
    const sessionId = parseSessionId('22222222-2222-4222-8222-222222222222')
    await startLiveSession(service, SPIED_INSTANCE, sessionId, 'epoch-1')

    await registry.reconcile([spiedInstance({ enabled: false })])

    expect(spy.disposals).toBe(0)
    expect(spy.created.at(-1)?.enabled).toBe(true)
    expect(registry.listInstances()).toContain(SPIED_INSTANCE)

    await service.stopRuntime({ sessionId })

    expect(spy.disposals).toBe(1)
    expect(spy.created.at(-1)?.enabled).toBe(false)
    expect((await registry.snapshot(SPIED_INSTANCE)).enabled).toBe(false)
  })

  it('defers reconfiguring while a session is live and rebuilds once the session stops', async () => {
    const spy = disposeSpy()
    const { registry, service } = await createLiveSessionHarness(spy.driver)
    await registry.reconcile([
      spiedInstance({
        displayLabel: 'Before',
        enabled: true,
        environment: [{ name: 'CODEX_TOKEN', value: 'sk-before' }],
      }),
    ])
    const sessionId = parseSessionId('33333333-3333-4333-8333-333333333333')
    await startLiveSession(service, SPIED_INSTANCE, sessionId, 'epoch-1')

    await registry.reconcile([
      spiedInstance({
        displayLabel: 'After',
        enabled: true,
        environment: [{ name: 'CODEX_TOKEN', value: 'sk-after' }],
      }),
    ])

    expect(spy.disposals).toBe(0)
    expect(registry.instanceDisplayLabel(SPIED_INSTANCE)).toBe('Before')

    await service.stopRuntime({ sessionId })

    expect(spy.disposals).toBe(1)
    expect(registry.instanceDisplayLabel(SPIED_INSTANCE)).toBe('After')
    expect(spy.created.at(-1)?.env.CODEX_TOKEN).toBe('sk-after')
  })

  it('waits for both the last live session and utility lease before applying deferred config', async () => {
    const spy = disposeSpy()
    const { registry, service } = await createLiveSessionHarness(spy.driver)
    await registry.reconcile([spiedInstance({ enabled: true })])
    const firstSession = parseSessionId('44444444-4444-4444-8444-444444444444')
    const secondSession = parseSessionId('55555555-5555-4555-8555-555555555555')
    await startLiveSession(service, SPIED_INSTANCE, firstSession, 'epoch-1')
    await startLiveSession(service, SPIED_INSTANCE, secondSession, 'epoch-2')
    const lease = registry.acquireInstanceLease(SPIED_INSTANCE)

    await registry.reconcile([spiedInstance({ enabled: false })])
    expect(spy.disposals).toBe(0)

    await service.stopRuntime({ sessionId: firstSession })
    expect(spy.disposals).toBe(0)

    lease.release()
    expect(spy.disposals).toBe(0)

    await service.stopRuntime({ sessionId: secondSession })
    expect(spy.disposals).toBe(1)
    expect(spy.created.at(-1)?.enabled).toBe(false)
  })

  it('applies deferred config when the utility lease releases after the last live session stops', async () => {
    const spy = disposeSpy()
    const { registry, service } = await createLiveSessionHarness(spy.driver)
    await registry.reconcile([spiedInstance({ enabled: true })])
    const sessionId = parseSessionId('5a5a5a5a-5a5a-45a5-85a5-5a5a5a5a5a5a')
    await startLiveSession(service, SPIED_INSTANCE, sessionId, 'epoch-1')
    const lease = registry.acquireInstanceLease(SPIED_INSTANCE)

    await registry.reconcile([spiedInstance({ enabled: false })])
    await service.stopRuntime({ sessionId })
    expect(spy.disposals).toBe(0)

    const settled = waitForRegistryChange(registry)
    lease.release()
    await settled

    expect(spy.disposals).toBe(1)
    expect(spy.created.at(-1)?.enabled).toBe(false)
  })

  it('applies deferred config when a live session ends during an in-flight reconcile check', async () => {
    const spy = disposeSpy()
    const checkStarted = Promise.withResolvers<void>()
    const releaseCheck = Promise.withResolvers<void>()
    const { registry, service } = await createLiveSessionHarness(spy.driver, {
      wrapHasLiveSessions: (check) => gateFirstLiveCheck(check, checkStarted, releaseCheck),
    })
    await registry.reconcile([spiedInstance({ enabled: true })])
    const sessionId = parseSessionId('5b5b5b5b-5b5b-45b5-85b5-5b5b5b5b5b5b')
    await startLiveSession(service, SPIED_INSTANCE, sessionId, 'epoch-1')

    const reconcilePromise = registry.reconcile([spiedInstance({ enabled: false })])
    await checkStarted.promise

    const stopPromise = service.stopRuntime({ sessionId })
    releaseCheck.resolve()
    await Promise.all([reconcilePromise, stopPromise])

    expect(spy.disposals).toBe(1)
    expect(spy.created.at(-1)?.enabled).toBe(false)
  })

  it('applies deferred config when a live session exits on its own', async () => {
    const spy = disposeSpy()
    const { registry, service } = await createLiveSessionHarness(spy.driver)
    await registry.reconcile([spiedInstance({ enabled: true })])
    const sessionId = parseSessionId('66666666-6666-4666-8666-666666666666')
    await startLiveSession(service, SPIED_INSTANCE, sessionId, 'epoch-1')

    await registry.reconcile([spiedInstance({ enabled: false })])
    expect(spy.disposals).toBe(0)

    await spy.exitSession(sessionId, 'epoch-1')
    await service.drainRuntimeEvents()

    expect(spy.disposals).toBe(1)
    expect(spy.created.at(-1)?.enabled).toBe(false)
  })

  it('applies deferred config when a pending runtime launch fails', async () => {
    const launchGate = Promise.withResolvers<void>()
    const spy = disposeSpy({
      onStartRuntime: async () => {
        await launchGate.promise
        throw createInternalError('launch failed')
      },
    })
    const { registry, service } = await createLiveSessionHarness(spy.driver)
    await registry.reconcile([spiedInstance({ enabled: true })])
    const sessionId = parseSessionId('77777777-7777-4777-8777-777777777777')
    const launch = startLiveSession(service, SPIED_INSTANCE, sessionId, 'epoch-1')

    await registry.reconcile([spiedInstance({ enabled: false })])
    expect(spy.disposals).toBe(0)

    launchGate.resolve()
    await expect(launch).rejects.toThrow('launch failed')

    expect(spy.disposals).toBe(1)
    expect(spy.created.at(-1)?.enabled).toBe(false)
  })

  it('does not dispose an adapter when a utility lease is acquired while deferred replay checks liveness', async () => {
    const spy = disposeSpy()
    const idleObserved = Promise.withResolvers<void>()
    const releaseIdleCheck = Promise.withResolvers<void>()
    const { registry, service } = await createLiveSessionHarness(spy.driver, {
      wrapHasLiveSessions: (check) => gateFirstIdleCheck(check, idleObserved, releaseIdleCheck),
    })
    await registry.reconcile([spiedInstance({ enabled: true })])
    const sessionId = parseSessionId('7a7a7a7a-7a7a-47a7-87a7-7a7a7a7a7a7a')
    await startLiveSession(service, SPIED_INSTANCE, sessionId, 'epoch-1')
    await registry.reconcile([spiedInstance({ enabled: false })])

    const stopPromise = service.stopRuntime({ sessionId })
    await idleObserved.promise

    const lease = registry.acquireInstanceLease(SPIED_INSTANCE)
    releaseIdleCheck.resolve()
    await stopPromise

    expect(spy.disposals).toBe(0)
    expect(spy.created.at(-1)?.enabled).toBe(true)

    const settled = waitForRegistryChange(registry)
    lease.release()
    await settled

    expect(spy.disposals).toBe(1)
    expect(spy.created.at(-1)?.enabled).toBe(false)
  })

  it('does not dispose an adapter when a new session starts while deferred replay checks liveness', async () => {
    const spy = disposeSpy()
    const idleObserved = Promise.withResolvers<void>()
    const releaseIdleCheck = Promise.withResolvers<void>()
    const { registry, service } = await createLiveSessionHarness(spy.driver, {
      wrapHasLiveSessions: (check) => gateFirstIdleCheck(check, idleObserved, releaseIdleCheck),
    })
    await registry.reconcile([spiedInstance({ enabled: true })])
    const firstSession = parseSessionId('7b7b7b7b-7b7b-47b7-87b7-7b7b7b7b7b7b')
    const secondSession = parseSessionId('7c7c7c7c-7c7c-47c7-87c7-7c7c7c7c7c7c')
    await startLiveSession(service, SPIED_INSTANCE, firstSession, 'epoch-1')
    await registry.reconcile([spiedInstance({ enabled: false })])

    const stopFirst = service.stopRuntime({ sessionId: firstSession })
    await idleObserved.promise

    const startSecond = startLiveSession(service, SPIED_INSTANCE, secondSession, 'epoch-2')
    releaseIdleCheck.resolve()
    await Promise.all([stopFirst, startSecond])

    expect(spy.disposals).toBe(0)
    expect(spy.created.at(-1)?.enabled).toBe(true)

    await service.stopRuntime({ sessionId: secondSession })

    expect(spy.disposals).toBe(1)
    expect(spy.created.at(-1)?.enabled).toBe(false)
  })

  it('does not remove an adapter when new usage arrives during a deferred removal liveness check', async () => {
    const spy = disposeSpy()
    const idleObserved = Promise.withResolvers<void>()
    const releaseIdleCheck = Promise.withResolvers<void>()
    const { registry, service } = await createLiveSessionHarness(spy.driver, {
      wrapHasLiveSessions: (check) => gateFirstIdleCheck(check, idleObserved, releaseIdleCheck),
    })
    await registry.reconcile([spiedInstance({ enabled: true })])
    const firstSession = parseSessionId('7d7d7d7d-7d7d-47d7-87d7-7d7d7d7d7d7d')
    const secondSession = parseSessionId('7e7e7e7e-7e7e-47e7-87e7-7e7e7e7e7e7e')
    await startLiveSession(service, SPIED_INSTANCE, firstSession, 'epoch-1')
    await registry.reconcile([])

    const stopFirst = service.stopRuntime({ sessionId: firstSession })
    await idleObserved.promise

    const startSecond = startLiveSession(service, SPIED_INSTANCE, secondSession, 'epoch-2')
    releaseIdleCheck.resolve()
    await Promise.all([stopFirst, startSecond])

    expect(spy.disposals).toBe(0)
    expect(registry.listInstances()).toContain(SPIED_INSTANCE)

    await service.stopRuntime({ sessionId: secondSession })

    expect(spy.disposals).toBe(1)
    expect(registry.listInstances()).not.toContain(SPIED_INSTANCE)
  })

  it.each([
    { label: 'replacement', nextEntries: [spiedInstance({ enabled: false })] },
    { label: 'removal', nextEntries: [] as ProviderInstanceConfig[] },
  ])(
    'never disposes an adapter when a late lease attaches to the liveness promise during deferred $label',
    async ({ label, nextEntries }) => {
      const spy = disposeSpy()
      const idleObserved = Promise.withResolvers<void>()
      const releaseIdleCheck = Promise.withResolvers<void>()
      const captured = { promise: null as Promise<boolean> | null }
      const { registry, service } = await createLiveSessionHarness(spy.driver, {
        wrapHasLiveSessions: (check) =>
          captureFirstIdlePromise(check, idleObserved, releaseIdleCheck, captured),
      })
      await registry.reconcile([spiedInstance({ enabled: true })])
      const originalAdapter = registry.getByInstance(SPIED_INSTANCE)
      const sessionId = parseSessionId(
        label === 'replacement'
          ? '7f111111-1111-4111-8111-111111111111'
          : '7f222222-2222-4222-8222-222222222222',
      )
      await startLiveSession(service, SPIED_INSTANCE, sessionId, 'epoch-1')
      await registry.reconcile(nextEntries)

      captured.promise = null
      const stopPromise = service.stopRuntime({ sessionId })
      await idleObserved.promise
      expect(captured.promise).not.toBeNull()

      const lateAttempt = captured.promise!.then(() => tryAcquireLease(registry, SPIED_INSTANCE))
      releaseIdleCheck.resolve()
      const [, outcome] = await Promise.all([stopPromise, lateAttempt])

      if (outcome.lease) {
        expect(outcome.lease.adapter).toBe(originalAdapter)
        expect(spy.disposals).toBe(0)
        const settled = waitForRegistryChange(registry)
        outcome.lease.release()
        await settled
      } else {
        expect(outcome.error).toBeDefined()
      }

      expect(spy.disposals).toBe(1)
      if (label === 'replacement') {
        expect(spy.created.at(-1)?.enabled).toBe(false)
        return
      }
      expect(registry.listInstances()).not.toContain(SPIED_INSTANCE)
    },
  )

  it('does not enqueue deferred reconciliation onto a closed session worker during stop', async () => {
    const spy = disposeSpy({ emitExitOnStop: true })
    const { registry, service } = await createLiveSessionHarness(spy.driver)
    await registry.reconcile([spiedInstance({ enabled: true })])
    const sessionId = parseSessionId('7f333333-3333-4333-8333-333333333333')
    await startLiveSession(service, SPIED_INSTANCE, sessionId, 'epoch-1')
    await service.drainRuntimeEvents()

    const workerBusy = Promise.withResolvers<void>()
    const releaseWorker = Promise.withResolvers<void>()
    cleanups.push(() => releaseWorker.resolve())
    recordExitsWhileHoldingWarning(service, sessionId, spy, workerBusy, releaseWorker)

    await registry.reconcile([spiedInstance({ enabled: false })])
    spy.emitWarning(sessionId, 'epoch-1')
    await workerBusy.promise

    service.sessionWorkers.close()
    await expect(service.stopRuntime({ sessionId })).resolves.not.toBeNull()

    releaseWorker.resolve()
    await service.drainRuntimeEvents()
  })

  it('delivers queued runtime.exited before swapping a deferred adapter when the session worker is busy', async () => {
    const spy = disposeSpy({ emitExitOnStop: true })
    const { registry, service } = await createLiveSessionHarness(spy.driver)
    await registry.reconcile([spiedInstance({ enabled: true })])
    const sessionId = parseSessionId('7f7f7f7f-7f7f-47f7-87f7-7f7f7f7f7f7f')
    await startLiveSession(service, SPIED_INSTANCE, sessionId, 'epoch-1')
    await service.drainRuntimeEvents()

    const workerBusy = Promise.withResolvers<void>()
    const releaseWorker = Promise.withResolvers<void>()
    cleanups.push(() => releaseWorker.resolve())
    const exits = recordExitsWhileHoldingWarning(service, sessionId, spy, workerBusy, releaseWorker)

    await registry.reconcile([spiedInstance({ enabled: false })])
    spy.emitWarning(sessionId, 'epoch-1')
    await workerBusy.promise

    await service.stopRuntime({ sessionId })
    expect(spy.disposals).toBe(0)

    releaseWorker.resolve()
    await service.drainRuntimeEvents()

    expect(exits).toHaveLength(1)
    expect(exits[0]?.disposalsAtDelivery).toBe(0)
    expect(spy.disposals).toBe(1)
    expect(spy.created.at(-1)?.enabled).toBe(false)
  })

  it('preserves a queued runtime.exited even if another session stop swaps the adapter first', async () => {
    const spy = disposeSpy({ emitExitOnStop: true })
    const { registry, service } = await createLiveSessionHarness(spy.driver)
    await registry.reconcile([spiedInstance({ enabled: true })])
    const firstSession = parseSessionId('81818181-8181-4818-8818-818181818181')
    const secondSession = parseSessionId('82828282-8282-4828-8828-828282828282')
    await startLiveSession(service, SPIED_INSTANCE, firstSession, 'epoch-1')
    await startLiveSession(service, SPIED_INSTANCE, secondSession, 'epoch-2')
    await service.drainRuntimeEvents()
    expect(service.bindingForSession(firstSession)?.providerBindingHandle).not.toBeNull()

    const workerBusy = Promise.withResolvers<void>()
    const releaseWorker = Promise.withResolvers<void>()
    cleanups.push(() => releaseWorker.resolve())
    const exits = recordExitsWhileHoldingWarning(
      service,
      firstSession,
      spy,
      workerBusy,
      releaseWorker,
    )

    await registry.reconcile([spiedInstance({ enabled: false })])
    spy.emitWarning(firstSession, 'epoch-1')
    await workerBusy.promise

    await service.stopRuntime({ sessionId: firstSession })
    await service.stopRuntime({ sessionId: secondSession })
    await service.drainRuntimeEvents(secondSession)

    expect(spy.disposals).toBe(1)
    expect(spy.created.at(-1)?.enabled).toBe(false)

    releaseWorker.resolve()
    await service.drainRuntimeEvents(firstSession)

    expect(exits.map((entry) => entry.event.sessionId)).toContain(firstSession)
    expect(service.bindingForSession(firstSession)?.providerBindingHandle).toBeNull()
  })
})

describe('provider settings reconciler', () => {
  it('applies deferred provider settings when the last live session ends without losing desired state', async () => {
    const settings = await createSettings()
    const spy = disposeSpy()
    const { registry, service } = await createLiveSessionHarness(spy.driver)
    const reconcile = providerSettingsReconciler(settings, registry)
    await writeInstances(settings, [
      {
        displayLabel: 'Work',
        driverKind: DEFAULT_PROVIDER_INSTANCES[0]!.driverKind,
        enabled: true,
        providerInstanceId: SPIED_INSTANCE,
      },
    ])
    await reconcile()
    const sessionId = parseSessionId('88888888-8888-4888-8888-888888888888')
    await startLiveSession(service, SPIED_INSTANCE, sessionId, 'epoch-1')

    await settings.write({
      mutationId: 'disable-live-provider',
      operations: [
        { enabled: false, kind: 'provider.setEnabled', providerInstanceId: SPIED_INSTANCE },
      ],
      target: 'user',
    })
    await reconcile()
    expect(spy.disposals).toBe(0)

    await service.stopRuntime({ sessionId })

    expect(spy.disposals).toBe(1)
    expect(spy.created.at(-1)?.enabled).toBe(false)
  })

  it('keeps the newer credential when an earlier secrets read completes out of order', async () => {
    const settings = await createSettings()
    await seedInstanceWithToken(settings, 'sk-initial')
    const spy = disposeSpy({ instanceId: CODEX_WORK })
    const registry = new ProviderAdapterRegistry({
      services: { cwd: process.cwd() },
      drivers: [spy.driver],
    })
    cleanups.push(() => registry.dispose())
    await registry.reconcile(
      mergeProviderInstanceConfigs(
        DEFAULT_PROVIDER_INSTANCES,
        settings.providerInstancesForSpawnSync(),
      ),
    )

    const firstReadCaptured = Promise.withResolvers<void>()
    const releaseFirstRead = Promise.withResolvers<void>()
    const reader = createGatedSpawnReader(settings, firstReadCaptured, releaseFirstRead)
    const reconcile = providerSettingsReconciler(reader, registry)

    await settings.writeProviderSecret({
      action: 'set',
      providerInstanceId: CODEX_WORK,
      target: 'user',
      value: 'sk-old',
      variableName: 'CODEX_TOKEN',
    })
    const first = reconcile()
    await firstReadCaptured.promise

    await settings.writeProviderSecret({
      action: 'set',
      providerInstanceId: CODEX_WORK,
      target: 'user',
      value: 'sk-new',
      variableName: 'CODEX_TOKEN',
    })
    const second = reconcile()
    await Promise.resolve()

    expect(reader.reads).toBe(1)

    releaseFirstRead.resolve()
    await Promise.all([first, second])

    expect(reader.reads).toBe(2)
    expect(spy.created.at(-1)?.env.CODEX_TOKEN).toBe('sk-new')
  })

  it('retries a failed provider secrets read on the next unrelated settings change through createApp', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'provider-app-recovery-'))
    roots.push(root)
    const settingsOptions = testSettingsOptions(root)
    const secretsFilePath = settingsOptions.secretsFilePath!
    const spy = disposeSpy({ instanceId: CODEX_WORK })
    const registry = new ProviderAdapterRegistry({
      services: { cwd: root },
      drivers: [spy.driver],
    })
    const server = createTestServer({
      orchestration: { providerAdapterRegistry: registry, providerRuntime: false },
      settings: settingsOptions,
      watch: false,
      workspaceRoot: root,
    })

    const firstReadFailed = Promise.withResolvers<void>()
    observeFirstSpawnReadFailure(server.services.settings, firstReadFailed)

    await mkdir(path.dirname(secretsFilePath), { recursive: true })
    await writeFile(secretsFilePath, '{not-valid-json', 'utf8')

    await writeInstances(server.services.settings, [
      {
        displayLabel: 'Recovered Work',
        driverKind: DEFAULT_PROVIDER_INSTANCES[0]!.driverKind,
        enabled: true,
        providerInstanceId: CODEX_WORK,
      },
    ])
    await firstReadFailed.promise
    expect(spy.created).toHaveLength(0)

    await writeFile(secretsFilePath, '{}\n', 'utf8')
    const settled = waitForRegistryChange(registry)
    await server.services.settings.write({
      mutationId: 'unrelated-font-size',
      operations: [{ key: 'editor.fontSize', kind: 'set', value: 15 }],
      target: 'user',
    })
    await settled

    expect(registry.instanceDisplayLabel(CODEX_WORK)).toBe('Recovered Work')
  })

  it('runs a queued settings reconcile even when the earlier secrets read fails', async () => {
    const settings = await createSettings()
    await seedInstanceWithToken(settings, 'sk-initial')
    const spy = disposeSpy({ instanceId: CODEX_WORK })
    const registry = new ProviderAdapterRegistry({
      services: { cwd: process.cwd() },
      drivers: [spy.driver],
    })
    cleanups.push(() => registry.dispose())
    await registry.reconcile(
      mergeProviderInstanceConfigs(
        DEFAULT_PROVIDER_INSTANCES,
        settings.providerInstancesForSpawnSync(),
      ),
    )

    const reconcile = providerSettingsReconciler(settings, registry)
    const firstStarted = Promise.withResolvers<void>()
    const failFirst = Promise.withResolvers<void>()
    interceptFirstSpawnRead(settings, async () => {
      firstStarted.resolve()
      await failFirst.promise
      throw createInternalError('transient secrets read failure')
    })

    const first = reconcile()
    await firstStarted.promise

    await settings.writeProviderSecret({
      action: 'set',
      providerInstanceId: CODEX_WORK,
      target: 'user',
      value: 'sk-recovered',
      variableName: 'CODEX_TOKEN',
    })
    const second = reconcile()

    failFirst.resolve()
    await expect(first).rejects.toThrow('transient secrets read failure')
    await second

    expect(spy.created.at(-1)?.env.CODEX_TOKEN).toBe('sk-recovered')
  })
})

const SPIED_INSTANCE = v.parse(providerInstanceIdSchema, 'spied')

function parseSessionId(value: string) {
  return v.parse(sessionIdSchema, value)
}

function spiedInstance(
  overrides: Partial<Omit<ProviderInstanceConfig, 'driverKind' | 'providerInstanceId'>> = {},
): ProviderInstanceConfig {
  return {
    driverKind: DEFAULT_PROVIDER_INSTANCES[0]!.driverKind,
    providerInstanceId: SPIED_INSTANCE,
    ...overrides,
  }
}

async function createLiveSessionHarness(
  driver: ReturnType<typeof disposeSpy>['driver'],
  options: {
    wrapHasLiveSessions?: (
      check: (id: ProviderInstanceId) => Promise<boolean>,
    ) => (id: ProviderInstanceId) => Promise<boolean>
  } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), 'provider-reconcile-'))
  roots.push(root)
  const sqlite = new Database(':memory:', { create: true })
  const database = drizzle({ client: sqlite, schema })
  initializePlatformDatabase(database)
  let service: ProviderService | null = null
  const baseCheck = async (id: ProviderInstanceId) =>
    service ? service.hasActiveRuntimeForInstance(id) : false
  const hasLiveSessions = options.wrapHasLiveSessions
    ? options.wrapHasLiveSessions(baseCheck)
    : baseCheck
  const registry = new ProviderAdapterRegistry({
    services: { cwd: root },
    drivers: [driver],
    hasLiveSessions,
  })
  service = new ProviderService({
    adapterRegistry: registry,
    sessionDirectory: new ProviderSessionDirectory(database),
  })
  service.start()
  cleanups.push(async () => {
    await service.shutdown()
    sqlite.close()
  })

  return { registry, service }
}

function waitForRegistryChange(registry: ProviderAdapterRegistry) {
  const done = Promise.withResolvers<void>()
  const stop = registry.subscribeChanges(() => {
    stop()
    done.resolve()
  })
  return done.promise
}

async function startLiveSession(
  service: ProviderService,
  providerInstanceId: ProviderInstanceId,
  sessionId: ReturnType<typeof parseSessionId>,
  runtimeEpoch: string,
) {
  await service.ensureRuntime({
    providerInstanceId,
    runtimeEpoch,
    runtimeMode: DEFAULT_RUNTIME_MODE,
    runtimePayload: {
      cwd: process.cwd(),
      interactionMode: DEFAULT_INTERACTION_MODE,
      modelSelection: { model: 'gpt-5.5', providerInstanceId },
      runtimeMode: DEFAULT_RUNTIME_MODE,
    },
    sessionId,
  })
  await service.drainRuntimeEvents(sessionId)
}

function gateFirstLiveCheck(
  check: (id: ProviderInstanceId) => Promise<boolean>,
  started: ReturnType<typeof Promise.withResolvers<void>>,
  release: ReturnType<typeof Promise.withResolvers<void>>,
) {
  let gated = true
  return async (id: ProviderInstanceId) => {
    const live = await check(id)
    if (!gated || !live) return live

    gated = false
    started.resolve()
    await release.promise
    return live
  }
}

function gateFirstIdleCheck(
  check: (id: ProviderInstanceId) => Promise<boolean>,
  started: ReturnType<typeof Promise.withResolvers<void>>,
  release: ReturnType<typeof Promise.withResolvers<void>>,
) {
  let gated = true
  return async (id: ProviderInstanceId) => {
    const live = await check(id)
    if (!gated || live) return live

    gated = false
    started.resolve()
    await release.promise
    return live
  }
}

function captureFirstIdlePromise(
  check: (id: ProviderInstanceId) => Promise<boolean>,
  started: ReturnType<typeof Promise.withResolvers<void>>,
  release: ReturnType<typeof Promise.withResolvers<void>>,
  captured: { promise: Promise<boolean> | null },
) {
  const gated = gateFirstIdleCheck(check, started, release)
  return (id: ProviderInstanceId) => {
    const result = gated(id)
    captured.promise ??= result
    return result
  }
}

function tryAcquireLease(
  registry: ProviderAdapterRegistry,
  providerInstanceId: ProviderInstanceId,
) {
  try {
    return { lease: registry.acquireInstanceLease(providerInstanceId), error: null }
  } catch (error) {
    return { lease: null, error }
  }
}

function observeFirstSpawnReadFailure(
  settings: SettingsStore,
  failed: ReturnType<typeof Promise.withResolvers<void>>,
) {
  const originalRead = settings.providerInstancesForSpawn.bind(settings)
  settings.providerInstancesForSpawn = async () => {
    try {
      return await originalRead()
    } catch (error) {
      failed.resolve()
      throw error
    }
  }
}

function createGatedSpawnReader(
  settings: SettingsStore,
  firstReadCaptured: ReturnType<typeof Promise.withResolvers<void>>,
  releaseFirstRead: ReturnType<typeof Promise.withResolvers<void>>,
) {
  const reader = {
    reads: 0,
    providerInstancesForSpawn: async () => {
      reader.reads += 1
      const instances = await settings.providerInstancesForSpawn()
      if (reader.reads !== 1) return instances

      firstReadCaptured.resolve()
      await releaseFirstRead.promise
      return instances
    },
  }
  return reader
}

function recordExitsWhileHoldingWarning(
  service: ProviderService,
  blockedSessionId: ReturnType<typeof parseSessionId>,
  spy: { disposals: number },
  workerBusy: ReturnType<typeof Promise.withResolvers<void>>,
  releaseWorker: ReturnType<typeof Promise.withResolvers<void>>,
) {
  const exits: { disposalsAtDelivery: number; event: ProviderRuntimeEvent }[] = []
  service.subscribeRuntimeEvents(async (event) => {
    if (event.sessionId === blockedSessionId && event.type === 'runtime.warning') {
      workerBusy.resolve()
      await releaseWorker.promise
      return
    }
    if (event.type === 'runtime.exited') {
      exits.push({ disposalsAtDelivery: spy.disposals, event })
    }
  })
  return exits
}

function interceptFirstSpawnRead(
  settings: SettingsStore,
  onFirst: (
    read: () => ReturnType<SettingsStore['providerInstancesForSpawn']>,
  ) => ReturnType<SettingsStore['providerInstancesForSpawn']>,
) {
  let handled = false
  const originalRead = settings.providerInstancesForSpawn.bind(settings)
  settings.providerInstancesForSpawn = () => {
    if (handled) return originalRead()
    handled = true
    return onFirst(originalRead)
  }
}

function attachExtraEvents(adapter: MockProviderAdapter, extraEvents: ProviderRuntimeEventStream) {
  const subscribe = adapter.subscribeEvents.bind(adapter)
  adapter.subscribeEvents = (subscriber) => {
    const offBase = subscribe(subscriber)
    const offExtra = extraEvents.subscribe(subscriber)
    return () => {
      offBase()
      offExtra()
    }
  }
}

function wrapStartRuntime(adapter: MockProviderAdapter, onStartRuntime: () => Promise<void>) {
  const originalStart = adapter.startRuntime.bind(adapter)
  adapter.startRuntime = async (startInput) => {
    await onStartRuntime()
    return originalStart(startInput)
  }
}

function wrapEmitExitOnStop(
  adapter: MockProviderAdapter,
  extraEvents: ProviderRuntimeEventStream,
  instanceId: ProviderInstanceId,
) {
  const epochs = new Map<ReturnType<typeof parseSessionId>, string>()
  const originalStart = adapter.startRuntime.bind(adapter)
  adapter.startRuntime = async (startInput) => {
    epochs.set(startInput.sessionId, startInput.runtimeEpoch)
    return originalStart(startInput)
  }
  const originalStop = adapter.stopRuntime.bind(adapter)
  adapter.stopRuntime = async (stopInput) => {
    await originalStop(stopInput)
    const runtimeEpoch = epochs.get(stopInput.sessionId)
    if (!runtimeEpoch) return
    epochs.delete(stopInput.sessionId)
    extraEvents.publish({
      createdAt: new Date().toISOString(),
      eventId: `spied-stop-exit:${stopInput.sessionId}`,
      payload: { exitKind: 'graceful', reason: 'stopped', recoverable: true },
      provider: DEFAULT_PROVIDER_INSTANCES[0]!.driverKind,
      providerBindingHandle: null,
      providerInstanceId: instanceId,
      runtimeEpoch,
      runtimeMode: DEFAULT_RUNTIME_MODE,
      sessionId: stopInput.sessionId,
      type: 'runtime.exited',
    })
  }
}

function disposeSpy(
  options: {
    emitExitOnStop?: boolean
    instanceId?: ProviderInstanceId
    onStartRuntime?: () => Promise<void>
  } = {},
) {
  const instanceId = options.instanceId ?? SPIED_INSTANCE
  const extraEvents = new ProviderRuntimeEventStream()
  let latestAdapter: MockProviderAdapter | null = null
  const state = {
    created: [] as { enabled: boolean; env: NodeJS.ProcessEnv }[],
    disposals: 0,
    driver: undefined as never,
    emitWarning: (sessionId: ReturnType<typeof parseSessionId>, runtimeEpoch: string) => {
      extraEvents.publish({
        createdAt: new Date().toISOString(),
        eventId: `spied-warning:${sessionId}`,
        payload: { message: 'busy' },
        provider: DEFAULT_PROVIDER_INSTANCES[0]!.driverKind,
        providerInstanceId: instanceId,
        runtimeEpoch,
        sessionId,
        type: 'runtime.warning',
      })
    },
    exitSession: async (sessionId: ReturnType<typeof parseSessionId>, runtimeEpoch: string) => {
      if (!latestAdapter) return
      await latestAdapter.stopRuntime({ sessionId })
      extraEvents.publish({
        createdAt: new Date().toISOString(),
        eventId: `spied-exit:${sessionId}`,
        payload: { exitKind: 'graceful', reason: 'stopped', recoverable: true },
        provider: DEFAULT_PROVIDER_INSTANCES[0]!.driverKind,
        providerBindingHandle: null,
        providerInstanceId: instanceId,
        runtimeEpoch,
        runtimeMode: DEFAULT_RUNTIME_MODE,
        sessionId,
        type: 'runtime.exited',
      })
    },
  }
  state.driver = {
    capabilities: { ...new MockProviderAdapter().capabilities, multiInstance: true },
    credentialPaths: () => [],
    create: async (input: {
      displayLabel: string
      enabled: boolean
      env: NodeJS.ProcessEnv
      providerInstanceId: ProviderInstanceId
    }) => {
      const adapter = new MockProviderAdapter({
        displayLabel: input.displayLabel,
        driverKind: DEFAULT_PROVIDER_INSTANCES[0]!.driverKind,
        enabled: input.enabled,
        env: input.env,
        providerInstanceId: input.providerInstanceId,
      })
      attachExtraEvents(adapter, extraEvents)
      if (options.emitExitOnStop) wrapEmitExitOnStop(adapter, extraEvents, instanceId)
      if (options.onStartRuntime) wrapStartRuntime(adapter, options.onStartRuntime)
      if (input.providerInstanceId === instanceId) {
        state.created.push({ enabled: input.enabled, env: input.env })
        latestAdapter = adapter
      }

      return {
        adapter,
        dispose: async () => {
          if (input.providerInstanceId === instanceId) state.disposals += 1
          await adapter.stopAll()
        },
      }
    },
    defaultConfig: () => ({}),
    displayName: 'Spied',
    driverKind: DEFAULT_PROVIDER_INSTANCES[0]!.driverKind,
    environment: () => [],
    parseConfig: () => ({}),
  } as never

  return state
}
