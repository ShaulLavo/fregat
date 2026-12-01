import {
  writeProviderSecret,
  writeSettings,
  writeSettingsText,
} from '@workspace/client-core/settings/write'
import { clientLogContext } from '@/lib/environments/log-context'
import {
  errorNumberField,
  errorStringField,
  type ProviderSecretMutationRequest,
  type ProviderSecretMutationResult,
  type SettingsMutationRequest,
  type SettingsMutationResult,
  type SettingsRawWriteRequest,
  type SettingsRawWriteResult,
} from '@workspace/contracts'

import type { Client } from '@/lib/environments/client'
import { observeClientOperation } from '@/lib/client-logging/client-logging'
import { createRpcError } from '@/lib/errors/structured-errors'

export async function saveSettings(
  request: SettingsMutationRequest,
  client: Client,
): Promise<SettingsMutationResult> {
  return writeSettings({ client, request }).catch((error: unknown) => {
    throw createRpcError(error)
  })
}

/** Whole-document compare-and-swap for the raw JSON editor. */
export async function saveSettingsText(
  request: SettingsRawWriteRequest,
  client: Client,
): Promise<SettingsRawWriteResult> {
  return observeClientOperation(
    {
      ...clientLogContext(client),
      action: 'settings.write-raw',
      area: 'settings',
      target: request.target,
      writeId: request.writeId,
    },
    () =>
      writeSettingsText({ client, request }).catch((error: unknown) => {
        throw createRpcError(error)
      }),
    summarizeRawWriteResult,
    rawWriteFailureOutcome,
  )
}

export async function saveProviderSecret(
  request: ProviderSecretMutationRequest,
  client: Client,
): Promise<ProviderSecretMutationResult> {
  return observeClientOperation(
    {
      ...clientLogContext(client),
      action: 'settings.provider-secret',
      area: 'settings',
      operation: request.action,
      providerInstanceId: request.providerInstanceId,
      target: request.target,
    },
    () =>
      writeProviderSecret({ client, request }).catch((error: unknown) => {
        throw createRpcError(error)
      }),
    summarizeProviderSecretResult,
    rawWriteFailureOutcome,
  )
}

function summarizeProviderSecretResult(result: ProviderSecretMutationResult) {
  return {
    appliedEpoch: result.appliedVersion.epoch,
    appliedSequence: result.appliedVersion.sequence,
    changed: result.changed,
    changedSettingIds: result.changedSettingIds,
    outcome: result.changed ? 'applied' : 'unchanged',
    snapshotEpoch: result.snapshot.serverVersion.epoch,
    snapshotSequence: result.snapshot.serverVersion.sequence,
  }
}

function summarizeRawWriteResult(result: SettingsRawWriteResult) {
  return {
    appliedEpoch: result.appliedVersion.epoch,
    appliedSequence: result.appliedVersion.sequence,
    changedSettingIds: result.changedSettingIds,
    duplicate: result.duplicate,
    outcome: result.duplicate ? 'duplicate-ack' : 'applied',
    snapshotEpoch: result.snapshot.serverVersion.epoch,
    snapshotSequence: result.snapshot.serverVersion.sequence,
  }
}

function rawWriteFailureOutcome(error: unknown) {
  const code = errorStringField(error, 'code')
  if (code === 'settings.RAW_REVISION_STALE') return 'raw-conflict'
  if (code === 'settings.WRITE_CONTENDED') return 'contended'

  const status = errorNumberField(error, 'status') ?? errorNumberField(error, 'statusCode')
  if (status !== undefined && status >= 400 && status < 500) return 'rejected'

  return 'transport-failed'
}
