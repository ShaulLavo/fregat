import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { settingsPaths } from '../paths'
import { SettingsStore } from '../store'
import { testSettingsOptions } from '../testing'
import {
  activeSettingsWriteCoordinatorCount,
  withSettingsWriteCoordinator,
} from '../write-coordinator'

const roots: string[] = []
const stores: SettingsStore[] = []

async function tempRoot() {
  const root = await mkdtemp(path.join(tmpdir(), 'settings-prune-lifecycle-'))
  roots.push(root)
  return root
}

afterEach(async () => {
  for (const store of stores.splice(0)) store.close()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('explicit application settings cleanup', () => {
  it('keeps construction read-only and invalidates a cached snapshot only after explicit cleanup', async () => {
    const root = await tempRoot()
    const options = testSettingsOptions(root)
    const paths = settingsPaths(options)
    const text = '{ "editor.fontSize": 18, "obsolete": true }\n'
    await mkdir(path.dirname(paths.user), { recursive: true })
    await writeFile(paths.user, text)
    const store = new SettingsStore(options)
    store.start()
    stores.push(store)
    const before = store.snapshot()
    expect(await readFile(paths.user, 'utf8')).toBe(text)
    expect(store.rawLayer('user').text).toBe(text)

    store.pruneUnknownUserSettingsSync()
    expect(store.snapshot()).not.toBe(before)
    expect(store.snapshot().values['editor.fontSize']).toBe(18)
    expect(await readFile(paths.user, 'utf8')).toBe('{ "editor.fontSize": 18 }\n')
    expect(store.snapshotForClient().diagnostics).toContainEqual(
      expect.objectContaining({ kind: 'removed-key', id: 'obsolete' }),
    )
    expect(
      store.snapshotForClient().diagnostics.some((diagnostic) => diagnostic.kind === 'removed-key'),
    ).toBe(false)
  })

  it('leaves settings untouched when secret initialization refuses application startup', async () => {
    const root = await tempRoot()
    const options = testSettingsOptions(root)
    const paths = settingsPaths(options)
    const text = '{ "editor.fontSize": 18, "obsolete": true }\n'
    await mkdir(path.dirname(paths.user), { recursive: true })
    await writeFile(paths.user, text)
    await mkdir(paths.secrets)
    expect(() => new SettingsStore(options)).toThrowError(
      expect.objectContaining({ code: 'settings.SECRETS_UNREADABLE' }),
    )
    expect(await readFile(paths.user, 'utf8')).toBe(text)
  })

  it('prunes user settings independently while the secrets file coordinator is held', async () => {
    const root = await tempRoot()
    const options = testSettingsOptions(root)
    const paths = settingsPaths(options)
    const text = '{ "editor.fontSize": 18, "obsolete": true }\n'
    await mkdir(path.dirname(paths.user), { recursive: true })
    await writeFile(paths.user, text)
    const store = new SettingsStore(options)
    store.start()
    stores.push(store)
    let ready = () => {}
    const admitted = new Promise<void>((resolve) => {
      ready = resolve
    })
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const owner = withSettingsWriteCoordinator(paths.secrets, async () => {
      ready()
      await held
    })
    await admitted
    try {
      store.pruneUnknownUserSettingsSync()
      expect(await readFile(paths.user, 'utf8')).toBe('{ "editor.fontSize": 18 }\n')
      expect(store.snapshotForClient().diagnostics).toContainEqual(
        expect.objectContaining({ kind: 'removed-key', id: 'obsolete' }),
      )
    } finally {
      release()
      await owner
    }
    expect(activeSettingsWriteCoordinatorCount()).toBe(0)
  })

  it('keeps external watcher reloads read-only until pruning is enabled, then prunes later edits', async () => {
    const root = await tempRoot()
    const options = testSettingsOptions(root, { watch: true })
    const paths = settingsPaths(options)
    await mkdir(path.dirname(paths.user), { recursive: true })
    await writeFile(paths.user, '{ "editor.fontSize": 18 }\n')
    const store = new SettingsStore(options)
    store.start()
    stores.push(store)

    const beforePruneEnabled = '{ "editor.fontSize": 19, "obsolete": true }\n'
    await writeFile(paths.user, beforePruneEnabled)
    await expect.poll(() => store.snapshot().values['editor.fontSize']).toBe(19)
    expect(await readFile(paths.user, 'utf8')).toBe(beforePruneEnabled)

    store.pruneUnknownUserSettingsSync()
    expect(store.rawLayer('user').text).not.toContain('obsolete')
    expect(store.snapshotForClient().diagnostics).toContainEqual(
      expect.objectContaining({ kind: 'removed-key', id: 'obsolete' }),
    )

    await writeFile(paths.user, '{ "editor.fontSize": 20, "obsolete": true }\n')
    await expect.poll(() => store.snapshot().values['editor.fontSize']).toBe(20)
    expect(store.rawLayer('user').text).not.toContain('obsolete')
    expect(store.snapshotForClient().diagnostics).toContainEqual(
      expect.objectContaining({ kind: 'removed-key', id: 'obsolete' }),
    )
  })
})
