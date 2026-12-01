import {
  applySettingsOperations,
  type ProviderSecretMutationResult,
  type SettingId,
  type SettingsEvent,
  type SettingsMutationResult,
  type SettingsRawWriteResult,
  type SettingsSnapshot,
} from '@workspace/contracts'
import { replaceEqualDeep, type QueryClient } from '@tanstack/query-core'

import { settingsInvariantError as createClientInvariantError } from './structured-errors'
import {
  acknowledgeSettingsIntent,
  matchesSettingsIntentScope,
  settingsIntentStatus,
  settingsIntentStore,
  type ActiveSettingsIntent,
  type SettingsIntentScope,
} from './intent-store'
import { settingsKeys } from './query-keys'

type AdmissionState = {
  activeEpoch: string | null
  readonly deferred: DeferredSettingsUpdate[]
  deferredScheduled: boolean
  disposed: boolean
  lastConfirmed: SettingsSnapshot | undefined
  latestCompletedReadGeneration: number
  latestInvalidatedProviderReadGeneration: number
  nextReadGeneration: number
  readonly recoveryLifetime: string
  readonly retiredEpochs: Set<string>
}

export type SettingsSnapshotReadToken = {
  readonly generation: number
  readonly owner: object
}

type DeferredSettingsUpdate = {
  readonly confirmation: Promise<SettingsAdmissionResult>
  readonly resolve: (result: SettingsAdmissionResult) => void
  readonly update: SettingsUpdate
}

type SettingsUpdate = {
  readonly changedSettingIds: readonly SettingId[]
  readonly originMutationId?: string
  readonly snapshot: SettingsSnapshot
}

type ConfirmedSettingsRefresh = {
  readonly providerChangeGeneration: number | null
  readonly snapshot: SettingsSnapshot
}

export type SettingsAdmissionResult = {
  readonly acknowledgedIntent: ActiveSettingsIntent | null
  readonly admitted: boolean
  readonly confirmation?: Promise<SettingsAdmissionResult>
  readonly recoveryPending: boolean
  readonly snapshot: SettingsSnapshot | undefined
}

function inactiveAdmission(): SettingsAdmissionResult {
  return { acknowledgedIntent: null, admitted: false, recoveryPending: false, snapshot: undefined }
}

/** `quiet`: the caller logs a failed read itself, so the read's own failure line is debug. */
export type SettingsReadOptions = { readonly quiet?: boolean }

export type SettingsAdmissionHost = {
  readonly queryClient: QueryClient
  readonly environmentId: string
  readonly ownerGeneration: number
  readonly batch: (operation: () => void) => void
  readonly fetch: (signal?: AbortSignal, options?: SettingsReadOptions) => Promise<SettingsSnapshot>
  readonly invalidateProviders: () => void
  readonly onSnapshotObserved?: (snapshot: SettingsSnapshot) => void
}

export type SettingsSnapshotAdmission = ReturnType<typeof createSettingsSnapshotAdmission>

export function createSettingsSnapshotAdmission(host: SettingsAdmissionHost) {
  const { queryClient, environmentId, ownerGeneration } = host
  const documentKey = settingsKeys.document(environmentId)
  const intentScope: SettingsIntentScope = { owner: queryClient, environmentId, ownerGeneration }
  const initialConfirmed = confirmedSnapshot()
  const state: AdmissionState = {
    activeEpoch: initialConfirmed?.serverVersion.epoch ?? null,
    deferred: [],
    deferredScheduled: false,
    disposed: false,
    lastConfirmed: initialConfirmed,
    latestCompletedReadGeneration: 0,
    latestInvalidatedProviderReadGeneration: 0,
    nextReadGeneration: 0,
    recoveryLifetime: `${ownerGeneration}:${globalThis.crypto.randomUUID()}`,
    retiredEpochs: new Set(),
  }
  const recoveryKey = settingsKeys.recovery(environmentId, state.recoveryLifetime)

  /** Marks when a confirmed GET starts so an older response cannot switch epochs later. */
  function beginRead(): SettingsSnapshotReadToken {
    state.nextReadGeneration += 1
    return { generation: state.nextReadGeneration, owner: state }
  }

  /** Establishes or advances confirmed state for a query-owned GET response. */
  function observeInitial(
    snapshot: SettingsSnapshot,
    token: SettingsSnapshotReadToken = beginRead(),
  ): SettingsSnapshot {
    const current = currentConfirmed()
    if (state.disposed) return current ?? snapshot
    if (token.owner !== state || token.generation < state.latestCompletedReadGeneration) {
      if (current) return current
      throw createClientInvariantError('A stale settings read has no confirmed replacement')
    }

    state.latestCompletedReadGeneration = token.generation
    const accepted = selectAcceptedInitial(snapshot, current)
    state.lastConfirmed = accepted
    scheduleDeferredAdmissions()
    return accepted
  }

  function selectAcceptedInitial(
    snapshot: SettingsSnapshot,
    current: SettingsSnapshot | undefined,
  ): SettingsSnapshot {
    if (state.retiredEpochs.has(snapshot.serverVersion.epoch)) {
      if (current) return current
      throw createClientInvariantError('A retired settings epoch has no confirmed replacement')
    }
    if (!current) {
      state.activeEpoch = snapshot.serverVersion.epoch
      return snapshot
    }
    if (current.serverVersion.epoch === snapshot.serverVersion.epoch) {
      return snapshot.serverVersion.sequence > current.serverVersion.sequence ? snapshot : current
    }
    retireActiveEpoch()
    state.activeEpoch = snapshot.serverVersion.epoch
    return snapshot
  }

  function admitMutationResult(result: SettingsMutationResult): Promise<SettingsAdmissionResult> {
    return admitUpdate({
      changedSettingIds: result.changedSettingIds,
      originMutationId: result.mutationId,
      snapshot: result.snapshot,
    })
  }

  function admitEvent(event: SettingsEvent): Promise<SettingsAdmissionResult> {
    if (state.disposed) return Promise.resolve(inactiveAdmission())
    host.onSnapshotObserved?.(event.snapshot)
    return admitUpdate(event)
  }

  function admitRawResult(result: SettingsRawWriteResult): Promise<SettingsAdmissionResult> {
    return admitUpdate({
      changedSettingIds: result.changedSettingIds,
      snapshot: result.snapshot,
    })
  }

  function admitProviderSecretResult(
    result: ProviderSecretMutationResult,
  ): Promise<SettingsAdmissionResult> {
    return admitUpdate({
      changedSettingIds: result.changedSettingIds,
      snapshot: result.snapshot,
    })
  }

  /** Enforces monotonic epoch and sequence ordering at TanStack Query's cache-write boundary. */
  function selectCommittedSnapshot(
    previous: SettingsSnapshot | undefined,
    incoming: SettingsSnapshot,
  ): SettingsSnapshot {
    const baseline = previous ?? state.lastConfirmed
    if (state.disposed) return baseline ?? incoming
    if (!baseline) {
      state.activeEpoch = incoming.serverVersion.epoch
      state.lastConfirmed = incoming
      return incoming
    }
    if (state.retiredEpochs.has(incoming.serverVersion.epoch)) return baseline
    if (baseline.serverVersion.epoch === incoming.serverVersion.epoch) {
      if (incoming.serverVersion.sequence < baseline.serverVersion.sequence) return baseline
      const next = replaceEqualDeep(baseline, incoming)
      state.lastConfirmed = next
      return next
    }
    const next = replaceEqualDeep(baseline, incoming)
    state.activeEpoch = next.serverVersion.epoch
    state.lastConfirmed = next
    return next
  }

  /** Refetches confirmed bytes after a stream break or raw compare-and-swap conflict. */
  async function refreshConfirmed(signal?: AbortSignal, options?: SettingsReadOptions) {
    const refreshed = await refreshConfirmedWithEvidence(signal, options)
    if (!state.disposed) invalidateProviderQueries(claimProviderChange(refreshed))
    return refreshed.snapshot
  }

  async function refreshConfirmedWithEvidence(
    signal?: AbortSignal,
    options?: SettingsReadOptions,
  ): Promise<ConfirmedSettingsRefresh> {
    const token = beginRead()
    const snapshot = await host.fetch(signal, options)
    signal?.throwIfAborted()
    if (state.disposed) {
      return { providerChangeGeneration: null, snapshot: currentConfirmed() ?? snapshot }
    }

    let previous = currentConfirmed()
    let committed = previous ?? snapshot
    host.batch(() => {
      queryClient.setQueryData<SettingsSnapshot>(documentKey, (cached) => {
        const live = cached ?? state.lastConfirmed
        if (state.disposed) {
          committed = live ?? snapshot
          return undefined
        }
        previous = live
        if (token.generation < state.latestCompletedReadGeneration) {
          committed = live ?? snapshot
          return undefined
        }
        state.latestCompletedReadGeneration = token.generation
        committed = selectAcceptedInitial(snapshot, live)
        state.lastConfirmed = committed
        return cached !== undefined && committed === cached ? undefined : committed
      })
    })
    if (!state.disposed) scheduleDeferredAdmissions()

    return {
      providerChangeGeneration:
        previous && providersChanged(previous, committed) ? token.generation : null,
      snapshot: committed,
    }
  }

  function reset() {
    if (state.disposed) return
    state.disposed = true
    queryClient.removeQueries({ queryKey: recoveryKey, exact: true })
    for (const deferred of state.deferred) {
      deferred.resolve(inactiveAdmission())
    }
    state.deferred.splice(0)
  }

  async function admitUpdate(
    update: SettingsUpdate,
    deferred?: DeferredSettingsUpdate,
  ): Promise<SettingsAdmissionResult> {
    if (state.disposed) return inactiveAdmission()

    let recoveredProviderChange = false
    if (hasActiveRecovery()) {
      const preflight = await awaitActiveRecovery(update, deferred)
      if (preflight.kind === 'settled') return preflight.result
      recoveredProviderChange = preflight.recoveredProviderChange
    }

    if (state.retiredEpochs.has(update.snapshot.serverVersion.epoch)) {
      invalidateProviderQueries(recoveredProviderChange)
      return retiredAdmission()
    }

    const current = currentConfirmed()
    if (!current || current.serverVersion.epoch !== update.snapshot.serverVersion.epoch) {
      const ensured = await recoverMismatchedEpoch(update, deferred, recoveredProviderChange)
      if (ensured.kind === 'settled') return ensured.result
      recoveredProviderChange = ensured.recoveredProviderChange
    }

    return applySameEpochUpdate(update, recoveredProviderChange)
  }

  function hasActiveRecovery() {
    const recoveryState = queryClient.getQueryState(recoveryKey)
    return Boolean(recoveryState && recoveryState.fetchStatus !== 'idle')
  }

  async function awaitActiveRecovery(
    update: SettingsUpdate,
    deferred: DeferredSettingsUpdate | undefined,
  ): Promise<
    | { readonly kind: 'settled'; readonly result: SettingsAdmissionResult }
    | { readonly kind: 'continue'; readonly recoveredProviderChange: boolean }
  > {
    try {
      const recovery = await recoverUnexpectedEpoch()
      if (state.disposed) return { kind: 'settled', result: inactiveAdmission() }
      return { kind: 'continue', recoveredProviderChange: claimProviderChange(recovery) }
    } catch {
      if (state.disposed) return { kind: 'settled', result: inactiveAdmission() }
      return { kind: 'settled', result: deferredAdmission(update, deferred) }
    }
  }

  async function recoverMismatchedEpoch(
    update: SettingsUpdate,
    deferred: DeferredSettingsUpdate | undefined,
    priorProviderChange: boolean,
  ): Promise<
    | { readonly kind: 'settled'; readonly result: SettingsAdmissionResult }
    | {
        readonly kind: 'continue'
        readonly recoveredProviderChange: boolean
      }
  > {
    let recovery: ConfirmedSettingsRefresh
    try {
      recovery = await recoverUnexpectedEpoch()
      if (state.disposed) return { kind: 'settled', result: inactiveAdmission() }
    } catch {
      if (state.disposed) return { kind: 'settled', result: inactiveAdmission() }
      void queryClient.invalidateQueries({ queryKey: documentKey })
      return { kind: 'settled', result: deferredAdmission(update, deferred) }
    }

    const providerChange = claimProviderChange(recovery) || priorProviderChange
    if (recovery.snapshot.serverVersion.epoch !== update.snapshot.serverVersion.epoch) {
      state.retiredEpochs.add(update.snapshot.serverVersion.epoch)
      return {
        kind: 'settled',
        result: confirmedEvidenceAdmission(recovery.snapshot, update, providerChange),
      }
    }
    return { kind: 'continue', recoveredProviderChange: providerChange }
  }

  function applySameEpochUpdate(
    update: SettingsUpdate,
    recoveredProviderChange: boolean,
  ): SettingsAdmissionResult {
    if (state.disposed) return inactiveAdmission()
    if (state.retiredEpochs.has(update.snapshot.serverVersion.epoch)) {
      invalidateProviderQueries(recoveredProviderChange)
      return retiredAdmission()
    }

    let admitted = false
    let acknowledgedIntent: ActiveSettingsIntent | null = null
    let newlyAcknowledgedIntent: ActiveSettingsIntent | null = null
    let committed: SettingsSnapshot | undefined = currentConfirmed()

    host.batch(() => {
      queryClient.setQueryData<SettingsSnapshot>(documentKey, (cached) => {
        const live = cached ?? state.lastConfirmed
        if (state.disposed) {
          committed = live
          return undefined
        }
        if (shouldAdmit(live, update.snapshot)) {
          admitted = true
          committed = update.snapshot
          state.activeEpoch = update.snapshot.serverVersion.epoch
          state.lastConfirmed = update.snapshot
          return update.snapshot
        }
        committed = live
        if (live) state.activeEpoch = live.serverVersion.epoch
        return undefined
      })
      if (
        !state.disposed &&
        update.originMutationId &&
        committed?.serverVersion.epoch === update.snapshot.serverVersion.epoch
      ) {
        const acknowledgement = acknowledgeIntent(update.originMutationId)
        acknowledgedIntent = acknowledgement.intent
        newlyAcknowledgedIntent = acknowledgement.newlyAcknowledged
      }
    })

    invalidateProviderQueries(
      recoveredProviderChange ||
        providerInvalidationRequired(admitted, update, newlyAcknowledgedIntent),
    )

    return {
      acknowledgedIntent,
      admitted,
      recoveryPending: false,
      snapshot: committed ?? currentConfirmed(),
    }
  }

  async function recoverUnexpectedEpoch() {
    return queryClient.query({
      queryKey: recoveryKey,
      queryFn: ({ signal }) => refreshConfirmedWithEvidence(signal),
      staleTime: 0,
      gcTime: 0,
      retry: false,
    })
  }

  function shouldAdmit(current: SettingsSnapshot | undefined, incoming: SettingsSnapshot): boolean {
    if (!current) return true
    if (current.serverVersion.epoch !== incoming.serverVersion.epoch) return false

    return incoming.serverVersion.sequence > current.serverVersion.sequence
  }

  function retiredAdmission(): SettingsAdmissionResult {
    return {
      acknowledgedIntent: null,
      admitted: false,
      recoveryPending: false,
      snapshot: currentConfirmed(),
    }
  }

  function confirmedEvidenceAdmission(
    confirmed: SettingsSnapshot,
    update: SettingsUpdate,
    recoveredProviderChange: boolean,
  ): SettingsAdmissionResult {
    const intent = intentSatisfiedBySnapshot(update.originMutationId, confirmed)
    const acknowledgement = acknowledgeIntent(intent?.intentId)
    invalidateProviderQueries(
      recoveredProviderChange ||
        providerInvalidationRequired(false, undefined, acknowledgement.newlyAcknowledged),
    )

    return {
      acknowledgedIntent: acknowledgement.intent,
      admitted: false,
      recoveryPending: false,
      snapshot: confirmed,
    }
  }

  function intentSatisfiedBySnapshot(
    mutationId: string | undefined,
    snapshot: SettingsSnapshot,
  ): ActiveSettingsIntent | null {
    if (!mutationId) return null

    const intent = settingsIntentStore
      .getState()
      .active.find(
        (entry) =>
          matchesSettingsIntentScope(entry.patch, intentScope) && entry.intentId === mutationId,
      )
    if (!intent) return null

    const layer = snapshot.layers.find((candidate) => candidate.id === intent.patch.request.target)
    if (!layer) return null

    const reduction = applySettingsOperations(layer.raw, intent.patch.request.operations)
    return reduction.raw === layer.raw ? intent : null
  }

  function acknowledgeIntent(mutationId: string | undefined) {
    if (!mutationId) return { intent: null, newlyAcknowledged: null }
    const owned = settingsIntentStore
      .getState()
      .active.some(
        (entry) =>
          matchesSettingsIntentScope(entry.patch, intentScope) && entry.intentId === mutationId,
      )
    if (!owned) return { intent: null, newlyAcknowledged: null }

    const wasPending = settingsIntentStatus(mutationId) === 'pending'
    const intent = acknowledgeSettingsIntent(mutationId)
    return { intent, newlyAcknowledged: wasPending ? intent : null }
  }

  function deferredAdmission(
    update: SettingsUpdate,
    existing?: DeferredSettingsUpdate,
  ): SettingsAdmissionResult {
    if (state.disposed) return inactiveAdmission()
    const deferred = existing ?? createDeferredUpdate(update)
    if (!state.deferred.includes(deferred)) state.deferred.push(deferred)

    return {
      acknowledgedIntent: null,
      admitted: false,
      confirmation: deferred.confirmation,
      recoveryPending: true,
      snapshot: currentConfirmed(),
    }
  }

  function createDeferredUpdate(update: SettingsUpdate): DeferredSettingsUpdate {
    let resolve: (result: SettingsAdmissionResult) => void = () => undefined
    const confirmation = new Promise<SettingsAdmissionResult>((settle) => {
      resolve = settle
    })

    return { confirmation, resolve, update }
  }

  function scheduleDeferredAdmissions() {
    if (state.deferredScheduled || state.deferred.length === 0 || state.disposed) return

    state.deferredScheduled = true
    globalThis.setTimeout(() => {
      state.deferredScheduled = false
      if (state.disposed) return

      void drainDeferredAdmissions()
    }, 0)
  }

  async function drainDeferredAdmissions() {
    const deferred = state.deferred.splice(0)
    for (const entry of deferred) {
      const result = await admitUpdate(entry.update, entry)
      if (!result.recoveryPending) entry.resolve(result)
    }
  }

  function providerInvalidationRequired(
    admitted: boolean,
    update: SettingsUpdate | undefined,
    acknowledgedIntent: ActiveSettingsIntent | null,
  ) {
    if (
      acknowledgedIntent?.patch.request.operations.some(
        (operation) => operation.kind === 'provider.setEnabled',
      )
    ) {
      return true
    }

    return admitted && Boolean(update?.changedSettingIds.includes('providers.instances'))
  }

  function claimProviderChange(refreshed: ConfirmedSettingsRefresh) {
    const generation = refreshed.providerChangeGeneration
    if (generation === null) return false
    if (generation <= state.latestInvalidatedProviderReadGeneration) return false

    state.latestInvalidatedProviderReadGeneration = generation
    return true
  }

  function invalidateProviderQueries(required: boolean) {
    if (!required) return
    host.invalidateProviders()
  }

  function confirmedSnapshot() {
    return queryClient.getQueryData<SettingsSnapshot>(documentKey)
  }

  function currentConfirmed() {
    return confirmedSnapshot() ?? state.lastConfirmed
  }

  function providersChanged(previous: SettingsSnapshot, accepted: SettingsSnapshot) {
    return (
      JSON.stringify(previous.values['providers.instances']) !==
      JSON.stringify(accepted.values['providers.instances'])
    )
  }

  function retireActiveEpoch() {
    if (state.activeEpoch) state.retiredEpochs.add(state.activeEpoch)
  }

  return {
    beginRead,
    observeInitial,
    selectCommittedSnapshot,
    admitMutationResult,
    admitEvent,
    admitRawResult,
    admitProviderSecretResult,
    refreshConfirmed,
    reset,
  }
}
