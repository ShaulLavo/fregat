import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { providerInstanceIdSchema, REDACTED_SETTINGS_VALUE } from '@workspace/contracts'
import * as v from 'valibot'
import { afterEach, describe, expect, it } from 'vitest'
import { VAPID_PRIVATE_KEY_REF } from '../secrets'
import { SettingsStore, type SettingsStoreOptions } from '../store'
import { settingsErrors } from '../structured-errors'
import { testSettingsOptions } from '../testing'

const INSTANCE_ID = v.parse(providerInstanceIdSchema, 'codex-work')
const VARIABLE_NAME = 'CODEX_TOKEN'
const OLD_SECRET = 'sk-old-single-file-secret'
const NEW_SECRET = 'sk-new-single-file-secret'
const roots: string[] = []
const stores: SettingsStore[] = []

async function tempRoot() {
  const root = await mkdtemp(path.join(tmpdir(), 'settings-single-file-fault-'))
  roots.push(root)

  return root
}

function files(root: string) {
  const directory = path.join(root, '.platform-test')
  return {
    directory,
    secrets: path.join(directory, 'secrets.json'),
    settings: path.join(directory, 'settings.json'),
  }
}

function createStore(root: string, overrides: Partial<SettingsStoreOptions> = {}) {
  const store = new SettingsStore({ ...testSettingsOptions(root), ...overrides })
  stores.push(store)

  return store
}

function declaredProviderDocument(fontSize: number) {
  return `${JSON.stringify(
    {
      'editor.fontSize': fontSize,
      'providers.instances': [
        {
          driverKind: 'codex',
          enabled: true,
          environment: [{ name: VARIABLE_NAME, value: '' }],
          providerInstanceId: INSTANCE_ID,
        },
      ],
    },
    null,
    2,
  )}\n`
}

async function seedSettingsAndSecret(root: string) {
  const store = new SettingsStore(testSettingsOptions(root))
  await store.writeRaw({
    baseRevision: '',
    target: 'user',
    text: declaredProviderDocument(18),
    writeId: 'seed-settings',
  })
  await store.writeProviderSecret({
    action: 'set',
    providerInstanceId: INSTANCE_ID,
    target: 'user',
    value: OLD_SECRET,
    variableName: VARIABLE_NAME,
  })
  store.close()
}

async function strayArtifacts(directory: string) {
  if (!existsSync(directory)) return []
  return (await readdir(directory)).filter(
    (name) => /\.(?:backup|stage|tmp)$/u.test(name) || name.includes('settings-transaction'),
  )
}

function spawnSecret(store: SettingsStore) {
  return store
    .providerInstancesForSpawnSync()
    .find((instance) => instance.providerInstanceId === INSTANCE_ID)
    ?.environment.find((variable) => variable.name === VARIABLE_NAME)?.value
}

function snapshotSecret(store: SettingsStore) {
  return store
    .snapshot()
    .values['providers.instances'].find((instance) => instance.providerInstanceId === INSTANCE_ID)
    ?.environment.find((variable) => variable.name === VARIABLE_NAME)?.value
}

afterEach(async () => {
  for (const store of stores.splice(0)) store.close()
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })))
})

describe('single-file atomic commit faults', () => {
  it('cleans stage and leaves old settings bytes intact on failure before raw rename', async () => {
    const root = await tempRoot()
    await seedSettingsAndSecret(root)
    const paths = files(root)
    const before = await readFile(paths.settings, 'utf8')
    const store = createStore(root, {
      writeHooks: {
        afterStage(context) {
          if (context.kind !== 'raw') return
          throw settingsErrors.WRITE_INVALID({ key: 'fault', reason: 'crash before raw rename' })
        },
      },
    })

    await expect(
      store.writeRaw({
        baseRevision: store.rawLayer('user').revision,
        target: 'user',
        text: declaredProviderDocument(29),
        writeId: 'raw-crash-before-rename',
      }),
    ).rejects.toThrow('crash before raw rename')
    store.close()

    expect(await readFile(paths.settings, 'utf8')).toBe(before)
    expect(await strayArtifacts(paths.directory)).toEqual([])
    const reopened = createStore(root)
    expect(reopened.snapshot().values['editor.fontSize']).toBe(18)
    expect(spawnSecret(reopened)).toBe(OLD_SECRET)
  })

  it('keeps committed settings bytes on crash immediately after rename', async () => {
    const root = await tempRoot()
    await seedSettingsAndSecret(root)
    const paths = files(root)
    await chmod(paths.settings, 0o640)
    const store = createStore(root, {
      writeHooks: {
        afterCommit(context) {
          if (context.kind !== 'semantic') return
          throw settingsErrors.WRITE_INVALID({
            key: 'fault',
            reason: 'crash after semantic rename',
          })
        },
      },
    })

    await expect(
      store.write({
        mutationId: 'semantic-crash-after-rename',
        operations: [{ key: 'editor.fontSize', kind: 'set', value: 27 }],
        target: 'user',
      }),
    ).rejects.toThrow('crash after semantic rename')
    store.close()

    expect((await stat(paths.settings)).mode & 0o777).toBe(0o640)
    expect(await strayArtifacts(paths.directory)).toEqual([])
    const reopened = createStore(root)
    expect(reopened.snapshot().values['editor.fontSize']).toBe(27)
    expect(spawnSecret(reopened)).toBe(OLD_SECRET)
  })

  it('cleans 0600 stage and keeps old secret on crash before secrets rename', async () => {
    const root = await tempRoot()
    await seedSettingsAndSecret(root)
    const paths = files(root)
    const beforeSecrets = await readFile(paths.secrets, 'utf8')
    let stageMode: number | null = null
    const store = createStore(root, {
      writeHooks: {
        async afterStage(context) {
          if (context.kind !== 'secret') return
          stageMode = (await stat(context.staged.temporary)).mode & 0o777
          throw settingsErrors.WRITE_INVALID({
            key: 'fault',
            reason: 'crash before secrets rename',
          })
        },
      },
    })

    await expect(
      store.writeProviderSecret({
        action: 'set',
        providerInstanceId: INSTANCE_ID,
        target: 'user',
        value: NEW_SECRET,
        variableName: VARIABLE_NAME,
      }),
    ).rejects.toThrow('crash before secrets rename')
    store.close()

    expect(stageMode).toBe(0o600)
    expect(await readFile(paths.secrets, 'utf8')).toBe(beforeSecrets)
    expect((await stat(paths.secrets)).mode & 0o777).toBe(0o600)
    expect(await strayArtifacts(paths.directory)).toEqual([])
    const reopened = createStore(root)
    expect(spawnSecret(reopened)).toBe(OLD_SECRET)
  })

  it('keeps committed secret bytes at 0600 on crash immediately after secrets rename', async () => {
    const root = await tempRoot()
    await seedSettingsAndSecret(root)
    const paths = files(root)
    const store = createStore(root, {
      writeHooks: {
        afterCommit(context) {
          if (context.kind !== 'secret') return
          throw settingsErrors.WRITE_INVALID({
            key: 'fault',
            reason: 'crash after secrets rename',
          })
        },
      },
    })

    await expect(
      store.writeProviderSecret({
        action: 'set',
        providerInstanceId: INSTANCE_ID,
        target: 'user',
        value: NEW_SECRET,
        variableName: VARIABLE_NAME,
      }),
    ).rejects.toThrow('crash after secrets rename')
    store.close()

    expect((await stat(paths.secrets)).mode & 0o777).toBe(0o600)
    expect(await strayArtifacts(paths.directory)).toEqual([])
    const reopened = createStore(root)
    expect(spawnSecret(reopened)).toBe(NEW_SECRET)
    expect(snapshotSecret(reopened)).toBe(REDACTED_SETTINGS_VALUE)
  })

  it('leaves a declared provider variable usable and retryable when the separate secret save fails', async () => {
    const root = await tempRoot()
    let failFirstSecret = true
    const store = createStore(root, {
      writeHooks: {
        afterStage(context) {
          if (context.kind !== 'secret' || !failFirstSecret) return
          failFirstSecret = false
          throw settingsErrors.WRITE_INVALID({ key: 'fault', reason: 'secret save interrupted' })
        },
      },
    })

    // Step 1: declare the provider variable in settings.json.
    await store.writeRaw({
      baseRevision: '',
      target: 'user',
      text: declaredProviderDocument(20),
      writeId: 'declare-provider-var',
    })
    const settingsRevisionAfterDeclare = store.rawLayer('user').revision

    // Step 2: separate secret save fails before rename.
    await expect(
      store.writeProviderSecret({
        action: 'set',
        providerInstanceId: INSTANCE_ID,
        target: 'user',
        value: NEW_SECRET,
        variableName: VARIABLE_NAME,
      }),
    ).rejects.toThrow('secret save interrupted')

    // Between the two saves: spawn sees the configured variable with an empty value,
    // and the redacted snapshot reports it unset so the UI can retry only the secret step.
    expect(spawnSecret(store)).toBe('')
    expect(snapshotSecret(store)).toBe('')
    expect(existsSync(files(root).secrets)).toBe(false)

    // Step 3: retry only the credential write.
    const retried = await store.writeProviderSecret({
      action: 'set',
      providerInstanceId: INSTANCE_ID,
      target: 'user',
      value: NEW_SECRET,
      variableName: VARIABLE_NAME,
    })

    expect(retried.changed).toBe(true)
    expect(store.rawLayer('user').revision).toBe(settingsRevisionAfterDeclare)
    expect(spawnSecret(store)).toBe(NEW_SECRET)
    expect(snapshotSecret(store)).toBe(REDACTED_SETTINGS_VALUE)
  })

  it('refreshes secrets once on an external writer and returns WRITE_CONTENDED on a second race', async () => {
    const root = await tempRoot()
    await seedSettingsAndSecret(root)
    const paths = files(root)

    // Single external edit between stage and rename: refreshes once and preserves both keys.
    const singleRaceAttempts: number[] = []
    const singleRaceStore = createStore(root, {
      writeHooks: {
        async afterStage(context) {
          if (context.kind !== 'secret') return
          singleRaceAttempts.push(context.attempt)
          if (context.attempt !== 1) return
          await writeFile(
            paths.secrets,
            `${JSON.stringify({ [VAPID_PRIVATE_KEY_REF]: 'external-vapid' }, null, 2)}\n`,
            { mode: 0o600 },
          )
        },
      },
    })

    const merged = await singleRaceStore.writeProviderSecret({
      action: 'set',
      providerInstanceId: INSTANCE_ID,
      target: 'user',
      value: NEW_SECRET,
      variableName: VARIABLE_NAME,
    })
    expect(singleRaceAttempts).toEqual([1, 2])
    expect(merged.changed).toBe(true)
    expect(await singleRaceStore.readSecret(VAPID_PRIVATE_KEY_REF)).toBe('external-vapid')
    expect(spawnSecret(singleRaceStore)).toBe(NEW_SECRET)

    // Continuous external writes exceed the bounded single refresh and return WRITE_CONTENDED.
    const contendedStore = createStore(root, {
      writeHooks: {
        async afterStage(context) {
          if (context.kind !== 'secret') return
          await writeFile(
            paths.secrets,
            `${JSON.stringify(
              {
                [VAPID_PRIVATE_KEY_REF]: `external-${context.attempt}`,
                [`provider.${INSTANCE_ID}.env.${VARIABLE_NAME}`]: NEW_SECRET,
              },
              null,
              2,
            )}\n`,
            { mode: 0o600 },
          )
        },
      },
    })

    await expect(
      contendedStore.writeProviderSecret({
        action: 'clear',
        providerInstanceId: INSTANCE_ID,
        target: 'user',
        variableName: VARIABLE_NAME,
      }),
    ).rejects.toMatchObject({
      attempts: 2,
      code: 'settings.WRITE_CONTENDED',
      internal: {
        attemptLimit: 2,
        reason: 'attempt-limit',
        lastRevisionMismatch: { source: 'secrets' },
      },
    })
    expect(await strayArtifacts(paths.directory)).toEqual([])
  })
})
