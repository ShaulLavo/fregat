import { readSettings } from '@workspace/client-core/settings/read'
import type { SettingsReadOptions } from '@workspace/client-core/settings/snapshot-admission'
import type { SettingsSnapshot } from '@workspace/contracts'

import type { Client } from '@/lib/environments/client'
import { clientLogContext } from '@/lib/environments/log-context'
import { observeClientOperation } from '@/lib/client-logging/client-logging'
import { createRpcError } from '@/lib/errors/structured-errors'
import { notifyPrunedSettings } from '@/lib/settings-owner/utils/notify-pruned-settings'

export async function fetchSettings(
  signal: AbortSignal | undefined,
  client: Client,
  options: SettingsReadOptions = {},
): Promise<SettingsSnapshot> {
  const snapshot = await observeClientOperation(
    {
      ...clientLogContext(client),
      action: 'settings.read',
      area: 'settings',
      signal,
      ...(options.quiet ? { level: 'debug' as const } : {}),
    },
    () =>
      readSettings({ client, signal }).catch((error: unknown) => {
        throw createRpcError(error)
      }),
    summarizeSettings,
  )
  notifyPrunedSettings(snapshot)
  return snapshot
}

function summarizeSettings(snapshot: SettingsSnapshot) {
  return {
    diagnosticCount: snapshot.diagnostics.length,
    hiddenModelCount: snapshot.values['models.hidden'].length,
    keybindingOverrideCount: snapshot.values['keybindings.overrides'].length,
    providerInstanceCount: snapshot.values['providers.instances'].length,
    settingsEpoch: snapshot.serverVersion.epoch,
    settingsSequence: snapshot.serverVersion.sequence,
  }
}
