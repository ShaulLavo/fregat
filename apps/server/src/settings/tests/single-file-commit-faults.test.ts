import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { providerInstanceIdSchema, REDACTED_SETTINGS_VALUE } from '@workspace/contracts'
import * as v from 'valibot'
import { afterEach, describe, expect, it } from 'vitest'
import { providerEnvSecretRef, VAPID_PRIVATE_KEY_REF } from '../secrets'
import { SettingsStore, type SettingsStoreOptions } from '../store'
import { settingsErrors } from '../structured-errors'
import { testSettingsOptions } from '../testing'

const INSTANCE_ID = v.parse(providerInstanceIdSchema, 'codex-work')
const VARIABLE_NAME = 'CODEX_TOKEN'
const PROVIDER_SECRET_REF = providerEnvSecretRef(INSTANCE_ID, VARIABLE_NAME)
const OLD_SECRET = 'sk-old-single-file-secret'
const NEW_SECRET = 'sk-new-single-file-secret'
const EXTERNAL_SECRET = 'sk-external-same-binding-secret'
const SETTINGS_STORE_MODULE = path.resolve(import.meta.dirname, '../store.ts')
const SETTINGS_TESTING_MODULE = path.resolve(import.meta.dirname, '../testing.ts')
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

  it('preserves disjoint external secret edits on one refresh and rejects a second disjoint race', async () => {
    const root = await tempRoot()
    await seedSettingsAndSecret(root)
    const paths = files(root)

    // Single disjoint external edit between stage and rename keeps the target binding unchanged.
    const singleRaceAttempts: number[] = []
    const singleRaceStore = createStore(root, {
      writeHooks: {
        async afterStage(context) {
          if (context.kind !== 'secret') return
          singleRaceAttempts.push(context.attempt)
          if (context.attempt !== 1) return
          await writeFile(
            paths.secrets,
            `${JSON.stringify(
              {
                [VAPID_PRIVATE_KEY_REF]: 'external-vapid',
                [PROVIDER_SECRET_REF]: OLD_SECRET,
              },
              null,
              2,
            )}\n`,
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

    // Continuous disjoint external writes exceed the bounded single refresh and return WRITE_CONTENDED.
    const contendedStore = createStore(root, {
      writeHooks: {
        async afterStage(context) {
          if (context.kind !== 'secret') return
          await writeFile(
            paths.secrets,
            `${JSON.stringify(
              {
                [VAPID_PRIVATE_KEY_REF]: `external-${context.attempt}`,
                [PROVIDER_SECRET_REF]: NEW_SECRET,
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

  it('conflicts when an external writer changes the same secret binding during set or clear', async () => {
    const root = await tempRoot()
    await seedSettingsAndSecret(root)
    const paths = files(root)

    // Same-binding external rotation during set must conflict rather than overwrite.
    const setConflictStore = createStore(root, {
      writeHooks: {
        async afterStage(context) {
          if (context.kind !== 'secret' || context.attempt !== 1) return
          await writeFile(
            paths.secrets,
            `${JSON.stringify(
              {
                [VAPID_PRIVATE_KEY_REF]: 'external-vapid',
                [PROVIDER_SECRET_REF]: EXTERNAL_SECRET,
              },
              null,
              2,
            )}\n`,
            { mode: 0o600 },
          )
        },
      },
    })

    const setError = await setConflictStore
      .writeProviderSecret({
        action: 'set',
        providerInstanceId: INSTANCE_ID,
        target: 'user',
        value: NEW_SECRET,
        variableName: VARIABLE_NAME,
      })
      .catch((caught: unknown) => caught)

    expect(setError).toMatchObject({
      attempts: 1,
      code: 'settings.WRITE_CONTENDED',
      internal: {
        reason: 'secret-binding-conflict',
        lastRevisionMismatch: { source: 'secrets' },
      },
    })
    expect(JSON.stringify(setError)).not.toContain(EXTERNAL_SECRET)
    expect(JSON.stringify(setError)).not.toContain(NEW_SECRET)
    expect(spawnSecret(setConflictStore)).toBe(EXTERNAL_SECRET)

    // Same-binding external rotation during clear must conflict and leave the new value intact.
    const clearConflictStore = createStore(root, {
      writeHooks: {
        async afterStage(context) {
          if (context.kind !== 'secret' || context.attempt !== 1) return
          await writeFile(
            paths.secrets,
            `${JSON.stringify(
              {
                [VAPID_PRIVATE_KEY_REF]: 'external-vapid',
                [PROVIDER_SECRET_REF]: NEW_SECRET,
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
      clearConflictStore.writeProviderSecret({
        action: 'clear',
        providerInstanceId: INSTANCE_ID,
        target: 'user',
        variableName: VARIABLE_NAME,
      }),
    ).rejects.toMatchObject({
      attempts: 1,
      code: 'settings.WRITE_CONTENDED',
      internal: { reason: 'secret-binding-conflict' },
    })
    expect(spawnSecret(clearConflictStore)).toBe(NEW_SECRET)
  })

  it('stays idempotent when an external writer already reached the requested secret value', async () => {
    const root = await tempRoot()
    await seedSettingsAndSecret(root)
    const paths = files(root)

    const setMatchStore = createStore(root, {
      writeHooks: {
        async afterStage(context) {
          if (context.kind !== 'secret' || context.attempt !== 1) return
          await writeFile(
            paths.secrets,
            `${JSON.stringify(
              {
                [VAPID_PRIVATE_KEY_REF]: 'external-vapid',
                [PROVIDER_SECRET_REF]: NEW_SECRET,
              },
              null,
              2,
            )}\n`,
            { mode: 0o600 },
          )
        },
      },
    })

    const matchedSet = await setMatchStore.writeProviderSecret({
      action: 'set',
      providerInstanceId: INSTANCE_ID,
      target: 'user',
      value: NEW_SECRET,
      variableName: VARIABLE_NAME,
    })
    expect(matchedSet.changed).toBe(false)
    expect(await setMatchStore.readSecret(VAPID_PRIVATE_KEY_REF)).toBe('external-vapid')
    expect(spawnSecret(setMatchStore)).toBe(NEW_SECRET)
    expect(snapshotSecret(setMatchStore)).toBe(REDACTED_SETTINGS_VALUE)

    const clearMatchStore = createStore(root, {
      writeHooks: {
        async afterStage(context) {
          if (context.kind !== 'secret' || context.attempt !== 1) return
          await writeFile(
            paths.secrets,
            `${JSON.stringify({ [VAPID_PRIVATE_KEY_REF]: 'external-vapid' }, null, 2)}\n`,
            { mode: 0o600 },
          )
        },
      },
    })

    const matchedClear = await clearMatchStore.writeProviderSecret({
      action: 'clear',
      providerInstanceId: INSTANCE_ID,
      target: 'user',
      variableName: VARIABLE_NAME,
    })
    expect(matchedClear.changed).toBe(false)
    expect(await clearMatchStore.readSecret(VAPID_PRIVATE_KEY_REF)).toBe('external-vapid')
    expect(spawnSecret(clearMatchStore)).toBe('')
    expect(snapshotSecret(clearMatchStore)).toBe('')
  })

  it('recovers ensureSecret after a pre-rename fault without touching provider secrets', async () => {
    const root = await tempRoot()
    await seedSettingsAndSecret(root)
    const paths = files(root)
    let failOnce = true
    const store = createStore(root, {
      writeHooks: {
        afterStage(context) {
          if (context.kind !== 'secret' || context.id !== VAPID_PRIVATE_KEY_REF || !failOnce) return
          failOnce = false
          throw settingsErrors.WRITE_INVALID({ key: 'fault', reason: 'vapid stage interrupted' })
        },
      },
    })

    await expect(
      store.ensureSecret(VAPID_PRIVATE_KEY_REF, () => 'generated-vapid-key'),
    ).rejects.toThrow('vapid stage interrupted')
    expect(await store.readSecret(VAPID_PRIVATE_KEY_REF)).toBeNull()
    expect(spawnSecret(store)).toBe(OLD_SECRET)
    expect(await strayArtifacts(paths.directory)).toEqual([])

    const ensured = await store.ensureSecret(VAPID_PRIVATE_KEY_REF, () => 'generated-vapid-key')
    expect(ensured).toBe('generated-vapid-key')
    expect((await stat(paths.secrets)).mode & 0o777).toBe(0o600)
    expect(spawnSecret(store)).toBe(OLD_SECRET)
  })

  it('survives abrupt SIGKILL termination between and across single-file boundaries and reopens cleanly', async () => {
    const betweenRoot = await tempRoot()
    const betweenPaths = files(betweenRoot)
    const betweenExit = await runAbruptChild(betweenRoot, 'kill-between-settings-and-secret')
    expect(betweenExit).not.toBe(0)
    const reopenedBetween = createStore(betweenRoot)
    expect(reopenedBetween.snapshot().values['editor.fontSize']).toBe(20)
    expect(spawnSecret(reopenedBetween)).toBe('')
    expect(snapshotSecret(reopenedBetween)).toBe('')
    expect(existsSync(betweenPaths.secrets)).toBe(false)
    const finishedBetween = await reopenedBetween.writeProviderSecret({
      action: 'set',
      providerInstanceId: INSTANCE_ID,
      target: 'user',
      value: NEW_SECRET,
      variableName: VARIABLE_NAME,
    })
    expect(finishedBetween.changed).toBe(true)
    expect(spawnSecret(reopenedBetween)).toBe(NEW_SECRET)
    expect((await stat(betweenPaths.secrets)).mode & 0o777).toBe(0o600)

    const preRenameRoot = await tempRoot()
    await seedSettingsAndSecret(preRenameRoot)
    const preRenamePaths = files(preRenameRoot)

    const preRenameExit = await runAbruptChild(preRenameRoot, 'kill-before-secret-rename')
    expect(preRenameExit).not.toBe(0)
    const reopenedBefore = createStore(preRenameRoot)
    expect(reopenedBefore.snapshot().values['editor.fontSize']).toBe(18)
    expect(spawnSecret(reopenedBefore)).toBe(OLD_SECRET)
    // Retrying only the credential write succeeds after an abrupt crash with no journal.
    const retried = await reopenedBefore.writeProviderSecret({
      action: 'set',
      providerInstanceId: INSTANCE_ID,
      target: 'user',
      value: NEW_SECRET,
      variableName: VARIABLE_NAME,
    })
    expect(retried.changed).toBe(true)
    expect(spawnSecret(reopenedBefore)).toBe(NEW_SECRET)
    expect((await stat(preRenamePaths.secrets)).mode & 0o777).toBe(0o600)

    const postRenameRoot = await tempRoot()
    await seedSettingsAndSecret(postRenameRoot)
    const postRenamePaths = files(postRenameRoot)

    const postRenameExit = await runAbruptChild(postRenameRoot, 'kill-after-secret-rename')
    expect(postRenameExit).not.toBe(0)
    const reopenedAfter = createStore(postRenameRoot)
    expect(spawnSecret(reopenedAfter)).toBe(NEW_SECRET)
    expect(snapshotSecret(reopenedAfter)).toBe(REDACTED_SETTINGS_VALUE)
    expect((await stat(postRenamePaths.secrets)).mode & 0o777).toBe(0o600)
  }, 30_000)
})

async function runAbruptChild(
  root: string,
  mode:
    | 'kill-between-settings-and-secret'
    | 'kill-before-secret-rename'
    | 'kill-after-secret-rename',
): Promise<number> {
  const script = `
    import { SettingsStore } from ${JSON.stringify(SETTINGS_STORE_MODULE)};
    import { testSettingsOptions } from ${JSON.stringify(SETTINGS_TESTING_MODULE)};
    const store = new SettingsStore({
      ...testSettingsOptions(${JSON.stringify(root)}),
      writeHooks: {
        afterStage(context) {
          if (${JSON.stringify(mode)} === 'kill-before-secret-rename' && context.kind === 'secret') {
            process.kill(process.pid, 'SIGKILL');
          }
        },
        afterCommit(context) {
          if (${JSON.stringify(mode)} === 'kill-between-settings-and-secret' && context.kind === 'raw') {
            process.kill(process.pid, 'SIGKILL');
          }
          if (${JSON.stringify(mode)} === 'kill-after-secret-rename' && context.kind === 'secret') {
            process.kill(process.pid, 'SIGKILL');
          }
        },
      },
    });
    if (${JSON.stringify(mode)} === 'kill-between-settings-and-secret') {
      await store.writeRaw({
        baseRevision: '',
        target: 'user',
        text: ${JSON.stringify(declaredProviderDocument(20))},
        writeId: 'child-declare-var',
      });
    }
    await store.writeProviderSecret({
      action: 'set',
      providerInstanceId: ${JSON.stringify(INSTANCE_ID)},
      target: 'user',
      value: ${JSON.stringify(NEW_SECRET)},
      variableName: ${JSON.stringify(VARIABLE_NAME)},
    });
  `
  const proc = Bun.spawn([process.execPath, '-e', script], {
    stderr: 'pipe',
    stdout: 'pipe',
  })
  return proc.exited
}
