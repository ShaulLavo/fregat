import { DEFAULT_SETTING_VALUES } from '@workspace/contracts'
import { resetBootAppearance, writeBootMirror } from '@/lib/application/settings-boot-mirror'
import * as themeRegistration from '@workspace/client-core/themes/registration'
import { loadCodeThemePreview } from '@/lib/appearance/code-theme/state/preview'
import { afterEach, beforeEach, vi } from 'vitest'

import { expect, test } from '../../../../../test/fixtures'
import {
  activeEditorThemeUsesShiki,
  activeShikiThemeId,
  clearEditorThemePreview,
  getActiveEditorColorMode,
  getCommittedEditorThemeId,
  getLoadedVscodeThemeRegistration,
  getResolvedShikiThemeContentHash,
  getSelectedEditorThemeId,
  loadEditorThemeForSelection,
  preloadVscodeThemeRegistrations,
  previewEditorTheme,
  resolveEditorShikiThemeRegistration,
  resetEditorColorThemeStore,
  setActiveEditorColorMode,
  syncEditorThemeSelection,
  subscribeActiveShikiTheme,
  subscribeEditorColorTheme,
} from '@/features/editor/state/color-theme-store'

const BOOT_MIRROR_KEY = 'platform.settings-boot-mirror.v1'

// Non-appearance preferences keep their storage boundary in the node project.
const STORE = new Map<string, string>()

function memoryLocalStorage(): Storage {
  return {
    get length() {
      return STORE.size
    },
    clear: () => STORE.clear(),
    getItem: (key: string) => STORE.get(key) ?? null,
    key: (index: number) => Array.from(STORE.keys())[index] ?? null,
    removeItem: (key: string) => void STORE.delete(key),
    setItem: (key: string, value: string) => void STORE.set(key, value),
  }
}

beforeEach(() => {
  resetBootAppearance()
  STORE.clear()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: memoryLocalStorage(),
  })
  resetEditorColorThemeStore()
})

afterEach(() => {
  resetBootAppearance()
  STORE.clear()
  resetEditorColorThemeStore()
  delete (globalThis as { localStorage?: Storage }).localStorage
})

test('defaults to dark-plus and light-plus per color mode', () => {
  expect(getSelectedEditorThemeId('dark')).toBe('dark-plus')
  expect(getSelectedEditorThemeId('light')).toBe('light-plus')
})

test('keeps each color mode’s selection independent', () => {
  syncEditorThemeSelection('dark', 'monokai')
  syncEditorThemeSelection('light', 'github-light')

  expect(getSelectedEditorThemeId('dark')).toBe('monokai')
  expect(getSelectedEditorThemeId('light')).toBe('github-light')
})

test('ignores theme ids that are in neither catalog', () => {
  syncEditorThemeSelection('dark', 'not-a-real-theme')

  expect(getSelectedEditorThemeId('dark')).toBe('dark-plus')
})

test('reads native and imported selections from confirmed appearance memory', () => {
  writeBootMirror({
    ...DEFAULT_SETTING_VALUES,
    'editor.codeTheme.dark': 'tree-sitter-dark',
    'editor.codeTheme.light': 'github-light',
  })
  resetEditorColorThemeStore()

  expect(getSelectedEditorThemeId('dark')).toBe('tree-sitter-dark')
  expect(getSelectedEditorThemeId('light')).toBe('github-light')
})

test('falls back for unavailable or wrong-mode confirmed code themes', () => {
  writeBootMirror({
    ...DEFAULT_SETTING_VALUES,
    'editor.codeTheme.dark': 'garbage',
    'editor.codeTheme.light': 'monokai',
  })
  resetEditorColorThemeStore()

  expect(getSelectedEditorThemeId('dark')).toBe('dark-plus')
  expect(getSelectedEditorThemeId('light')).toBe('light-plus')
})

test('theme synchronization and previews never write the confirmed settings mirror', () => {
  const before = localStorage.getItem(BOOT_MIRROR_KEY)
  syncEditorThemeSelection('dark', 'monokai')
  previewEditorTheme('dark', 'dracula')
  clearEditorThemePreview()

  expect(localStorage.getItem(BOOT_MIRROR_KEY)).toBe(before)
})

test('unchanged settings and changes in another mode preserve the active preview', () => {
  previewEditorTheme('dark', 'monokai')
  syncEditorThemeSelection('dark', 'dark-plus')
  syncEditorThemeSelection('light', 'github-light')

  expect(getSelectedEditorThemeId('dark')).toBe('monokai')
  expect(getCommittedEditorThemeId('dark')).toBe('dark-plus')
})

test('notifies subscribers when a selection changes', () => {
  const listener = vi.fn()
  const unsubscribe = subscribeEditorColorTheme(listener)

  syncEditorThemeSelection('dark', 'monokai')
  expect(listener).toHaveBeenCalledTimes(1)

  syncEditorThemeSelection('dark', 'monokai')
  expect(listener).toHaveBeenCalledTimes(1)

  unsubscribe()
  syncEditorThemeSelection('dark', 'nord')
  expect(listener).toHaveBeenCalledTimes(1)
})

test('notifies subscribers when the active color mode changes', () => {
  const listener = vi.fn()
  subscribeEditorColorTheme(listener)

  expect(getActiveEditorColorMode()).toBe('dark')
  setActiveEditorColorMode('light')
  expect(getActiveEditorColorMode()).toBe('light')
  expect(listener).toHaveBeenCalledTimes(1)

  setActiveEditorColorMode('light')
  expect(listener).toHaveBeenCalledTimes(1)
})

test('loads the selected theme registration and derived editor theme', async () => {
  syncEditorThemeSelection('dark', 'monokai')

  const loaded = await loadEditorThemeForSelection('dark')

  expect(loaded.definition?.id).toBe('monokai')
  expect(loaded.registration?.name).toBe('monokai')
  expect(loaded.resolvedThemeId).toBe('monokai')
  expect(loaded.editorTheme.backgroundColor).toBeTruthy()
  expect(loaded.editorTheme.foregroundColor).toBeTruthy()
})

test('serves the built-in themes from their inline palette, with no shiki backing', async () => {
  syncEditorThemeSelection('dark', 'tree-sitter-dark')

  const loaded = await loadEditorThemeForSelection('dark')

  // No VSCode definition and no registration: nothing to hand the shiki worker,
  // which is the point — these colors are for tree-sitter's captures.
  expect(loaded.definition).toBeNull()
  expect(loaded.registration).toBeNull()
  expect(loaded.resolvedThemeId).toBe('tree-sitter-dark')
  expect(loaded.editorTheme.syntax?.keyword).toBe('#6ee7b7')
})

test('a built-in selection takes the shiki highlighter off the active color mode', () => {
  expect(activeEditorThemeUsesShiki()).toBe(true)

  syncEditorThemeSelection('dark', 'tree-sitter-dark')
  expect(activeEditorThemeUsesShiki()).toBe(false)
  // The resolver still has to name a theme shiki can load, for the window
  // between the selection landing and the provider being deregistered.
  expect(activeShikiThemeId()).toBe('dark-plus')

  // Light keeps its own selection, so switching mode brings shiki back.
  setActiveEditorColorMode('light')
  expect(activeEditorThemeUsesShiki()).toBe(true)
  expect(activeShikiThemeId()).toBe('light-plus')
})

test('hover-previewing a built-in theme turns shiki off without persisting', () => {
  previewEditorTheme('dark', 'tree-sitter-dark')

  expect(activeEditorThemeUsesShiki()).toBe(false)
  expect(getCommittedEditorThemeId('dark')).toBe('dark-plus')

  clearEditorThemePreview()

  expect(activeEditorThemeUsesShiki()).toBe(true)
})

test('memoizes loaded themes by id', async () => {
  const first = await loadEditorThemeForSelection('dark')
  const second = await loadEditorThemeForSelection('dark')

  expect(first).toBe(second)
})

test('a hover-preview overlays the selection without persisting', () => {
  syncEditorThemeSelection('dark', 'monokai')

  previewEditorTheme('dark', 'dracula')

  expect(getSelectedEditorThemeId('dark')).toBe('dracula')
  // The committed id stays on the persisted selection — the palette badge and
  // any "what did the user actually pick" reader use this, not the live preview.
  expect(getCommittedEditorThemeId('dark')).toBe('monokai')

  clearEditorThemePreview()

  expect(getSelectedEditorThemeId('dark')).toBe('monokai')
})

test('active Shiki subscribers ignore an inactive color-mode selection', () => {
  const listener = vi.fn()
  subscribeActiveShikiTheme(listener)

  syncEditorThemeSelection('light', 'github-light')

  expect(listener).not.toHaveBeenCalled()
})

test('committing the effective preview theme does not reload Shiki', async () => {
  syncEditorThemeSelection('dark', 'monokai')
  await loadEditorThemeForSelection('dark')
  previewEditorTheme('dark', 'dracula')
  await loadEditorThemeForSelection('dark')

  const listener = vi.fn()
  subscribeActiveShikiTheme(listener)

  syncEditorThemeSelection('dark', 'dracula')

  expect(listener).not.toHaveBeenCalled()
})

test('resolved Shiki content hashes are stable and distinguish loaded content', async () => {
  const nameOnlyHash = getResolvedShikiThemeContentHash('dark-plus')
  await loadEditorThemeForSelection('dark')
  const loadedHash = getResolvedShikiThemeContentHash('dark-plus')

  expect(nameOnlyHash).toMatch(/^[0-9a-f]{8}$/)
  expect(loadedHash).toMatch(/^[0-9a-f]{8}$/)
  expect(loadedHash).not.toBe(nameOnlyHash)
  expect(getResolvedShikiThemeContentHash('dark-plus')).toBe(loadedHash)
})

test('preview is ignored when it targets the already-selected theme', () => {
  const listener = vi.fn()
  subscribeEditorColorTheme(listener)
  syncEditorThemeSelection('dark', 'monokai')
  listener.mockClear()

  previewEditorTheme('dark', 'monokai')

  expect(listener).not.toHaveBeenCalled()
})

test('preview is a no-op for repeated calls with the same theme', () => {
  const listener = vi.fn()
  subscribeEditorColorTheme(listener)

  previewEditorTheme('dark', 'monokai')
  listener.mockClear()

  previewEditorTheme('dark', 'monokai')
  expect(listener).not.toHaveBeenCalled()
})

test('synchronizing a committed selection drops the preview', () => {
  syncEditorThemeSelection('dark', 'monokai')
  previewEditorTheme('dark', 'dracula')

  syncEditorThemeSelection('dark', 'dracula')

  expect(getCommittedEditorThemeId('dark')).toBe('dracula')
  // No preview overlay anymore: the selected and committed ids agree.
  expect(getSelectedEditorThemeId('dark')).toBe('dracula')
})

test('preview starts the registration load so the worker can use it synchronously', async () => {
  previewEditorTheme('dark', 'andromeeda')

  // The first call kicks the load off; the sync cache is empty until it lands.
  expect(getLoadedVscodeThemeRegistration('andromeeda')).toBeUndefined()

  // Give the dynamic import a tick to resolve. `loadVscodeThemeRegistration`
  // caches by id, so a follow-up load on the same id resolves from the same
  // promise the preview started.
  await loadEditorThemeForSelection('dark')

  expect(getLoadedVscodeThemeRegistration('andromeeda')?.name).toBe('andromeeda')
})

test('preview re-notifies listeners once the registration has loaded', async () => {
  const listener = vi.fn()
  subscribeEditorColorTheme(listener)

  previewEditorTheme('dark', 'andromeeda')
  const notifiedForPreview = listener.mock.calls.length
  await loadEditorThemeForSelection('dark')

  expect(listener.mock.calls.length).toBeGreaterThan(notifiedForPreview)
})

test('preload warms the sync cache without re-notifying listeners', async () => {
  const listener = vi.fn()
  subscribeEditorColorTheme(listener)
  const beforePreload = listener.mock.calls.length

  await preloadVscodeThemeRegistrations()

  expect(getLoadedVscodeThemeRegistration('dark-plus')?.name).toBe('dark-plus')
  expect(getLoadedVscodeThemeRegistration('andromeeda')?.name).toBe('andromeeda')
  expect(listener.mock.calls.length).toBe(beforePreload)
})

test('resolves the worker theme to the app-owned registration', async () => {
  const registration = await resolveEditorShikiThemeRegistration('github-dark')

  expect(registration.name).toBe('github-dark')
  expect(getLoadedVscodeThemeRegistration('github-dark')).toBe(registration)
})

test('a failed requested theme reports the actual fallback id and can retry', async () => {
  let fail = true
  vi.resetModules()
  vi.doMock('@workspace/client-core/themes/registration', async () => {
    const actual = await vi.importActual<
      typeof import('@workspace/client-core/themes/registration')
    >('@workspace/client-core/themes/registration')

    return {
      ...actual,
      loadVscodeThemeRegistration: (
        definition: Parameters<typeof actual.loadVscodeThemeRegistration>[0],
      ) => {
        if (fail && typeof definition !== 'string' && definition.id === 'monokai') {
          return Promise.reject(new DOMException('theme load failed'))
        }

        return actual.loadVscodeThemeRegistration(definition)
      },
    }
  })

  try {
    const isolatedStore = await import('@/features/editor/state/color-theme-store')
    isolatedStore.resetEditorColorThemeStore()
    isolatedStore.syncEditorThemeSelection('dark', 'monokai')

    const loaded = await isolatedStore.loadEditorThemeForSelection('dark')

    expect(loaded.definition?.id).toBe('dark-plus')
    expect(loaded.registration?.name).toBe('dark-plus')
    expect(loaded.resolvedThemeId).toBe('dark-plus')
    const { resourceQueryClient } = await import('@/lib/requests/resources/state/query-client')
    const failed = resourceQueryClient.getQueryState(['editor', 'theme', 'monokai'])
    expect(failed?.status).toBe('error')
    expect(failed?.data).toBeUndefined()
    fail = false
    expect((await isolatedStore.loadEditorThemeForSelection('dark')).resolvedThemeId).toBe(
      'monokai',
    )
  } finally {
    vi.doUnmock('@workspace/client-core/themes/registration')
    vi.resetModules()
  }
})

test('preview, commit and worker resolution share one registration read', async () => {
  const read = vi.spyOn(themeRegistration, 'loadVscodeThemeRegistration')
  try {
    previewEditorTheme('dark', 'kanagawa-wave')
    const preview = loadCodeThemePreview('kanagawa-wave')
    syncEditorThemeSelection('dark', 'kanagawa-wave')
    const [selected, worker] = await Promise.all([
      loadEditorThemeForSelection('dark'),
      resolveEditorShikiThemeRegistration('kanagawa-wave'),
      preview,
    ])
    expect(selected.registration).toBe(worker)
    expect(read).toHaveBeenCalledTimes(1)
  } finally {
    read.mockRestore()
  }
})
