import {
  hashKey,
  notifyManager,
  type QueryClient,
  type MutationOptions,
} from '@tanstack/query-core'
import { createStore, type StoreApi } from 'zustand/vanilla'
import { elapsedMs, nowMs } from '@workspace/utils/timing'
import {
  DEFAULT_SETTING_VALUES,
  errorNumberField,
  errorStringField,
  type ProviderSecretMutationRequest,
  type ProviderSecretMutationResult,
  type SettingsMutationRequest,
  type SettingsMutationResult,
  type SettingsOperation,
  type SettingsRawWriteRequest,
  type SettingsRawWriteResult,
  type SettingsSnapshot,
  type SettingsValues,
  type SettingsWriteTarget,
} from '@workspace/contracts'

import type { Client } from '../transport/client'
import {
  activeSettingsIntentsFor,
  discardFailedSettingsIntent,
  discardSettingsIntent,
  failSettingsIntent,
  failedSettingsIntentsFor,
  markSettingsIntentTransportStarted,
  retrySettingsIntent,
  settingsIntentStatus,
  settingsIntentStore,
  settingsIntentTransportStartedAt,
  settleSettingsIntentTransport,
  submitSettingsIntent,
  type ActiveSettingsIntent,
  type FailedSettingsIntent,
  type SettingsIntentScope,
  type SettingsSubmission,
} from './intent-store'
import {
  settingsResultRequiresActiveEpochRetry,
  settingsRetryDelay,
  shouldRetrySettingsTransport,
} from './mutation-policy'
import { settingsMutationKeys } from './mutation-keys'
import { projectSettings, type SettingsProjection } from './projection'
import { settingsKeys } from './query-keys'
import { readSettings } from './read'
import {
  createSettingsSnapshotAdmission,
  type SettingsAdmissionResult,
  type SettingsReadOptions,
} from './snapshot-admission'
import {
  superviseSettingsStream,
  type SettingsStreamDependencies,
  type SettingsStreamLogLevel,
  type SettingsStreamStop,
} from './stream'
import { settingsInvariantError } from './structured-errors'
import { writeProviderSecret, writeSettings, writeSettingsText } from './write'

let nextOwnerGeneration = 0

export type SettingsWriteSuccessInfo = {
  readonly admission: SettingsAdmissionResult
  readonly entry: ActiveSettingsIntent
  readonly result: SettingsMutationResult
  readonly startedAt: number
}

export type SettingsWriteErrorInfo = {
  readonly acknowledged: boolean
  readonly cancelled: boolean
  readonly entry: ActiveSettingsIntent
  readonly error: unknown
  readonly failed: FailedSettingsIntent | null
  readonly startedAt: number
}

export type SettingsRawWriteOutcome = {
  readonly admission: SettingsAdmissionResult
  readonly result: SettingsRawWriteResult
}

export type SettingsOwnerState<
  TSnapshot extends SettingsSnapshot | undefined = SettingsSnapshot | undefined,
> = {
  readonly snapshot: TSnapshot
  readonly streamStop: SettingsStreamStop | null
  readonly projection: TSnapshot extends SettingsSnapshot
    ? SettingsProjection
    : SettingsProjection | undefined
  readonly pendingCount: number
  readonly failures: readonly FailedSettingsIntent[]
}

export type SettingsOwnerOptions = {
  readonly queryClient: QueryClient
  readonly environmentId: string
  readonly client?: Client
  readonly getClient?: () => Client
  readonly initialSnapshot?: SettingsSnapshot
  readonly instanceId?: string
  readonly batch?: (operation: () => void) => void
  readonly fetch?: (
    signal?: AbortSignal,
    options?: SettingsReadOptions,
  ) => Promise<SettingsSnapshot>
  readonly writeSemantic?: (
    request: SettingsMutationRequest,
    signal?: AbortSignal,
  ) => Promise<SettingsMutationResult>
  readonly writeRawText?: (
    request: SettingsRawWriteRequest,
    signal?: AbortSignal,
  ) => Promise<SettingsRawWriteResult>
  readonly writeSecret?: (
    request: ProviderSecretMutationRequest,
    signal?: AbortSignal,
  ) => Promise<ProviderSecretMutationResult>
  readonly assertWritable?: () => void
  readonly isCurrentOwner?: () => boolean
  readonly invalidateProviders?: () => void
  readonly onSnapshotObserved?: (snapshot: SettingsSnapshot) => void
  readonly onSuperseded?: (mutationIds: readonly string[]) => void
  readonly onWriteTransportError?: (
    entry: ActiveSettingsIntent,
    startedAt: number,
    error: unknown,
  ) => void
  readonly onWriteSuccess?: (info: SettingsWriteSuccessInfo) => void
  readonly onWriteError?: (info: SettingsWriteErrorInfo) => void
  readonly onStreamStopped?: (stop: SettingsStreamStop) => void
  readonly record?: (
    event: Readonly<Record<string, unknown>> & { readonly level?: SettingsStreamLogLevel },
  ) => void
}

export type ReadySettingsOwner = SettingsOwner<SettingsSnapshot>

export function createSettingsOwner(
  options: SettingsOwnerOptions & { readonly initialSnapshot: SettingsSnapshot },
): SettingsOwner<SettingsSnapshot>
export function createSettingsOwner(
  options: SettingsOwnerOptions,
): SettingsOwner<SettingsSnapshot | undefined>
export function createSettingsOwner(options: SettingsOwnerOptions) {
  return new SettingsOwner(options)
}

export class SettingsOwner<
  TSnapshot extends SettingsSnapshot | undefined = SettingsSnapshot | undefined,
> {
  readonly queryClient: QueryClient
  readonly environmentId: string
  readonly generation: number
  readonly documentKey: ReturnType<typeof settingsKeys.document>
  readonly intentScope: SettingsIntentScope
  /** What the owner publishes; components select from it with `useStore`. */
  readonly store: StoreApi<SettingsOwnerState<TSnapshot>>

  private readonly documentHash: string
  private readonly controller = new AbortController()
  private readonly admission
  private readonly options: SettingsOwnerOptions
  private readonly innerStore: StoreApi<SettingsOwnerState<TSnapshot>>
  private readonly pendingSecrets = new Map<string, ProviderSecretMutationRequest>()
  private streamController: AbortController | null = null
  private streamStop: SettingsStreamStop | null = null
  private frozenConfirmed: SettingsSnapshot | undefined = undefined
  private lastConfirmed: SettingsSnapshot | undefined = undefined
  private lastActive: readonly ActiveSettingsIntent[] = []
  private lastFailed: readonly FailedSettingsIntent[] = []
  private lastStreamStop: SettingsStreamStop | null = null
  private lastProjection: SettingsProjection | undefined = undefined
  private cachedState: SettingsOwnerState<TSnapshot>
  private listenerCount = 0
  private unsubscribeQuery: (() => void) | null = null
  private unsubscribeIntents: (() => void) | null = null
  private paused = false
  private disposed = false

  constructor(options: SettingsOwnerOptions) {
    this.options = options
    this.queryClient = options.queryClient
    this.environmentId = options.environmentId
    nextOwnerGeneration += 1
    this.generation = nextOwnerGeneration
    this.documentKey = settingsKeys.document(options.environmentId)
    this.documentHash = hashKey(this.documentKey)
    this.intentScope = {
      owner: options.queryClient,
      environmentId: options.environmentId,
      ownerGeneration: this.generation,
    }

    this.admission = createSettingsSnapshotAdmission({
      queryClient: options.queryClient,
      environmentId: options.environmentId,
      ownerGeneration: this.generation,
      batch: options.batch ?? notifyManager.batch,
      fetch: (signal, readOptions) => this.executeFetch(signal, readOptions),
      invalidateProviders: () => this.options.invalidateProviders?.(),
      onSnapshotObserved: (snapshot) => this.options.onSnapshotObserved?.(snapshot),
    })

    if (options.initialSnapshot) {
      const accepted = this.admission.observeInitial(options.initialSnapshot)
      this.queryClient.setQueryData(this.documentKey, accepted)
      this.frozenConfirmed = accepted
    }

    this.cachedState = this.buildState(
      this.readConfirmed(),
      activeSettingsIntentsFor(this.intentScope),
      failedSettingsIntentsFor(this.intentScope),
    )
    this.innerStore = createStore<SettingsOwnerState<TSnapshot>>(() => this.cachedState)
    this.store = this.createLazyStore()
  }

  get isDisposed() {
    return this.disposed
  }

  getSnapshot = (): SettingsOwnerState<TSnapshot> => this.store.getState()

  readSettingsMirror = (): SettingsValues => {
    const confirmed = this.readConfirmed()
    return confirmed ? confirmed.values : DEFAULT_SETTING_VALUES
  }

  subscribe = (listener: () => void) => this.store.subscribe(() => listener())

  documentQueryOptions() {
    return {
      queryKey: this.documentKey,
      staleTime: Number.POSITIVE_INFINITY,
      queryFn: ({ signal }: { readonly signal?: AbortSignal }) => this.readDocument(signal),
      structuralSharing: (oldData: unknown, newData: unknown) =>
        this.admission.selectCommittedSnapshot(
          oldData as SettingsSnapshot | undefined,
          newData as SettingsSnapshot,
        ),
    } as const
  }

  async readDocument(signal?: AbortSignal): Promise<SettingsSnapshot> {
    const requestSignal = this.linkSignal(signal)
    requestSignal.throwIfAborted()
    this.assertActive()
    const token = this.admission.beginRead()
    const snapshot = await this.executeFetch(requestSignal)
    requestSignal.throwIfAborted()
    this.assertActive()
    return this.admission.observeInitial(snapshot, token)
  }

  start(
    overrides: Partial<SettingsStreamDependencies> = {},
    stopped?: (stop: SettingsStreamStop) => void,
  ): () => void {
    if (this.controller.signal.aborted) return () => undefined
    if (this.streamController && !this.streamController.signal.aborted) {
      const active = this.streamController
      return () => this.stopStreamController(active)
    }
    const streamController = new AbortController()
    this.streamController = streamController
    if (this.streamStop) {
      this.streamStop = null
      this.publish()
    }
    void this.superviseStream(streamController.signal, overrides, (stop) => {
      if (this.streamController === streamController) this.streamController = null
      stopped?.(stop)
    })
    return () => this.stopStreamController(streamController)
  }

  stopStream() {
    const active = this.streamController
    this.streamController = null
    active?.abort()
  }

  superviseStream(
    signal: AbortSignal,
    overrides: Partial<SettingsStreamDependencies> = {},
    stopped?: (stop: SettingsStreamStop) => void,
  ): Promise<void> {
    if (this.controller.signal.aborted || signal.aborted) return Promise.resolve()
    const linked = this.linkSignal(signal)
    return superviseSettingsStream(
      linked,
      {
        getClient: () => this.resolveClient(),
        admission: this.admission,
        record: (event) =>
          this.options.record?.(
            this.options.instanceId ? { ...event, instanceId: this.options.instanceId } : event,
          ),
        stopped: (stop) => {
          this.streamStop = stop
          this.publish()
          stopped?.(stop)
          this.options.onStreamStopped?.(stop)
        },
      },
      overrides,
    )
  }

  refresh = async (signal?: AbortSignal, options?: SettingsReadOptions) => {
    const requestSignal = this.linkSignal(signal)
    requestSignal.throwIfAborted()
    this.assertActive()
    const snapshot = await this.admission.refreshConfirmed(requestSignal, options)
    requestSignal.throwIfAborted()
    this.assertActive()
    return snapshot
  }

  submit = (
    target: SettingsWriteTarget,
    operations: readonly SettingsOperation[],
    initiator?: string,
  ): SettingsSubmission => {
    if (!this.isActive()) return { kind: 'noop' }
    this.options.assertWritable?.()
    const { entry, supersededMutationIds } = submitSettingsIntent(
      this.intentScope,
      target,
      operations,
      initiator,
    )
    if (supersededMutationIds.length > 0) this.options.onSuperseded?.(supersededMutationIds)
    this.enqueue(entry)
    return { kind: 'submitted', mutationId: entry.intentId, settled: entry.settled }
  }

  runRawSave<T>(
    target: SettingsWriteTarget,
    documentKey: string | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    this.assertActive()
    return this.executeMutation(
      {
        mutationKey: settingsMutationKeys.rawSave(this.environmentId, target, documentKey),
        scope: { id: settingsMutationKeys.rawSaveScope(this.environmentId) },
        mutationFn: () => {
          this.assertActive()
          return run()
        },
      },
      undefined,
    )
  }

  async commitRawWrite(input: {
    readonly target: SettingsWriteTarget
    readonly text: string
    readonly baseRevision: string
    readonly writeId?: string
    readonly signal?: AbortSignal
  }): Promise<SettingsRawWriteOutcome> {
    const requestSignal = this.linkSignal(input.signal)
    requestSignal.throwIfAborted()
    this.assertActive()
    this.options.assertWritable?.()
    const result = await this.executeWriteRawText(
      {
        writeId: input.writeId ?? globalThis.crypto.randomUUID(),
        target: input.target,
        text: input.text,
        baseRevision: input.baseRevision,
      },
      requestSignal,
    )
    requestSignal.throwIfAborted()
    this.assertActive()
    const initial = await this.admission.admitRawResult(result)
    const admission =
      initial.recoveryPending && initial.confirmation ? await initial.confirmation : initial
    return { result, admission }
  }

  writeRaw = (
    target: SettingsWriteTarget,
    text: string,
    baseRevision: string,
    signal?: AbortSignal,
    options?: { readonly writeId?: string; readonly documentKey?: string },
  ): Promise<SettingsRawWriteOutcome> => {
    return this.runRawSave(target, options?.documentKey, () =>
      this.commitRawWrite({
        target,
        text,
        baseRevision,
        writeId: options?.writeId,
        signal,
      }),
    )
  }

  writeProviderSecret = (
    request: ProviderSecretMutationRequest,
    signal?: AbortSignal,
  ): Promise<ProviderSecretMutationResult> => {
    this.assertActive()
    const mutationKey = settingsMutationKeys.providerSecret(
      this.environmentId,
      request.target,
      request.providerInstanceId,
    )
    const secretId = globalThis.crypto.randomUUID()
    this.pendingSecrets.set(secretId, request)
    // Keep any credential value out of TanStack Query mutation variables, options, and cache state.
    const variables = {
      action: request.action,
      providerInstanceId: request.providerInstanceId,
      target: request.target,
      variableName: request.variableName,
    }
    return this.executeMutation(
      {
        mutationKey,
        scope: {
          id: settingsMutationKeys.providerSecretScope(
            this.environmentId,
            request.target,
            request.providerInstanceId,
          ),
        },
        mutationFn: this.createProviderSecretMutationFn(secretId, signal),
        onSettled: () => {
          this.pendingSecrets.delete(secretId)
        },
      },
      variables,
    )
  }

  retry = (mutationId: string) => {
    if (
      !this.isActive() ||
      !failedSettingsIntentsFor(this.intentScope).some((entry) => entry.intentId === mutationId)
    ) {
      return
    }
    const entry = retrySettingsIntent(mutationId)
    if (entry) this.enqueue(entry)
  }

  discard = (mutationId: string) => {
    if (
      !failedSettingsIntentsFor(this.intentScope).some((entry) => entry.intentId === mutationId)
    ) {
      return
    }
    discardFailedSettingsIntent(mutationId)
    if (this.paused) this.publishForced()
  }

  pause() {
    if (this.paused) return
    this.frozenConfirmed = this.readConfirmed()
    this.paused = true
    this.pendingSecrets.clear()
    this.stopStream()
    this.controller.abort()
    this.detachListeners()
    for (const entry of activeSettingsIntentsFor(this.intentScope)) {
      discardSettingsIntent(entry.intentId)
    }
    this.publishForced()
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.pause()
    this.admission.reset()
    void this.queryClient.cancelQueries({ queryKey: this.documentKey, exact: true })
    for (const entry of failedSettingsIntentsFor(this.intentScope)) {
      discardFailedSettingsIntent(entry.intentId)
    }
    this.cachedState = this.buildState(this.frozenConfirmed, [], [])
  }

  private createLazyStore(): StoreApi<SettingsOwnerState<TSnapshot>> {
    return {
      getState: () => {
        if (this.listenerCount > 0 || this.paused) return this.innerStore.getState()
        return this.syncCachedState()
      },
      getInitialState: () => this.innerStore.getInitialState(),
      setState: this.innerStore.setState,
      subscribe: (listener) => {
        if (this.listenerCount === 0 && !this.paused && !this.disposed) {
          this.innerStore.setState(this.syncCachedState(), true)
          this.attachListeners()
        }
        this.listenerCount += 1
        const unsubscribe = this.innerStore.subscribe(listener)
        let active = true
        return () => {
          if (!active) return
          active = false
          unsubscribe()
          this.listenerCount -= 1
          if (this.listenerCount === 0) this.detachListeners()
        }
      },
    }
  }

  private attachListeners() {
    if (this.unsubscribeQuery || this.paused || this.disposed) return
    this.unsubscribeQuery = this.queryClient.getQueryCache().subscribe((event) => {
      if (event.query.queryHash !== this.documentHash) return
      this.publish()
    })
    this.unsubscribeIntents = settingsIntentStore.subscribe(() => this.publish())
  }

  private detachListeners() {
    this.unsubscribeQuery?.()
    this.unsubscribeQuery = null
    this.unsubscribeIntents?.()
    this.unsubscribeIntents = null
  }

  private stopStreamController(controller: AbortController) {
    if (this.streamController === controller) this.streamController = null
    controller.abort()
  }

  private readConfirmed(): SettingsSnapshot | undefined {
    if (this.paused) return this.frozenConfirmed
    const cached = this.queryClient.getQueryData<SettingsSnapshot>(this.documentKey)
    if (cached !== undefined) this.frozenConfirmed = cached
    return cached
  }

  private syncCachedState(): SettingsOwnerState<TSnapshot> {
    const confirmed = this.readConfirmed()
    const active = activeSettingsIntentsFor(this.intentScope)
    const failed = failedSettingsIntentsFor(this.intentScope)
    if (
      confirmed === this.lastConfirmed &&
      this.streamStop === this.lastStreamStop &&
      sameIntentList(active, this.lastActive) &&
      sameIntentList(failed, this.lastFailed)
    ) {
      return this.cachedState
    }
    this.cachedState = this.buildState(confirmed, active, failed)
    return this.cachedState
  }

  private buildState(
    confirmed: SettingsSnapshot | undefined,
    active: readonly ActiveSettingsIntent[],
    failed: readonly FailedSettingsIntent[],
  ): SettingsOwnerState<TSnapshot> {
    const projectionChanged =
      confirmed !== this.lastConfirmed || !sameIntentList(active, this.lastActive)
    if (projectionChanged) {
      this.lastProjection = confirmed ? projectSettings(confirmed, active) : undefined
    }
    this.lastConfirmed = confirmed
    this.lastActive = active
    this.lastFailed = failed
    this.lastStreamStop = this.streamStop
    return {
      snapshot: confirmed as TSnapshot,
      streamStop: this.streamStop,
      projection: this.lastProjection as SettingsOwnerState<TSnapshot>['projection'],
      pendingCount: active.filter((entry) => entry.status === 'pending').length,
      failures: failed,
    }
  }

  private publish() {
    if (this.disposed || this.paused) return
    const previous = this.cachedState
    const next = this.syncCachedState()
    if (next === previous) return
    this.innerStore.setState(next, true)
  }

  private publishForced() {
    if (this.disposed) return
    const failed = failedSettingsIntentsFor(this.intentScope)
    this.cachedState = this.buildState(this.frozenConfirmed, [], failed)
    this.innerStore.setState(this.cachedState, true)
  }

  private enqueue(entry: ActiveSettingsIntent) {
    if (!this.isActive()) return
    void this.executeMutation(
      {
        mutationKey: settingsMutationKeys.write(
          this.environmentId,
          entry.patch.request.target,
          entry.patch.request.operations,
        ),
        scope: { id: settingsMutationKeys.writeScope(this.environmentId) },
        mutationFn: (active: ActiveSettingsIntent) => this.applySemantic(active),
        onSuccess: ({ admission, result, startedAt }, active) => {
          this.handleWriteSuccess(active, result, admission, startedAt)
        },
        onError: (error, active) => {
          this.handleWriteError(active, error)
        },
        onSettled: (_result, _error, active) => {
          settleSettingsIntentTransport(active.intentId)
        },
        retry: (failureCount, error) =>
          this.isActive() && shouldRetrySettingsTransport(failureCount, error),
        retryDelay: settingsRetryDelay,
      },
      entry,
    ).catch(() => undefined)
  }

  private async applySemantic(entry: ActiveSettingsIntent) {
    this.assertActive()
    const startedAt = markSettingsIntentTransportStarted(entry.intentId, nowMs())
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        this.assertActive()
        const result = await this.executeWriteSemantic(entry.patch.request, this.controller.signal)
        this.assertActive()
        const initial = await this.admission.admitMutationResult(result)
        const admission =
          initial.recoveryPending && initial.confirmation ? await initial.confirmation : initial
        if (!settingsResultRequiresActiveEpochRetry(result, admission)) {
          return { admission, result, startedAt }
        }
      }
      throw settingsInvariantError('Settings mutation could not establish an active epoch')
    } catch (error) {
      try {
        if (this.isActive() && errorStringField(error, 'code') === 'settings.KEYBINDINGS_STALE') {
          await this.refresh()
        }
      } finally {
        if (this.isActive()) this.options.onWriteTransportError?.(entry, startedAt, error)
      }
      throw error
    }
  }

  private createProviderSecretMutationFn(secretId: string, signal?: AbortSignal) {
    return async () => {
      const request = this.pendingSecrets.get(secretId)
      this.pendingSecrets.delete(secretId)
      const requestSignal = this.linkSignal(signal)
      requestSignal.throwIfAborted()
      this.assertActive()
      if (!request) throw settingsInvariantError('Provider secret payload was already consumed')
      this.options.assertWritable?.()
      const result = await this.executeWriteProviderSecret(request, requestSignal)
      requestSignal.throwIfAborted()
      this.assertActive()
      const initial = await this.admission.admitProviderSecretResult(result)
      if (initial.recoveryPending && initial.confirmation) await initial.confirmation
      return result
    }
  }

  private handleWriteSuccess(
    entry: ActiveSettingsIntent,
    result: SettingsMutationResult,
    admission: SettingsAdmissionResult,
    startedAt: number,
  ) {
    if (this.options.onWriteSuccess) {
      this.options.onWriteSuccess({ admission, entry, result, startedAt })
      return
    }
    this.recordWrite(entry, startedAt, 'acknowledged')
  }

  private handleWriteError(entry: ActiveSettingsIntent, error: unknown) {
    const startedAt = settingsIntentTransportStartedAt(entry.intentId) ?? entry.enqueuedAt
    const acknowledged = settingsIntentStatus(entry.intentId) === 'acknowledged'
    const cancelled = !this.isActive()
    const failed = acknowledged || cancelled ? null : failSettingsIntent(entry.intentId, error)
    if (this.options.onWriteError) {
      this.options.onWriteError({ acknowledged, cancelled, entry, error, failed, startedAt })
      return
    }
    this.recordWrite(entry, startedAt, cancelled ? 'cancelled' : 'failed', error)
  }

  private isActive(): boolean {
    if (this.disposed || this.paused || this.controller.signal.aborted) return false
    return this.options.isCurrentOwner ? this.options.isCurrentOwner() : true
  }

  private assertActive(): void {
    if (!this.isActive() && !this.controller.signal.aborted) this.controller.abort()
    this.controller.signal.throwIfAborted()
  }

  private recordWrite(
    entry: ActiveSettingsIntent,
    startedAt: number,
    outcome: string,
    error?: unknown,
  ) {
    this.options.record?.({
      action: 'settings.write',
      area: 'settings',
      ...(this.options.instanceId ? { instanceId: this.options.instanceId } : {}),
      mutationId: entry.intentId,
      target: entry.patch.request.target,
      operationCount: entry.patch.request.operations.length,
      durationMs: elapsedMs(startedAt),
      outcome,
      errorCode: errorStringField(error, 'code'),
      errorStatus: errorNumberField(error, 'status') ?? errorNumberField(error, 'statusCode'),
    })
  }

  private executeMutation<TData, TVariables>(
    options: MutationOptions<TData, unknown, TVariables, unknown>,
    variables: TVariables,
  ): Promise<TData> {
    return this.queryClient.getMutationCache().build(this.queryClient, options).execute(variables)
  }

  private resolveClient(): Client {
    if (this.options.getClient) return this.options.getClient()
    if (this.options.client) return this.options.client
    throw settingsInvariantError('Settings owner requires a client')
  }

  private executeFetch(signal?: AbortSignal, options?: SettingsReadOptions) {
    if (this.options.fetch) return this.options.fetch(signal, options)
    return readSettings({ client: this.resolveClient(), signal })
  }

  private executeWriteSemantic(request: SettingsMutationRequest, signal?: AbortSignal) {
    if (this.options.writeSemantic) return this.options.writeSemantic(request, signal)
    return writeSettings({ client: this.resolveClient(), request, signal })
  }

  private executeWriteRawText(request: SettingsRawWriteRequest, signal?: AbortSignal) {
    if (this.options.writeRawText) return this.options.writeRawText(request, signal)
    return writeSettingsText({ client: this.resolveClient(), request, signal })
  }

  private executeWriteProviderSecret(request: ProviderSecretMutationRequest, signal?: AbortSignal) {
    if (this.options.writeSecret) return this.options.writeSecret(request, signal)
    return writeProviderSecret({ client: this.resolveClient(), request, signal })
  }

  private linkSignal(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([this.controller.signal, signal]) : this.controller.signal
  }
}

function sameIntentList<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}
