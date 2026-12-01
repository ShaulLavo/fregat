import { DEFAULT_SETTING_VALUES } from '@workspace/contracts'
import { renderHook, waitFor } from '@testing-library/react'
import { useSettingValue } from '@/hooks/use-setting-value'
import {
  readSettingBootValue,
  readSettingsMirror,
  writeBootMirror,
} from '@/lib/application/settings-boot-mirror'
import { settingsDocumentKey } from '@/lib/settings-owner/state/owner-registry'
import { afterEach } from 'vitest'

import { expect, test } from '../../../../test/fixtures'
import { AppProviders, createTestQueryClient } from '../../../../test/providers'

afterEach(() => localStorage.clear())

test('disabled guides use the mirror on first render, then confirmed settings take over', async ({
  client,
}) => {
  expect(client).toBeDefined()
  writeBootMirror({ ...DEFAULT_SETTING_VALUES, 'editor.guides.indentation': false })
  const queryClient = createTestQueryClient()
  const renderedValues: boolean[] = []
  const hook = renderHook(
    () => {
      const enabled = useSettingValue('editor.guides.indentation')
      renderedValues.push(enabled)
      return enabled
    },
    {
      wrapper: ({ children }) => (
        <AppProviders command={false} queryClient={queryClient}>
          {children}
        </AppProviders>
      ),
    },
  )

  expect(queryClient.getQueryData(settingsDocumentKey(queryClient))).toBeUndefined()
  expect(renderedValues[0]).toBe(false)
  expect(hook.result.current).toBe(false)

  await waitFor(() => expect(hook.result.current).toBe(true))
  expect(queryClient.getQueryData(settingsDocumentKey(queryClient))).toBeDefined()
  hook.unmount()
  queryClient.clear()
})

test('single-key boot reads validate mirrored values and ignore unmirrored values', () => {
  localStorage.setItem(
    'platform.settings-boot-mirror.v1',
    JSON.stringify({
      'editor.guides.indentation': 'invalid',
      'environments.machines': { untrusted: {} },
    }),
  )

  expect(readSettingBootValue('editor.guides.indentation')).toBe(true)
  expect(readSettingBootValue('environments.machines')).toBe(
    DEFAULT_SETTING_VALUES['environments.machines'],
  )
})

test('confirmed material stays in memory and ignores obsolete appearance storage', () => {
  writeBootMirror({ ...DEFAULT_SETTING_VALUES, 'window.material': 'glass' })
  expect(readSettingsMirror()['window.material']).toBe('glass')
  expect(readSettingBootValue('window.material')).toBe('glass')
  localStorage.setItem(
    'platform.settings-boot-mirror.v1',
    JSON.stringify({ 'window.material': true }),
  )
  expect(readSettingsMirror()['window.material']).toBe('glass')
})
