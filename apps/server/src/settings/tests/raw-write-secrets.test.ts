import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  providerDriverKindSchema,
  providerInstanceIdSchema,
  REDACTED_SETTINGS_VALUE,
  type SettingsEvent,
} from '@workspace/contracts'
import * as v from 'valibot'
import { afterEach, describe, expect, it } from 'vitest'
import { VAPID_PRIVATE_KEY_REF } from '../secrets'
import { SettingsStore, type SettingsStoreOptions } from '../store'

const stores: SettingsStore[] = []
const roots: string[] = []
let writeSequence = 0

const INSTANCE_ID = v.parse(providerInstanceIdSchema, 'codex-work')
const OTHER_INSTANCE_ID = v.parse(providerInstanceIdSchema, 'codex-other')
/** A sentinel, not a credential: what matters is only that it is non-empty. */
const TYPED_BY_HAND = 'value-typed-into-the-raw-editor'

async function createSettings(
  options: {
    layerReader?: SettingsStoreOptions['layerReader']
    policy?: Record<string, unknown>
    workspace?: boolean
    writeHooks?: SettingsStoreOptions['writeHooks']
  } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), 'settings-raw-'))
  roots.push(root)
  const store = new SettingsStore({
    layerReader: options.layerReader,
    policy: options.policy,
    userFilePath: path.join(root, 'settings.json'),
    watch: false,
    workspaceRoot: options.workspace ? path.join(root, 'repo') : null,
    writeHooks: options.writeHooks,
  })
  stores.push(store)

  return { root, store }
}

function instances(value: string, providerInstanceId: string = INSTANCE_ID) {
  return [
    {
      driverKind: 'codex',
      environment: [{ name: 'CODEX_TOKEN', value }],
      providerInstanceId,
    },
  ]
}

function documentWith(value: string, providerInstanceId: string = INSTANCE_ID) {
  return `${JSON.stringify({ 'providers.instances': instances(value, providerInstanceId) }, null, 2)}\n`
}

function writeRaw(store: SettingsStore, text: string, target: 'user' | 'workspace' = 'user') {
  writeSequence += 1
  return store.writeRaw({
    baseRevision: store.rawLayer(target).revision,
    target,
    text,
    writeId: `raw-secret-${writeSequence}`,
  })
}

function environmentValue(list: unknown): unknown {
  const first = Array.isArray(list) ? list[0] : undefined

  return first?.environment?.[0]?.value
}

afterEach(async () => {
  for (const store of stores.splice(0)) store.close()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('raw and semantic credential rejection', () => {
  it('refuses a literal credential in user raw settings and points to the credential control', async () => {
    const { root, store } = await createSettings()

    const error = await writeRaw(store, documentWith(TYPED_BY_HAND)).catch(
      (cause: unknown) => cause,
    )
    expect(error).toMatchObject({
      code: 'settings.CREDENTIAL_VALUE_NOT_ALLOWED',
      status: 400,
      fix: expect.stringContaining('Settings › Providers'),
    })
    expect(JSON.stringify(error)).not.toContain(TYPED_BY_HAND)
    expect(existsSync(path.join(root, 'settings.json'))).toBe(false)
    expect(existsSync(path.join(root, 'secrets.json'))).toBe(false)
  })

  it('refuses a literal credential in workspace raw settings without creating files', async () => {
    const { root, store } = await createSettings({ workspace: true })

    await expect(writeRaw(store, documentWith(TYPED_BY_HAND), 'workspace')).rejects.toMatchObject({
      code: 'settings.CREDENTIAL_VALUE_NOT_ALLOWED',
    })
    expect(store.rawLayer('workspace').text).toBe('')
    expect(existsSync(path.join(root, 'secrets.json'))).toBe(false)
  })

  it('refuses a submitted credential in a semantic provider seed', async () => {
    const { root, store } = await createSettings()

    await expect(
      store.write({
        mutationId: 'semantic-seed-secret',
        operations: [
          {
            createIfMissing: {
              driverKind: v.parse(providerDriverKindSchema, 'codex'),
              environment: [{ name: 'CODEX_TOKEN', value: TYPED_BY_HAND as '' }],
            },
            enabled: true,
            kind: 'provider.setEnabled',
            providerInstanceId: INSTANCE_ID,
          },
        ],
        target: 'user',
      }),
    ).rejects.toMatchObject({ code: 'settings.CREDENTIAL_VALUE_NOT_ALLOWED' })
    expect(existsSync(path.join(root, 'settings.json'))).toBe(false)
    expect(existsSync(path.join(root, 'secrets.json'))).toBe(false)
  })

  it('saves clean user and workspace raw documents verbatim without rewriting text', async () => {
    const { store } = await createSettings({ workspace: true })
    const userText = `{
  // kept verbatim
  "workbench.colorTheme": "light",
  "providers.instances": ${JSON.stringify(instances(''), null, 2)}
}
`
    await writeRaw(store, userText, 'user')
    expect(store.rawLayer('user').text).toBe(userText)

    await writeRaw(store, documentWith(''), 'workspace')
    expect(store.rawLayer('workspace').text).toContain('providers.instances')
    expect(store.snapshot().diagnostics.map((entry) => entry.kind)).toContain('scope-not-allowed')
  })

  it('stores nothing when the incoming document is malformed', async () => {
    const { root, store } = await createSettings()

    await expect(
      writeRaw(
        store,
        `{ "providers.instances": [{ "environment": [{ "name": "CODEX_TOKEN", "value": "${TYPED_BY_HAND}" }] }`,
      ),
    ).rejects.toMatchObject({ code: 'settings.FILE_MALFORMED' })
    expect(existsSync(path.join(root, 'secrets.json'))).toBe(false)
    expect(existsSync(path.join(root, 'settings.json'))).toBe(false)
  })

  it('keeps a key this build does not register', async () => {
    const { store } = await createSettings()

    await writeRaw(store, '{ "editor.fromANewerBuild": true }\n')

    expect(store.rawLayer('user').text).toContain('editor.fromANewerBuild')
    expect(store.snapshot().diagnostics.map((entry) => entry.id)).toContain(
      'editor.fromANewerBuild',
    )
  })
})

describe('dedicated provider secret mutations', () => {
  it('sets, replaces, and clears a declared variable while keeping settings.json redacted and unchanged', async () => {
    const { root, store } = await createSettings()
    const events: SettingsEvent[] = []
    store.onChange((event) => events.push(event))

    await writeRaw(store, documentWith(''))
    const rawBeforeSecret = store.rawLayer('user').text
    expect(environmentValue(store.snapshot().values['providers.instances'])).toBe('')
    expect(environmentValue(await store.providerInstancesForSpawn())).toBe('')

    const setResult = await store.writeProviderSecret({
      action: 'set',
      providerInstanceId: INSTANCE_ID,
      target: 'user',
      value: TYPED_BY_HAND,
      variableName: 'CODEX_TOKEN',
    })
    expect(setResult.changed).toBe(true)
    expect(setResult.changedSettingIds).toEqual(['providers.instances'])
    expect(events.at(-1)?.changedSettingIds).toEqual(['providers.instances'])
    expect(JSON.stringify(setResult.snapshot)).not.toContain(TYPED_BY_HAND)
    expect(environmentValue(setResult.snapshot.values['providers.instances'])).toBe(
      REDACTED_SETTINGS_VALUE,
    )
    expect(await readFile(path.join(root, 'settings.json'), 'utf8')).toBe(rawBeforeSecret)
    expect((await stat(path.join(root, 'secrets.json'))).mode & 0o777).toBe(0o600)
    expect(environmentValue(await store.providerInstancesForSpawn())).toBe(TYPED_BY_HAND)

    // Repeat set with identical value is an idempotent no-op.
    const repeatSet = await store.writeProviderSecret({
      action: 'set',
      providerInstanceId: INSTANCE_ID,
      target: 'user',
      value: TYPED_BY_HAND,
      variableName: 'CODEX_TOKEN',
    })
    expect(repeatSet.changed).toBe(false)
    expect(repeatSet.changedSettingIds).toEqual([])
    expect(events).toHaveLength(2)

    // Replace updates secrets.json and publishes redacted snapshot.
    const replaceResult = await store.writeProviderSecret({
      action: 'set',
      providerInstanceId: INSTANCE_ID,
      target: 'user',
      value: 'replacement-credential',
      variableName: 'CODEX_TOKEN',
    })
    expect(replaceResult.changed).toBe(true)
    expect(environmentValue(await store.providerInstancesForSpawn())).toBe('replacement-credential')

    // Blank and redacted raw round-trips both preserve the stored credential.
    await writeRaw(store, rawBeforeSecret)
    expect(environmentValue(await store.providerInstancesForSpawn())).toBe('replacement-credential')
    await writeRaw(store, documentWith(REDACTED_SETTINGS_VALUE))
    expect(environmentValue(await store.providerInstancesForSpawn())).toBe('replacement-credential')

    // Explicit clear removes the stored value and publishes an unset snapshot.
    const clearResult = await store.writeProviderSecret({
      action: 'clear',
      providerInstanceId: INSTANCE_ID,
      target: 'user',
      variableName: 'CODEX_TOKEN',
    })
    expect(clearResult.changed).toBe(true)
    expect(environmentValue(clearResult.snapshot.values['providers.instances'])).toBe('')
    expect(environmentValue(await store.providerInstancesForSpawn())).toBe('')

    // Repeat clear is an idempotent no-op.
    const repeatClear = await store.writeProviderSecret({
      action: 'clear',
      providerInstanceId: INSTANCE_ID,
      target: 'user',
      variableName: 'CODEX_TOKEN',
    })
    expect(repeatClear.changed).toBe(false)
    expect(repeatClear.changedSettingIds).toEqual([])
  })

  it('requires user scope, non-policy control, and a declared variable before setting', async () => {
    const { store } = await createSettings({ workspace: true })

    await expect(
      store.writeProviderSecret({
        action: 'set',
        providerInstanceId: INSTANCE_ID,
        target: 'workspace',
        value: TYPED_BY_HAND,
        variableName: 'CODEX_TOKEN',
      }),
    ).rejects.toMatchObject({ code: 'settings.SCOPE_NOT_ALLOWED' })

    await expect(
      store.writeProviderSecret({
        action: 'set',
        providerInstanceId: INSTANCE_ID,
        target: 'user',
        value: TYPED_BY_HAND,
        variableName: 'CODEX_TOKEN',
      }),
    ).rejects.toMatchObject({ code: 'settings.PROVIDER_SECRET_UNDECLARED' })

    const policyOwned = await createSettings({ policy: { 'providers.instances': [] } })
    await expect(
      policyOwned.store.writeProviderSecret({
        action: 'set',
        providerInstanceId: INSTANCE_ID,
        target: 'user',
        value: TYPED_BY_HAND,
        variableName: 'CODEX_TOKEN',
      }),
    ).rejects.toMatchObject({ code: 'settings.POLICY_CONTROLLED' })
  })

  it('stops exposing a removed variable immediately while keeping explicit clear separate', async () => {
    const { store } = await createSettings()
    await writeRaw(store, documentWith(''))
    await store.writeProviderSecret({
      action: 'set',
      providerInstanceId: INSTANCE_ID,
      target: 'user',
      value: TYPED_BY_HAND,
      variableName: 'CODEX_TOKEN',
    })

    // Removing the variable takes it out of spawn and display immediately.
    await writeRaw(
      store,
      `${JSON.stringify({ 'providers.instances': [{ driverKind: 'codex', environment: [], providerInstanceId: INSTANCE_ID }] })}\n`,
    )
    expect(store.snapshot().values['providers.instances'][0]?.environment).toEqual([])
    expect((await store.providerInstancesForSpawn())[0]?.environment).toEqual([])

    // A new provider ID has no binding; reusing the same identity keeps the binding until cleared.
    await writeRaw(store, documentWith('', OTHER_INSTANCE_ID))
    expect(environmentValue(await store.providerInstancesForSpawn())).toBe('')

    await writeRaw(store, documentWith('', INSTANCE_ID))
    expect(environmentValue(await store.providerInstancesForSpawn())).toBe(TYPED_BY_HAND)

    // Clearing works even after removing the variable again.
    await writeRaw(store, '{}\n')
    const cleared = await store.writeProviderSecret({
      action: 'clear',
      providerInstanceId: INSTANCE_ID,
      target: 'user',
      variableName: 'CODEX_TOKEN',
    })
    expect(cleared.changed).toBe(true)
    await writeRaw(store, documentWith('', INSTANCE_ID))
    expect(environmentValue(await store.providerInstancesForSpawn())).toBe('')
  })

  it('creates a server secret once and keeps it through provider secret writes', async () => {
    const { root, store } = await createSettings()
    let created = 0
    const create = () => {
      created += 1
      return `server-generated-${created}`
    }

    const [first, second] = await Promise.all([
      store.ensureSecret(VAPID_PRIVATE_KEY_REF, create),
      store.ensureSecret(VAPID_PRIVATE_KEY_REF, create),
    ])
    await writeRaw(store, documentWith(''))
    await store.writeProviderSecret({
      action: 'set',
      providerInstanceId: INSTANCE_ID,
      target: 'user',
      value: TYPED_BY_HAND,
      variableName: 'CODEX_TOKEN',
    })

    expect(created).toBe(1)
    expect(second).toBe(first)
    const secretsFile = path.join(root, 'secrets.json')
    expect(JSON.parse(await readFile(secretsFile, 'utf8'))).toMatchObject({
      [VAPID_PRIVATE_KEY_REF]: first,
    })
    expect((await stat(secretsFile)).mode & 0o777).toBe(0o600)
    expect(environmentValue(await store.providerInstancesForSpawn())).toBe(TYPED_BY_HAND)
    expect(JSON.stringify(store.snapshot())).not.toContain(first)
  })

  it('rejects credentials hidden in earlier duplicate JSONC properties and ambiguous duplicates without touching either file', async () => {
    const { root, store } = await createSettings()
    const settingsFile = path.join(root, 'settings.json')
    const secretsFile = path.join(root, 'secrets.json')
    const baseline = documentWith('')
    await writeRaw(store, baseline)
    await store.writeProviderSecret({
      action: 'set',
      providerInstanceId: INSTANCE_ID,
      target: 'user',
      value: 'sk-existing-secret',
      variableName: 'CODEX_TOKEN',
    })
    const secretsBefore = await readFile(secretsFile, 'utf8')

    const hiddenCredentialCases = [
      {
        label: 'earlier duplicate value key',
        secret: 'sk-dup-value-key',
        text: `{
          "providers.instances": [{
            "driverKind": "codex",
            "providerInstanceId": "${INSTANCE_ID}",
            "environment": [{ "name": "CODEX_TOKEN", "value": "sk-dup-value-key", "value": "" }]
          }]
        }\n`,
      },
      {
        label: 'earlier duplicate environment key',
        secret: 'sk-dup-env-array',
        text: `{
          "providers.instances": [{
            "driverKind": "codex",
            "providerInstanceId": "${INSTANCE_ID}",
            "environment": [{ "name": "CODEX_TOKEN", "value": "sk-dup-env-array" }],
            "environment": [{ "name": "CODEX_TOKEN", "value": "" }]
          }]
        }\n`,
      },
      {
        label: 'earlier duplicate providers.instances key',
        secret: 'sk-dup-root-key',
        text: `{
          "providers.instances": [{
            "driverKind": "codex",
            "providerInstanceId": "${INSTANCE_ID}",
            "environment": [{ "name": "CODEX_TOKEN", "value": "sk-dup-root-key" }]
          }],
          "providers.instances": []
        }\n`,
      },
      {
        label: 'non-string value object in environment entry',
        secret: 'sk-object-value',
        text: `{
          "providers.instances": [{
            "driverKind": "codex",
            "providerInstanceId": "${INSTANCE_ID}",
            "environment": [{ "name": "CODEX_TOKEN", "value": { "raw": "sk-object-value" } }]
          }]
        }\n`,
      },
    ]

    for (const testCase of hiddenCredentialCases) {
      const error = await writeRaw(store, testCase.text).catch((caught: unknown) => caught)
      expect(error, testCase.label).toMatchObject({
        code: 'settings.CREDENTIAL_VALUE_NOT_ALLOWED',
        status: 400,
      })
      expect(JSON.stringify(error), testCase.label).not.toContain(testCase.secret)
      expect(await readFile(settingsFile, 'utf8'), testCase.label).toBe(baseline)
      expect(await readFile(secretsFile, 'utf8'), testCase.label).toBe(secretsBefore)
    }

    const ambiguousDuplicates = [
      `{
        "providers.instances": [{
          "driverKind": "codex",
          "providerInstanceId": "${INSTANCE_ID}",
          "environment": [{ "name": "CODEX_TOKEN", "value": "", "value": "" }]
        }]
      }\n`,
      `{
        "providers.instances": [],
        "providers.instances": [{
          "driverKind": "codex",
          "providerInstanceId": "${INSTANCE_ID}",
          "environment": [{ "name": "CODEX_TOKEN", "value": "" }]
        }]
      }\n`,
    ]

    for (const text of ambiguousDuplicates) {
      await expect(writeRaw(store, text)).rejects.toMatchObject({
        code: 'settings.FILE_MALFORMED',
        status: 409,
      })
      expect(await readFile(settingsFile, 'utf8')).toBe(baseline)
      expect(await readFile(secretsFile, 'utf8')).toBe(secretsBefore)
    }
  })

  it('serializes credential saves with settings writes so a concurrent font change never regresses', async () => {
    let signalReadEntered: (() => void) | null = null
    const readEntered = new Promise<void>((resolve) => {
      signalReadEntered = resolve
    })
    let releaseDelayedRead: (() => void) | null = null
    let delayNextUserRead = false
    const { root, store } = await createSettings({
      layerReader: async (context, read) => {
        const result = await read()
        if (context.layer === 'user' && delayNextUserRead) {
          delayNextUserRead = false
          signalReadEntered?.()
          await new Promise<void>((resolve) => {
            releaseDelayedRead = resolve
          })
        }
        return result
      },
    })

    await writeRaw(
      store,
      `${JSON.stringify(
        { 'editor.fontSize': 20, 'providers.instances': instances('') },
        null,
        2,
      )}\n`,
    )

    const published: { readonly fontSize: number; readonly sequence: number }[] = []
    store.onChange((event) => {
      published.push({
        fontSize: event.snapshot.values['editor.fontSize'],
        sequence: event.snapshot.serverVersion.sequence,
      })
    })

    delayNextUserRead = true
    const secretWrite = store.writeProviderSecret({
      action: 'set',
      providerInstanceId: INSTANCE_ID,
      target: 'user',
      value: TYPED_BY_HAND,
      variableName: 'CODEX_TOKEN',
    })
    await readEntered

    const fontWrite = store.write({
      mutationId: 'font-20-to-24',
      operations: [{ key: 'editor.fontSize', kind: 'set', value: 24 }],
      target: 'user',
    })

    expect(releaseDelayedRead).not.toBeNull()
    releaseDelayedRead!()

    await Promise.all([secretWrite, fontWrite])

    expect(published.length).toBeGreaterThanOrEqual(2)
    for (let index = 1; index < published.length; index += 1) {
      expect(published[index].sequence).toBeGreaterThan(published[index - 1].sequence)
      expect(published[index].fontSize).toBeGreaterThanOrEqual(published[index - 1].fontSize)
    }
    expect(published.at(-1)?.fontSize).toBe(24)
    expect(store.snapshot().values['editor.fontSize']).toBe(24)
    expect(environmentValue(store.snapshot().values['providers.instances'])).toBe(
      REDACTED_SETTINGS_VALUE,
    )
    expect(JSON.parse(await readFile(path.join(root, 'settings.json'), 'utf8'))).toMatchObject({
      'editor.fontSize': 24,
    })
    expect(environmentValue(await store.providerInstancesForSpawn())).toBe(TYPED_BY_HAND)
  })

  it('rechecks variable declaration at the secret commit boundary when an external edit removes it', async () => {
    let settingsFile = ''
    const { root, store } = await createSettings({
      writeHooks: {
        async afterStage(context) {
          if (context.kind !== 'secret') return
          await writeFile(
            settingsFile,
            `${JSON.stringify(
              {
                'providers.instances': [
                  { driverKind: 'codex', environment: [], providerInstanceId: INSTANCE_ID },
                ],
              },
              null,
              2,
            )}\n`,
            'utf8',
          )
        },
      },
    })
    settingsFile = path.join(root, 'settings.json')
    const secretsFile = path.join(root, 'secrets.json')
    await writeRaw(store, documentWith(''))

    await expect(
      store.writeProviderSecret({
        action: 'set',
        providerInstanceId: INSTANCE_ID,
        target: 'user',
        value: TYPED_BY_HAND,
        variableName: 'CODEX_TOKEN',
      }),
    ).rejects.toMatchObject({ code: 'settings.PROVIDER_SECRET_UNDECLARED', status: 400 })

    expect(existsSync(secretsFile)).toBe(false)
    expect(store.snapshot().values['providers.instances'][0]?.environment).toEqual([])
  })

  it('orders concurrent variable removal and credential set without leaving an orphaned secret', async () => {
    let signalRemovalEntered: (() => void) | null = null
    const removalEntered = new Promise<void>((resolve) => {
      signalRemovalEntered = resolve
    })
    let releaseRemovalRead: (() => void) | null = null
    let delayRemovalRead = false
    const { root, store } = await createSettings({
      layerReader: async (context, read) => {
        const result = await read()
        if (context.layer === 'user' && delayRemovalRead) {
          delayRemovalRead = false
          signalRemovalEntered?.()
          await new Promise<void>((resolve) => {
            releaseRemovalRead = resolve
          })
        }
        return result
      },
    })
    const secretsFile = path.join(root, 'secrets.json')
    await writeRaw(store, documentWith(''))

    delayRemovalRead = true
    const removeVar = writeRaw(
      store,
      `${JSON.stringify(
        {
          'providers.instances': [
            { driverKind: 'codex', environment: [], providerInstanceId: INSTANCE_ID },
          ],
        },
        null,
        2,
      )}\n`,
    )
    await removalEntered

    const setSecret = store.writeProviderSecret({
      action: 'set',
      providerInstanceId: INSTANCE_ID,
      target: 'user',
      value: TYPED_BY_HAND,
      variableName: 'CODEX_TOKEN',
    })

    expect(releaseRemovalRead).not.toBeNull()
    releaseRemovalRead!()

    await removeVar
    await expect(setSecret).rejects.toMatchObject({
      code: 'settings.PROVIDER_SECRET_UNDECLARED',
      status: 400,
    })
    expect(existsSync(secretsFile)).toBe(false)
    expect(store.snapshot().values['providers.instances'][0]?.environment).toEqual([])
  })
})
