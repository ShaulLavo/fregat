import {
  SETTING_IDS,
  deriveWriteTarget,
  descriptorFor,
  layerAllowsScope,
  shownColorMode,
  type ColorMode,
  type KeybindingOverride,
  type MachineDefinition,
  type ModelRef,
  type ProviderInstanceConfig,
  type ScalarSettingId,
  type SettingId,
  type SetProjectOverrideOperation,
  type SettingsOperation,
  type SettingsValues,
  type SettingsWriteTarget,
  type ThemeBundle,
  type ThemeId,
  type ThemeVariantPatch,
} from '@workspace/contracts'
import type { QueryClient } from '@tanstack/react-query'
import type { SettingsSubmission } from '@workspace/client-core/settings/intent-store'
import {
  providerEnabledOperation,
  resetSettingOperations,
  themeCustomization,
  themePartWriteOperation,
} from '@workspace/client-core/settings/operations'

import { useSharedSettingsOwner } from '@/lib/settings-owner/hooks/use-settings-owner'
import { systemColorMode } from '@/lib/settings-owner/state/system-color-mode'
import {
  readLiveColorTheme,
  readLiveSettingsProjection,
} from '@/features/settings/state/live-projection'
import { withMovedModel } from '@/features/settings/utils/patch'

/** Semantic settings actions shared by commands and settings controls. */
/** `owner` writes another machine's settings, such as the one a file picker browses. */
export function useSettingsActions(owner?: QueryClient) {
  const settingsOwner = useSharedSettingsOwner(owner)
  const queryClient = settingsOwner.queryClient
  // Read at call time: a subscription here would re-render every settings row on every write.
  const projection = () => readLiveSettingsProjection(queryClient)

  const submit = (
    target: SettingsWriteTarget,
    operations: readonly SettingsOperation[],
    initiator?: string,
  ): SettingsSubmission => settingsOwner.submit(target, operations, initiator)

  const targetFor = (key: SettingId) => deriveWriteTarget(key, projection()?.layers ?? [])

  const shownMode = (values: SettingsValues) =>
    shownColorMode(values['workbench.colorTheme'], systemColorMode())

  const setSetting = <K extends ScalarSettingId>(
    key: K,
    value: SettingsValues[K],
    target: SettingsWriteTarget = targetFor(key),
    initiator?: string,
  ): SettingsSubmission => {
    const operation = { kind: 'set', key, value } as SettingsOperation
    const current = projection()
    const themed =
      target === 'user' && current
        ? themePartWriteOperation(operation, current.values, shownMode(current.values))
        : null
    return submit(target, [themed ?? operation], initiator)
  }

  const setColorTheme = (
    theme: SettingsValues['workbench.colorTheme'],
    fallback: SettingsValues['workbench.colorTheme'],
    initiator?: string,
  ): SettingsSubmission => {
    if (readLiveColorTheme(queryClient, fallback) === theme) return { kind: 'noop' }

    const operation: SettingsOperation = {
      key: 'workbench.colorTheme',
      kind: 'set',
      value: theme,
    }
    return submit(targetFor('workbench.colorTheme'), [operation], initiator)
  }

  return {
    selectBundle: (theme: ThemeBundle, initiator = 'settings.theme.select') =>
      submit('user', [{ kind: 'set', key: 'workbench.theme', value: theme }], initiator),
    resetBundle: (id: ThemeId) =>
      submit('user', [{ kind: 'theme.reset', id }], 'settings.theme.defaults'),
    /** The theme and both halves as edited, in one write: what the theme studio's Apply does. */
    applyBundle: (
      theme: ThemeBundle,
      patches: Readonly<Record<ColorMode, ThemeVariantPatch | null>>,
      initiator = 'theme-studio.apply',
    ) =>
      submit(
        'user',
        [
          { kind: 'set', key: 'workbench.theme', value: theme },
          { kind: 'theme.reset', id: theme.id, to: themeCustomization(patches) },
        ],
        initiator,
      ),
    setMachine: (name: string, machine: MachineDefinition) =>
      submit('user', [{ kind: 'machine.set', name, machine }]),
    removeMachine: (name: string) => submit('user', [{ kind: 'machine.remove', name }]),
    moveModel: (ref: ModelRef, direction: -1 | 1, displayed: readonly ModelRef[]) =>
      submit(targetFor('models.order'), [
        { kind: 'model.setOrder', order: withMovedModel(displayed, ref, direction) },
      ]),
    resetAll: (target: SettingsWriteTarget = 'user') => {
      const keys = SETTING_IDS.filter((key) => layerAllowsScope(target, descriptorFor(key).scope))
      return submit(target, [{ kind: 'reset', keys }])
    },
    removeSettingOverride: (key: SettingId, target: SettingsWriteTarget) =>
      submit(target, [{ kind: 'reset', keys: [key] }]),
    resetKeybinding: (command: string, context?: string) =>
      submit(targetFor('keybindings.overrides'), [{ kind: 'keybinding.remove', command, context }]),
    appendKeybinding: (entry: KeybindingOverride) =>
      submit(targetFor('keybindings.overrides'), [{ kind: 'keybinding.append', entry }]),
    deleteKeybinding: (index: number, expected: readonly KeybindingOverride[]) =>
      submit(targetFor('keybindings.overrides'), [{ kind: 'keybinding.delete', index, expected }]),
    resetSetting: (
      key: SettingId,
      rowKeys: readonly SettingId[],
      target: SettingsWriteTarget = 'user',
    ) => {
      const current = projection()
      if (!current) return submit(target, [{ kind: 'reset', keys: rowKeys }])
      return submit(
        target,
        resetSettingOperations(key, current, target, shownMode(current.values), rowKeys),
      )
    },
    setColorTheme,
    setKeybinding: (
      command: string,
      keys: readonly string[] | null,
      options: { readonly context?: string; readonly defaultKeys?: readonly string[] } = {},
    ) =>
      submit(targetFor('keybindings.overrides'), [
        { command, keys, ...options, kind: 'keybinding.set' },
      ]),
    setModelHidden: (ref: ModelRef, hidden: boolean) =>
      submit(targetFor('models.hidden'), [{ hidden, kind: 'model.setHidden', ref }]),
    setModelFavorite: (ref: ModelRef, favorite: boolean) =>
      submit(targetFor('models.favorites'), [{ favorite, kind: 'model.setFavorite', ref }]),
    /** Accepts a word in one layer's spellcheck dictionary, or marks it again with `false`. */
    setSpellingWord: (word: string, accepted: boolean, target: SettingsWriteTarget) =>
      submit(target, [{ kind: 'spellcheck.setWord', word, accepted }], 'editor.spelling.addWord'),
    setProjectOverride: (operation: Omit<SetProjectOverrideOperation, 'kind'>) =>
      submit(targetFor(operation.key), [
        { ...operation, kind: 'project.set' } as SetProjectOverrideOperation,
      ]),
    setProviderEnabled: (instance: ProviderInstanceConfig, enabled: boolean) =>
      submit(targetFor('providers.instances'), [providerEnabledOperation(instance, enabled)]),
    setSetting,
  }
}
