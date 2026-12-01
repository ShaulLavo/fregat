import { unstable_batchedUpdates } from 'react-dom'
import type { QueryClient } from '@tanstack/react-query'
import {
  createSettingsOwner,
  type SettingsOwner,
  type SettingsWriteErrorInfo,
  type SettingsWriteSuccessInfo,
} from '@workspace/client-core/settings/owner'
import type { ActiveSettingsIntent } from '@workspace/client-core/settings/intent-store'
import {
  settingsMutationFailureOutcome,
  settingsMutationSuccessOutcome,
} from '@workspace/client-core/settings/mutation-policy'
import { settingsKeys } from '@workspace/client-core/settings/query-keys'
import { errorNumberField, errorStringField } from '@workspace/contracts'
import { durationBetweenMs, elapsedMs } from '@workspace/utils/timing'

import { log } from '@/lib/client-logging/client-logging'
import { clientInstanceId } from '@/lib/environments/instance-id'
import { environmentLogContext } from '@/lib/environments/log-context'
import { assertEnvironmentWritable } from '@/lib/environments/state/availability'
import { clientForQueryClient, originForQueryClient } from '@/lib/environments/state/query-clients'
import { annotateClientError, clientErrorMetadata } from '@/lib/errors/client-error-context'
import { providerQueryKeys } from '@/lib/requests/query-keys'
import {
  fetchSettings,
  saveProviderSecret,
  saveSettings,
  saveSettingsText,
} from '@/lib/settings-owner/state/transport'
import { settingsMutationLogContext } from '@/lib/settings-owner/utils/mutation-observability'
import { notifyPrunedSettings } from '@/lib/settings-owner/utils/notify-pruned-settings'
import { dismissSaveError, notifySaveError } from '@/lib/settings-owner/utils/notify-save-error'
import { importSourcesQueryKey } from '@/lib/settings-owner/utils/query-keys'

const owners = new WeakMap<QueryClient, SettingsOwner>()

export function settingsDocumentKey(queryClient: QueryClient) {
  return settingsKeys.document(originForQueryClient(queryClient))
}

export function settingsOwnerFor(queryClient: QueryClient): SettingsOwner {
  const existing = owners.get(queryClient)
  if (existing && !existing.isDisposed) return existing

  const environmentId = originForQueryClient(queryClient)
  const owner = createSettingsOwner({
    queryClient,
    environmentId,
    getClient: () => clientForQueryClient(queryClient),
    batch: unstable_batchedUpdates,
    assertWritable: () => assertEnvironmentWritable(originForQueryClient(queryClient)),
    fetch: (signal, options) => fetchSettings(signal, clientForQueryClient(queryClient), options),
    writeSemantic: (request, signal) =>
      saveSettings(request, clientForQueryClient(queryClient), signal),
    writeRawText: (request, signal) =>
      saveSettingsText(request, clientForQueryClient(queryClient), signal),
    writeSecret: (request, signal) =>
      saveProviderSecret(request, clientForQueryClient(queryClient), signal),
    invalidateProviders: () => {
      void queryClient.invalidateQueries({ queryKey: providerQueryKeys.all })
      void queryClient.invalidateQueries({ queryKey: importSourcesQueryKey })
    },
    onSnapshotObserved: notifyPrunedSettings,
    onSuperseded: (mutationIds) => {
      for (const mutationId of mutationIds) dismissSaveError(mutationId)
    },
    onWriteTransportError: annotateSettingsTransportError,
    onWriteSuccess: logSettingsMutationSuccess,
    onWriteError: (info) => handleSettingsMutationError(owner, info),
    record: ({ level = 'info', ...event }) =>
      log[level]({ ...event, ...environmentLogContext(originForQueryClient(queryClient)) }),
  })
  owners.set(queryClient, owner)
  return owner
}

export function disposeSettingsOwner(queryClient: QueryClient) {
  const existing = owners.get(queryClient)
  if (!existing) return
  owners.delete(queryClient)
  existing.dispose()
}

function annotateSettingsTransportError(
  entry: ActiveSettingsIntent,
  startedAt: number,
  error: unknown,
) {
  annotateClientError(error, {
    context: {
      ...settingsMutationLogContext(entry),
      clientInstanceId: clientInstanceId(),
      queueWaitMs: durationBetweenMs(entry.enqueuedAt, startedAt),
    },
    operation: 'settings.write',
  })
}

function logSettingsMutationSuccess({
  admission,
  entry,
  result,
  startedAt,
}: SettingsWriteSuccessInfo) {
  log.info({
    action: 'settings.write',
    appliedEpoch: result.appliedVersion.epoch,
    appliedSequence: result.appliedVersion.sequence,
    area: 'settings',
    clientInstanceId: clientInstanceId(),
    durationMs: elapsedMs(startedAt),
    duplicate: result.duplicate,
    ...settingsMutationLogContext(entry),
    outcome: settingsMutationSuccessOutcome(result, admission.snapshot),
    queueWaitMs: durationBetweenMs(entry.enqueuedAt, startedAt),
    snapshotEpoch: admission.snapshot?.serverVersion.epoch,
    snapshotSequence: admission.snapshot?.serverVersion.sequence,
  })
}

function handleSettingsMutationError(owner: SettingsOwner, info: SettingsWriteErrorInfo) {
  logSettingsMutationFailure(info)
  if (!info.failed || info.failed.superseded) return

  const mutationId = info.failed.intentId
  notifySaveError({
    discard: () => {
      owner.discard(mutationId)
      dismissSaveError(mutationId)
    },
    error: info.error,
    mutationId,
    retry: () => {
      dismissSaveError(mutationId)
      owner.retry(mutationId)
    },
  })
}

function logSettingsMutationFailure({
  acknowledged,
  entry,
  error,
  startedAt,
}: SettingsWriteErrorInfo) {
  const metadata = clientErrorMetadata(error)
  const event = {
    action: 'settings.write',
    area: 'settings',
    clientInstanceId: clientInstanceId(),
    durationMs: elapsedMs(startedAt),
    errorCode: errorStringField(error, 'code'),
    errorStatus: errorNumberField(error, 'status') ?? errorNumberField(error, 'statusCode'),
    ...settingsMutationLogContext(entry),
    ...metadata?.context,
    outcome: acknowledged
      ? 'acknowledged-after-newer-confirmed'
      : settingsMutationFailureOutcome(error),
  }
  if (acknowledged) {
    log.info(event)
    return
  }

  log.warn(event)
}
