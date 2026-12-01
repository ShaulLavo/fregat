import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  REDACTED_SETTINGS_VALUE,
  type ProviderInstanceConfig,
  type SettingsSnapshot,
} from '@workspace/contracts'
import { settingsKeys } from '@workspace/client-core/settings/query-keys'

import { ProviderRow } from '@/features/settings/components/providers/provider-row'
import { ProviderValues } from '@/features/settings/components/providers/provider-values'
import { useSettingsDocument } from '@/lib/settings-owner/hooks/use-settings-document'
import { useSettingsOwner } from '@/lib/settings-owner/hooks/use-settings-owner'
import { selectSettingsScope } from '@/features/settings/state/scope-store'
import { saveSettingsText } from '@/features/settings/utils/api'
import { getClient } from '@/lib/environments/client'
import { fetchSettings } from '@/lib/settings-owner/state/fetch-settings'
import { expect, test } from '../../../../test/fixtures'
import { createTestQueryClient } from '../../../../test/providers'
import { renderWithProviders } from '../../../../test/render'

const instance = {
  providerInstanceId: 'codex-work',
  driverKind: 'codex',
  displayLabel: 'Codex (work)',
  enabled: true,
  binaryPath: '/usr/local/bin/codex',
  environment: [
    { name: 'OPENAI_API_KEY', value: REDACTED_SETTINGS_VALUE },
    { name: 'OPENAI_ORG', value: '' },
  ],
  config: {},
} as ProviderInstanceConfig

function LiveProviderRow({ providerInstanceId }: { readonly providerInstanceId: string }) {
  const settings = useSettingsDocument(useSettingsOwner())
  const entry = settings.data?.values['providers.instances'].find(
    (candidate) => candidate.providerInstanceId === providerInstanceId,
  )
  if (!entry) return null
  return <ProviderRow agentView={false} instance={entry} />
}

test('a secret shows only whether it is set, offers credential controls, and never copies its value', () => {
  selectSettingsScope('user')
  renderWithProviders(<ProviderValues agentView={false} instance={instance} />)

  expect(screen.getByText('Set', { selector: 'dd' })).toBeInTheDocument()
  expect(screen.getByText('Not set', { selector: 'dd' })).toBeInTheDocument()
  expect(screen.queryByText(REDACTED_SETTINGS_VALUE)).toBeNull()
  expect(screen.getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual([
    'Copy binary path',
    'Replace OPENAI_API_KEY',
    'Clear OPENAI_API_KEY',
    'Set OPENAI_ORG',
  ])
})

test('the agent view names each variable, copies the reference, and hides credential controls', () => {
  selectSettingsScope('user')
  renderWithProviders(<ProviderValues agentView instance={instance} />)

  expect(screen.getByText('$OPENAI_API_KEY')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Copy $OPENAI_API_KEY' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Replace OPENAI_API_KEY' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Clear OPENAI_API_KEY' })).toBeNull()
})

test('workspace scope and disabled state hide credential controls', () => {
  selectSettingsScope('workspace')
  const { unmount } = renderWithProviders(<ProviderValues agentView={false} instance={instance} />)
  expect(screen.queryByRole('button', { name: 'Replace OPENAI_API_KEY' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Set OPENAI_ORG' })).toBeNull()
  unmount()

  selectSettingsScope('user')
  renderWithProviders(<ProviderValues agentView={false} disabled instance={instance} />)
  expect(screen.queryByRole('button', { name: 'Replace OPENAI_API_KEY' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Set OPENAI_ORG' })).toBeNull()
})

test('provider row sets, replaces, clears, and retries failed credentials through the server without leaking values', async ({
  controlledClient,
}) => {
  selectSettingsScope('user')
  const queryClient = createTestQueryClient()
  const declaredText = `${JSON.stringify({
    'providers.instances': [
      {
        driverKind: 'codex',
        enabled: true,
        environment: [{ name: 'OPENAI_API_KEY', value: '' }],
        providerInstanceId: 'codex-work',
      },
    ],
  })}\n`
  const declared = await saveSettingsText(
    {
      baseRevision: '',
      target: 'user',
      text: declaredText,
      writeId: 'provider-row-declare',
    },
    getClient(),
  )
  queryClient.setQueryData<SettingsSnapshot>(settingsKeys.document(), declared.snapshot)

  renderWithProviders(<LiveProviderRow providerInstanceId='codex-work' />, { queryClient })
  const user = userEvent.setup()

  // Cancel clears transient password state.
  await user.click(screen.getByRole('button', { name: 'Set OPENAI_API_KEY' }))
  const cancelInput = screen.getByLabelText('Set OPENAI_API_KEY credential')
  expect(cancelInput).toHaveAttribute('type', 'password')
  await user.type(cancelInput, 'transient-cancelled-secret')
  await user.click(screen.getByRole('button', { name: 'Cancel' }))
  await user.click(screen.getByRole('button', { name: 'Set OPENAI_API_KEY' }))
  expect(screen.getByLabelText('Set OPENAI_API_KEY credential')).toHaveValue('')

  // Failed set clears transient input, shows an error, and stays retryable.
  controlledClient.controller.rejectNextProviderSecretWrite({
    code: 'settings.WRITE_CONTENDED',
    message: 'Secrets file busy',
    status: 503,
  })
  await user.type(screen.getByLabelText('Set OPENAI_API_KEY credential'), 'sk-failed-attempt')
  await user.click(screen.getByRole('button', { name: 'Save' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Secrets file busy')
  expect(screen.getByLabelText('Set OPENAI_API_KEY credential')).toHaveValue('')

  // Retrying set succeeds, updates row to Set, and keeps values out of query/mutation caches.
  await user.type(screen.getByLabelText('Set OPENAI_API_KEY credential'), 'sk-first-live')
  await user.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => {
    expect(screen.getByText('Set', { selector: 'dd' })).toBeInTheDocument()
  })
  expect(screen.queryByLabelText('Set OPENAI_API_KEY credential')).toBeNull()

  const mutationsDump = JSON.stringify(
    queryClient
      .getMutationCache()
      .getAll()
      .map((mutation) => ({ state: mutation.state, key: mutation.options.mutationKey })),
  )
  expect(mutationsDump).not.toContain('sk-first-live')
  expect(mutationsDump).not.toContain('sk-failed-attempt')
  expect(JSON.stringify(await fetchSettings(undefined, getClient()))).not.toContain('sk-first-live')

  // Replace updates the stored secret cleanly.
  await user.click(screen.getByRole('button', { name: 'Replace OPENAI_API_KEY' }))
  await user.type(screen.getByLabelText('Replace OPENAI_API_KEY credential'), 'sk-replaced-live')
  await user.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => {
    expect(screen.queryByLabelText('Replace OPENAI_API_KEY credential')).toBeNull()
  })
  expect(screen.getByText('Set', { selector: 'dd' })).toBeInTheDocument()

  // Failed clear shows Retry; clicking Retry completes clear without rewriting settings.json.
  controlledClient.controller.rejectNextProviderSecretWrite({
    code: 'settings.WRITE_CONTENDED',
    message: 'Clear temporarily unavailable',
    status: 503,
  })
  await user.click(screen.getByRole('button', { name: 'Clear OPENAI_API_KEY' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Clear temporarily unavailable')
  await user.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => {
    expect(screen.getByText('Not set', { selector: 'dd' })).toBeInTheDocument()
  })
  expect(
    (await fetchSettings(undefined, getClient())).layers.find((layer) => layer.id === 'user')?.file
      ?.text,
  ).toBe(declaredText)
})
