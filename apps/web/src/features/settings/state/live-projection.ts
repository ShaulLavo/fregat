import type { QueryClient } from '@tanstack/react-query'
import type {
  SettingId,
  SettingsOperation,
  SettingsSnapshot,
  SettingsValues,
} from '@workspace/contracts'
import {
  activeSettingsIntentsFor,
  type ActiveSettingsIntent,
} from '@workspace/client-core/settings/intent-store'
import {
  projectSettings,
  type SettingsProjection,
} from '@workspace/client-core/settings/projection'

import { readSettingBootValue } from '@/lib/application/settings-boot-mirror'
import { settingsOwnerFor } from '@/lib/settings-owner/state/owner-registry'
import { systemColorMode } from '@/lib/settings-owner/state/system-color-mode'
import { resolveProjectedTheme } from '@/lib/settings-owner/utils/resolve-projected-theme'

type ColorTheme = SettingsValues['workbench.colorTheme']

export function readLiveSettingsProjection(
  queryClient: QueryClient,
  fallback: SettingsSnapshot,
): SettingsProjection
export function readLiveSettingsProjection(
  queryClient: QueryClient,
  fallback?: SettingsSnapshot,
): SettingsProjection | undefined
export function readLiveSettingsProjection(
  queryClient: QueryClient,
  fallback?: SettingsSnapshot,
): SettingsProjection | undefined {
  const owner = settingsOwnerFor(queryClient)
  const projected =
    owner.getSnapshot().projection ??
    (fallback ? projectSettings(fallback, activeSettingsIntentsFor(owner.intentScope)) : undefined)
  if (!projected) return undefined
  if (!projected.values['workbench.theme']) return projected

  return resolveProjectedTheme(projected, systemColorMode())
}

type LiveSettings = ReturnType<typeof readLiveSettingsProjection>

/**
 * Hands `listener` the live projection now and after every change to the confirmed document or
 * to the settings intents, so optimistic writes reach it at once, as they reach `useSettingValue`.
 */
export function subscribeLiveSettings(
  queryClient: QueryClient,
  listener: (settings: LiveSettings) => void,
): () => void {
  const owner = settingsOwnerFor(queryClient)
  let previous = owner.getSnapshot().projection
  const notify = (projection: SettingsProjection | undefined) =>
    listener(
      projection && projection.values['workbench.theme']
        ? resolveProjectedTheme(projection, systemColorMode())
        : projection,
    )
  notify(previous)
  return owner.store.subscribe((state) => {
    if (state.projection === previous) return
    previous = state.projection
    notify(previous)
  })
}

/** Applies one setting now and whenever it changes, with its boot value until the document lands. */
export function watchSettingValue<K extends SettingId>(
  queryClient: QueryClient,
  key: K,
  apply: (value: SettingsValues[K]) => void,
): () => void {
  let applied: { readonly value: SettingsValues[K] } | null = null
  return subscribeLiveSettings(queryClient, (settings) => {
    const value = settings?.values[key] ?? readSettingBootValue(key)
    if (applied && Object.is(applied.value, value)) return
    applied = { value }
    apply(value)
  })
}

export function readLiveColorTheme(queryClient: QueryClient, fallback?: ColorTheme) {
  const projection = readLiveSettingsProjection(queryClient)
  if (projection) return projection.values['workbench.colorTheme']

  const owner = settingsOwnerFor(queryClient)
  return replayActiveColorTheme(activeSettingsIntentsFor(owner.intentScope), fallback)
}

function replayActiveColorTheme(
  active: ActiveSettingsIntent[],
  fallback?: ColorTheme,
): ColorTheme | undefined {
  let theme = fallback
  for (const entry of active.toSorted((left, right) => left.sequence - right.sequence)) {
    for (const operation of entry.patch.request.operations) {
      theme = colorThemeAfterOperation(theme, operation)
    }
  }

  return theme
}

function colorThemeAfterOperation(
  current: ColorTheme | undefined,
  operation: SettingsOperation,
): ColorTheme | undefined {
  if (operation.kind === 'set' && operation.key === 'workbench.colorTheme') {
    return operation.value
  }
  if (operation.kind === 'reset' && operation.keys.includes('workbench.colorTheme'))
    return undefined

  return current
}
