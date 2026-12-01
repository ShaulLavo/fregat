import { expect, test } from 'vitest'
import {
  DEFAULT_SETTING_VALUES,
  providerDriverKindSchema,
  providerInstanceIdSchema,
  REDACTED_SETTINGS_VALUE,
  type ProviderInstanceConfig,
} from '@workspace/contracts'
import * as v from 'valibot'
import { providerEnabledOperation, resetSettingOperations } from '../operations'
import { settingRowIds } from '@workspace/contracts/settings/presentation'

test('resetting the models row resets every key it owns', () => {
  expect(
    resetSettingOperations(
      'models.hidden',
      { values: DEFAULT_SETTING_VALUES, layers: [] },
      'user',
      'dark',
      settingRowIds('models.hidden'),
    ),
  ).toEqual([{ kind: 'reset', keys: ['models.hidden', 'models.order', 'models.favorites'] }])
})

test('providerEnabledOperation blanks environment values so semantic toggles never submit credentials', () => {
  const instance: ProviderInstanceConfig = {
    binaryPath: '',
    config: {},
    displayLabel: 'Codex Work',
    driverKind: v.parse(providerDriverKindSchema, 'codex'),
    enabled: false,
    environment: [{ name: 'CODEX_TOKEN', value: REDACTED_SETTINGS_VALUE }],
    providerInstanceId: v.parse(providerInstanceIdSchema, 'codex-work'),
  }

  expect(providerEnabledOperation(instance, true)).toMatchObject({
    kind: 'provider.setEnabled',
    enabled: true,
    createIfMissing: {
      environment: [{ name: 'CODEX_TOKEN', value: '' }],
    },
  })
})
