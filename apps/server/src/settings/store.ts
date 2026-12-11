import { createHash, randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import {
  applySettingsOperations,
  descriptorFor,
  errorNumberField,
  errorStringField,
  isSettingId,
  jsonEqual,
  layerAllowsScope,
  resolveSettings,
  SETTING_IDS,
  type CollaborationSecretRef,
  type ProviderInstanceConfig,
  type ProviderSecretMutationRequest,
  type ProviderSecretMutationResult,
  type SettingId,
  type SettingsDiagnostic,
  type SettingsEvent,
  type SettingsLayer,
  type SettingsLayerId,
  type SettingsLayerSnapshot,
  type SettingsMutationRequest,
  type SettingsMutationResult,
  type SettingsOperation,
  type SettingsRawWriteRequest,
  type SettingsRawWriteResult,
  type SettingsServerVersion,
  type SettingsSnapshot,
  type SettingsValues,
  type SettingsWriteTarget,
} from '@workspace/contracts'
import { isRecord } from '@workspace/utils/objects'
import * as v from 'valibot'
import { AsyncQueue } from '../async-queue'
import {
  isEvlogError,
  operatorErrorSummary,
  recordProcessWarning,
  recordRequestContext,
  recordRequestWarning,
} from '../observability'
import {
  discardStagedSettingsFile,
  editSettingsText,
  parseSettingsDocumentWithRoot,
  stageSettingsFile,
  tryCommitStagedSettingsFile,
  type DocumentEdit,
  type StagedSettingsFile,
} from './json-document'
import {
  SettingsFileLayer,
  type LayerChange,
  type LayerContents,
  type LayerWriteContext,
  type SettingsLayerReader,
} from './layer'
import { settingsPaths, type SettingsPathOptions } from './paths'
import { removedSettingsDiagnostics } from './retired'
import {
  applyProviderSecrets,
  findSubmittedRawProviderCredential,
  findSubmittedSeedCredential,
  maskProviderSecrets,
  providerEnvSecretRef,
  SECRET_FILE_MODE,
  SecretStore,
  type SecretRef,
  type ServerSecretRef,
} from './secrets'
import {
  rawRevisionStaleError,
  settingsErrors,
  settingsWriteContendedError,
  type SettingsRevisionMismatch,
  type SettingsWriteContentionContext,
} from './structured-errors'
import { canonicalSettingsPathSync, withSettingsWriteCoordinator } from './write-coordinator'

const PROVIDER_INSTANCES = 'providers.instances' as const
const EVERY_SECRET_REF = { has: () => true } as unknown as ReadonlySet<SecretRef>
const DEFAULT_RECEIPT_LIMIT = 512
/** Initial attempt plus one refresh on an external writer before returning a conflict. */
const DEFAULT_REBASE_ATTEMPTS = 2
const DEFAULT_REBASE_BUDGET_MS = 2_000

type SettingsWriteStageContext = {
  readonly attempt: number
  readonly id: string
  readonly kind: 'raw' | 'secret' | 'semantic'
  readonly staged: StagedSettingsFile
  readonly target: SettingsWriteTarget | 'secrets'
}

type SettingsWriteCommitContext = {
  readonly attempt: number
  readonly destination: string
  readonly id: string
  readonly kind: 'raw' | 'secret' | 'semantic'
  readonly revision: string
  readonly target: SettingsWriteTarget | 'secrets'
}

export type SettingsWriteHooks = {
  readonly afterCommit?: (context: SettingsWriteCommitContext) => void | Promise<void>
  readonly afterStage?: (context: SettingsWriteStageContext) => void | Promise<void>
}

export type SettingsStoreOptions = SettingsPathOptions & {
  /** Test seam for deterministic watcher read failures. */
  readonly layerReader?: SettingsLayerReader
  readonly policy?: Record<string, unknown>
  readonly receiptLimit?: number
  readonly rebaseAttempts?: number
  readonly rebaseBudgetMs?: number
  readonly watch?: boolean
  readonly writeHooks?: SettingsWriteHooks
}

type WriteKind = 'raw' | 'semantic'

type WriteReceipt = {
  readonly appliedVersion: SettingsServerVersion
  readonly changedSettingIds: readonly SettingId[]
  readonly fingerprint: string
  readonly kind: WriteKind
}

type WriteMetrics = {
  readonly coordinatorWaitMs: number
  readonly rebaseAttempts: number
}

type WriteExecution = {
  readonly metrics: WriteMetrics
  readonly receipt: WriteReceipt
  readonly snapshot: SettingsSnapshot
}

type IdempotentWrite = WriteExecution & {
  readonly duplicate: boolean
}

type InFlightWrite = {
  readonly fingerprint: string
  readonly kind: WriteKind
  readonly promise: Promise<WriteExecution>
}

type PreparedReduction = {
  readonly changedSettingIds: readonly SettingId[]
  readonly edits: readonly DocumentEdit[]
}

type PreparedRawDocument = {
  readonly registeredSettingIds: readonly SettingId[]
  readonly text: string
}

type AttemptState = {
  rebases: number
  lastRevisionMismatch: SettingsRevisionMismatch | null
}

type StagedCommitOutcome =
  | { readonly kind: 'committed'; readonly revision: string }
  | { readonly foundRevision: string | null; readonly kind: 'revision-mismatch' }

/** Server-authoritative settings over layered JSON files and an independent secret file. */
export class SettingsStore {
  private readonly epoch = randomUUID()
  private readonly inFlightWrites = new Map<string, InFlightWrite>()
  private readonly listeners = new Set<(event: SettingsEvent) => void>()
  private readonly policy: Record<string, unknown>
  private readonly rebaseAttempts: number
  private readonly rebaseBudgetMs: number
  private readonly receiptLimit: number
  private readonly receipts = new Map<string, WriteReceipt>()
  private readonly secretStore: SecretStore
  private readonly secretsPath: string
  private readonly user: SettingsFileLayer
  private readonly watchEnabled: boolean
  private readonly workspace: SettingsFileLayer | null
  private readonly writeHooks: SettingsWriteHooks

  private readonly pendingRemovedDiagnostics: SettingsDiagnostic[] = []
  private cachedSnapshot: SettingsSnapshot | null = null
  private closed = false
  private resolved: SettingsValues | null = null
  private secretRefs: ReadonlySet<SecretRef> = new Set()
  private nonEmptySecretRefs: ReadonlySet<SecretRef> = new Set()
  private secretRefsStale = false
  private pruningEnabled = false
  private sequence = 0
  private streamSubscribers = 0
  private watching = false

  constructor(options: SettingsStoreOptions) {
    const paths = settingsPaths(options)
    const secretsPath = canonicalSettingsPathSync(paths.secrets)

    this.secretsPath = secretsPath
    this.user = new SettingsFileLayer(
      'user',
      paths.user,
      options.layerReader,
      (keys) => this.pendingRemovedDiagnostics.push(...removedSettingsDiagnostics(keys)),
      () => this.pruningEnabled,
    )
    this.workspace = paths.workspace
      ? new SettingsFileLayer('workspace', paths.workspace, options.layerReader)
      : null
    this.secretStore = new SecretStore(secretsPath)
    this.policy = options.policy ?? {}
    this.receiptLimit = positiveInteger(options.receiptLimit, DEFAULT_RECEIPT_LIMIT)
    this.rebaseAttempts = positiveInteger(options.rebaseAttempts, DEFAULT_REBASE_ATTEMPTS)
    this.rebaseBudgetMs = positiveNumber(options.rebaseBudgetMs, DEFAULT_REBASE_BUDGET_MS)
    this.watchEnabled = options.watch !== false
    this.writeHooks = options.writeHooks ?? {}

    for (const layer of this.fileLayers()) layer.loadSync()
    this.loadSecretRefsAtStartup(secretsPath)
  }

  /** Arms file watchers when enabled; kept out of construction so ports connect first. */
  start(): void {
    if (this.closed || this.watching || !this.watchEnabled) return

    this.watching = true
    try {
      for (const layer of this.fileLayers()) {
        layer.watch((change) => this.publishLayerChange(change))
      }
    } catch (error) {
      this.watching = false
      for (const layer of this.fileLayers()) layer.close()
      throw error
    }
  }

  /** Application startup cleanup is separate from read-only construction. */
  pruneUnknownUserSettingsSync(): void {
    this.pruningEnabled = true
    const change = this.user.pruneUnknownSettingsSync()
    if (change) this.publishLayerChange(change)
  }

  snapshot(): SettingsSnapshot {
    if (this.cachedSnapshot) return this.cachedSnapshot

    const resolution = resolveSettings(this.layers(), { previous: this.resolved ?? undefined })
    this.resolved = resolution.values
    this.cachedSnapshot = {
      values: {
        ...resolution.values,
        [PROVIDER_INSTANCES]: maskProviderSecrets(
          resolution.values[PROVIDER_INSTANCES],
          this.maskingRefs(),
        ),
      },
      diagnostics: [...resolution.diagnostics],
      layers: this.layerSnapshots(),
      serverVersion: this.serverVersion(),
    }

    return this.cachedSnapshot
  }

  snapshotForClient(): SettingsSnapshot {
    const snapshot = this.snapshot()
    if (this.pendingRemovedDiagnostics.length === 0) return snapshot

    return {
      ...snapshot,
      diagnostics: snapshot.diagnostics.concat(this.pendingRemovedDiagnostics.splice(0)),
    }
  }

  async providerInstancesForSpawn(): Promise<SettingsValues[typeof PROVIDER_INSTANCES]> {
    const secrets = await this.secretStore.read()

    return applyProviderSecrets(this.snapshot().values[PROVIDER_INSTANCES], secrets)
  }

  providerInstancesForSpawnSync(): SettingsValues[typeof PROVIDER_INSTANCES] {
    return applyProviderSecrets(
      this.snapshot().values[PROVIDER_INSTANCES],
      this.secretStore.readSync(),
    )
  }

  /** Last accepted nonempty key presence; cache-only reads survive reload and shutdown. */
  hasServerSecret(ref: ServerSecretRef): boolean {
    return this.nonEmptySecretRefs.has(ref)
  }

  async readSecret(ref: ServerSecretRef | CollaborationSecretRef): Promise<string | null> {
    return (await this.secretStore.read()).get(ref) ?? null
  }

  async ensureSecret(ref: ServerSecretRef, create: () => string): Promise<string> {
    return withSettingsWriteCoordinator(this.secretsPath, (lease) =>
      this.ensureSecretCoordinated(ref, create, lease.waitMs),
    )
  }

  private async ensureSecretCoordinated(
    ref: ServerSecretRef,
    create: () => string,
    coordinatorWaitMs: number,
  ): Promise<string> {
    let createdValue: string | undefined
    for (let attempt = 1; attempt <= this.rebaseAttempts; attempt += 1) {
      const existing = (await this.secretStore.read()).get(ref)
      if (existing) {
        if (!this.nonEmptySecretRefs.has(ref)) this.reloadSecretRefs()
        return existing
      }

      createdValue ??= create()
      const committed = await this.tryWriteServerSecret(ref, createdValue, attempt)
      if (committed) return createdValue
    }

    throw settingsErrors.SERVER_SECRET_CONTENDED({
      internal: {
        coordinatorWaitMs,
        file: 'secrets',
        operation: 'ensure-secret',
        ref,
      },
    })
  }

  private async tryWriteServerSecret(
    ref: ServerSecretRef,
    value: string,
    attempt: number,
  ): Promise<boolean> {
    const prepared = await this.secretStore.prepare(new Map([[ref, value]]))
    if (!prepared.changed) {
      this.reloadSecretRefs()
      return true
    }

    const outcome = await this.commitStagedFile({
      attempt,
      destination: this.secretsPath,
      expectedRevision: prepared.expectedRevision,
      id: ref,
      kind: 'secret',
      mode: SECRET_FILE_MODE,
      target: 'secrets',
      text: prepared.text,
    })
    if (outcome.kind !== 'committed') return false

    this.reloadSecretRefs()
    return true
  }

  async writeProviderSecret(
    request: ProviderSecretMutationRequest,
    signal?: AbortSignal,
  ): Promise<ProviderSecretMutationResult> {
    try {
      this.assertProviderSecretWritable(request)
      const ref = providerEnvSecretRef(request.providerInstanceId, request.variableName)
      const result = await this.user.coordinateWrite((userContext) =>
        this.writeProviderSecretCoordinated(request, ref, userContext, signal),
      )
      recordRequestContext(providerSecretSuccessContext(result))
      return result.result
    } catch (error) {
      recordRequestContext(failureLogContext(error))
      throw error
    }
  }

  async write(
    request: SettingsMutationRequest,
    signal?: AbortSignal,
  ): Promise<SettingsMutationResult> {
    try {
      assertNoSubmittedSeedCredentials(request.operations)
      const touchedSettingIds = applySettingsOperations({}, request.operations).touchedSettingIds
      const fingerprint = semanticFingerprint(request)
      const write = await this.runIdempotentWrite('semantic', request.mutationId, fingerprint, () =>
        this.validateAndApplySemanticWrite(request, touchedSettingIds, fingerprint, signal),
      )
      recordRequestContext(successLogContext(write))

      return {
        mutationId: request.mutationId,
        appliedVersion: write.receipt.appliedVersion,
        changedSettingIds: write.receipt.changedSettingIds,
        duplicate: write.duplicate,
        snapshot: write.snapshot,
      }
    } catch (error) {
      recordRequestContext(failureLogContext(error))
      throw error
    }
  }

  rawLayer(target: SettingsWriteTarget): { text: string; revision: string } {
    const contents = this.layerFor(target).snapshot()

    return { text: contents.text, revision: contents.revision ?? '' }
  }

  async writeRaw(request: SettingsRawWriteRequest): Promise<SettingsRawWriteResult> {
    try {
      const fingerprint = rawFingerprint(request)
      const write = await this.runIdempotentWrite('raw', request.writeId, fingerprint, () =>
        this.prepareAndApplyRawWrite(request, fingerprint),
      )
      recordRequestContext(successLogContext(write))

      return {
        writeId: request.writeId,
        appliedVersion: write.receipt.appliedVersion,
        changedSettingIds: write.receipt.changedSettingIds,
        duplicate: write.duplicate,
        snapshot: write.snapshot,
      }
    } catch (error) {
      recordRequestContext(failureLogContext(error))
      throw error
    }
  }

  onChange(listener: (event: SettingsEvent) => void): () => void {
    this.listeners.add(listener)

    return () => this.listeners.delete(listener)
  }

  get subscriberCount() {
    return this.streamSubscribers
  }

  async *changes(signal?: AbortSignal): AsyncGenerator<SettingsEvent> {
    let cleaned = false
    let stop: (() => void) | null = null
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      stop?.()
      this.streamSubscribers -= 1
      queue.close()
    }
    const queue = new AsyncQueue<SettingsEvent>({
      signal,
      onOverflow: () => {
        recordProcessWarning('settings.events.queue_overflow', { area: 'settings' })
        cleanup()
      },
    })
    stop = this.onChange((event) => queue.push(event))
    this.streamSubscribers += 1
    if (queue.closed) {
      cleanup()
      return
    }

    try {
      yield* queue
    } finally {
      cleanup()
    }
  }

  close(): void {
    this.closed = true
    this.watching = false
    for (const layer of this.fileLayers()) layer.close()
    this.listeners.clear()
  }

  private async writeProviderSecretCoordinated(
    request: ProviderSecretMutationRequest,
    ref: SecretRef,
    userContext: LayerWriteContext,
    signal?: AbortSignal,
  ): Promise<{ readonly metrics: WriteMetrics; readonly result: ProviderSecretMutationResult }> {
    this.acceptFreshIfNeeded(this.user, userContext.current)
    if (request.action === 'set') this.assertProviderVariableDeclared(request)

    return withSettingsWriteCoordinator(this.secretsPath, (secretLease) =>
      this.runProviderSecretAttempts(
        request,
        ref,
        userContext.coordinatorWaitMs + secretLease.waitMs,
        performance.now(),
        signal,
      ),
    )
  }

  private async runProviderSecretAttempts(
    request: ProviderSecretMutationRequest,
    ref: SecretRef,
    coordinatorWaitMs: number,
    startedAt: number,
    signal?: AbortSignal,
  ): Promise<{ readonly metrics: WriteMetrics; readonly result: ProviderSecretMutationResult }> {
    const state: AttemptState & { initialBindingValue?: string | null } = {
      rebases: 0,
      lastRevisionMismatch: null,
    }

    try {
      return await this.executeProviderSecretAttempts(
        request,
        ref,
        coordinatorWaitMs,
        startedAt,
        state,
        signal,
      )
    } catch (error) {
      throw attachWriteMetrics(error, coordinatorWaitMs, state.rebases)
    }
  }

  private async executeProviderSecretAttempts(
    request: ProviderSecretMutationRequest,
    ref: SecretRef,
    coordinatorWaitMs: number,
    startedAt: number,
    state: AttemptState & { initialBindingValue?: string | null },
    signal?: AbortSignal,
  ): Promise<{ readonly metrics: WriteMetrics; readonly result: ProviderSecretMutationResult }> {
    const nextValue = request.action === 'set' ? request.value : null

    while (true) {
      const elapsedMs = performance.now() - startedAt
      const reason = this.attemptStopReason(state.rebases, elapsedMs, signal)
      if (reason) {
        throw settingsWriteContendedError(state.rebases, coordinatorWaitMs, {
          reason,
          attemptLimit: this.rebaseAttempts,
          budgetMs: this.rebaseBudgetMs,
          elapsedMs,
          lastRevisionMismatch: state.lastRevisionMismatch,
        })
      }

      if (request.action === 'set' && state.rebases > 0) {
        await this.refreshAndAssertProviderVariableDeclared(request)
      }

      const prepared = await this.secretStore.prepare(new Map([[ref, nextValue]]))
      const currentValue = prepared.current.get(ref) ?? null
      if (state.rebases === 0) state.initialBindingValue = currentValue

      if (!prepared.changed) {
        const snapshot = this.syncSecretCacheWithCurrent(prepared.current)
        return {
          metrics: { coordinatorWaitMs, rebaseAttempts: state.rebases },
          result: {
            appliedVersion: snapshot.serverVersion,
            changed: false,
            changedSettingIds: [],
            snapshot,
          },
        }
      }

      if (state.rebases > 0 && currentValue !== state.initialBindingValue) {
        this.syncSecretCacheWithCurrent(prepared.current)
        throw settingsWriteContendedError(state.rebases, coordinatorWaitMs, {
          reason: 'secret-binding-conflict',
          attemptLimit: this.rebaseAttempts,
          budgetMs: this.rebaseBudgetMs,
          elapsedMs,
          lastRevisionMismatch: state.lastRevisionMismatch,
        })
      }

      const outcome = await this.commitStagedFile({
        attempt: state.rebases + 1,
        beforeCommit:
          request.action === 'set'
            ? () => this.refreshAndAssertProviderVariableDeclared(request)
            : undefined,
        destination: this.secretsPath,
        expectedRevision: prepared.expectedRevision,
        id: ref,
        kind: 'secret',
        mode: SECRET_FILE_MODE,
        target: 'secrets',
        text: prepared.text,
      })
      if (outcome.kind === 'committed') {
        const event = this.publish([PROVIDER_INSTANCES])
        return {
          metrics: { coordinatorWaitMs, rebaseAttempts: state.rebases },
          result: {
            appliedVersion: event.snapshot.serverVersion,
            changed: true,
            changedSettingIds: event.changedSettingIds,
            snapshot: event.snapshot,
          },
        }
      }

      state.rebases += 1
      state.lastRevisionMismatch = {
        source: 'secrets',
        expectedRevision: prepared.expectedRevision,
        observedRevision: outcome.foundRevision,
      }
    }
  }

  private async refreshAndAssertProviderVariableDeclared(
    request: Extract<ProviderSecretMutationRequest, { readonly action: 'set' }>,
  ) {
    this.acceptFreshIfNeeded(this.user, await this.user.readFresh())
    this.assertProviderVariableDeclared(request)
  }

  private syncSecretCacheWithCurrent(current: ReadonlyMap<SecretRef, string>): SettingsSnapshot {
    if (!this.secretRefsStale && this.sameSecretPresenceState(current)) {
      return this.snapshot()
    }

    return this.publish([PROVIDER_INSTANCES]).snapshot
  }

  private sameSecretPresenceState(current: ReadonlyMap<SecretRef, string>): boolean {
    if (current.size !== this.secretRefs.size) return false

    let nonEmptyCount = 0
    for (const [ref, value] of current) {
      if (!this.secretRefs.has(ref)) return false
      if (!value.trim()) continue
      if (!this.nonEmptySecretRefs.has(ref)) return false
      nonEmptyCount += 1
    }

    return nonEmptyCount === this.nonEmptySecretRefs.size
  }

  private assertProviderSecretWritable(request: ProviderSecretMutationRequest) {
    if (request.target !== 'user') {
      throw settingsErrors.SCOPE_NOT_ALLOWED({
        key: PROVIDER_INSTANCES,
        scope: 'application',
        target: request.target,
        internal: { at: 'provider-secret', action: request.action },
      })
    }
    if (Object.hasOwn(this.policy, PROVIDER_INSTANCES)) {
      throw settingsErrors.POLICY_CONTROLLED({
        key: PROVIDER_INSTANCES,
        internal: { at: 'provider-secret', policyKeys: Object.keys(this.policy) },
      })
    }
  }

  private assertProviderVariableDeclared(
    request: Extract<ProviderSecretMutationRequest, { readonly action: 'set' }>,
  ) {
    const instances = this.snapshot().values[PROVIDER_INSTANCES]
    if (hasDeclaredProviderVariable(instances, request.providerInstanceId, request.variableName)) {
      return
    }

    throw settingsErrors.PROVIDER_SECRET_UNDECLARED({
      providerInstanceId: request.providerInstanceId,
      variableName: request.variableName,
      internal: { action: request.action, configuredInstanceCount: instances.length },
    })
  }

  private async validateAndApplySemanticWrite(
    request: SettingsMutationRequest,
    touchedSettingIds: readonly SettingId[],
    fingerprint: string,
    signal?: AbortSignal,
  ): Promise<WriteExecution> {
    this.assertRequestWritable(touchedSettingIds, request.target)
    const layer = this.layerFor(request.target)

    return layer.coordinateWrite((context) =>
      this.runSemanticAttempts(layer, context, request, fingerprint, performance.now(), signal),
    )
  }

  private async runSemanticAttempts(
    layer: SettingsFileLayer,
    context: LayerWriteContext,
    request: SettingsMutationRequest,
    fingerprint: string,
    startedAt: number,
    signal?: AbortSignal,
  ): Promise<WriteExecution> {
    const state: AttemptState & { current: LayerContents } = {
      current: context.current,
      rebases: 0,
      lastRevisionMismatch: null,
    }

    try {
      return await this.executeSemanticAttempts(
        layer,
        context,
        request,
        fingerprint,
        startedAt,
        state,
        signal,
      )
    } catch (error) {
      throw attachWriteMetrics(error, context.coordinatorWaitMs, state.rebases)
    }
  }

  private async executeSemanticAttempts(
    layer: SettingsFileLayer,
    context: LayerWriteContext,
    request: SettingsMutationRequest,
    fingerprint: string,
    startedAt: number,
    state: AttemptState & { current: LayerContents },
    signal?: AbortSignal,
  ): Promise<WriteExecution> {
    while (true) {
      const elapsedMs = performance.now() - startedAt
      const reason = this.attemptStopReason(state.rebases, elapsedMs, signal)
      if (reason) {
        this.acceptFreshIfNeeded(layer, state.current)
        throw settingsWriteContendedError(state.rebases, context.coordinatorWaitMs, {
          reason,
          attemptLimit: this.rebaseAttempts,
          budgetMs: this.rebaseBudgetMs,
          elapsedMs,
          lastRevisionMismatch: state.lastRevisionMismatch,
        })
      }

      this.acceptFreshIfNeeded(layer, state.current)
      this.assertCurrentDocumentValid(state.current)
      const prepared = this.prepareReduction(state.current.raw, request.operations)
      if (prepared.changedSettingIds.length === 0) {
        return this.acceptNoop(
          layer,
          state.current,
          'semantic',
          fingerprint,
          context,
          state.rebases,
        )
      }

      const text = editSettingsText(state.current.text, prepared.edits)
      const outcome = await this.commitStagedFile({
        attempt: state.rebases + 1,
        destination: context.destination,
        expectedRevision: state.current.revision,
        id: request.mutationId,
        kind: 'semantic',
        mode: await fileMode(context.destination),
        target: request.target,
        text,
      })
      if (outcome.kind === 'committed') {
        return this.acceptCommittedWrite(
          layer,
          text,
          outcome.revision,
          request.mutationId,
          'semantic',
          fingerprint,
          context.coordinatorWaitMs,
          state.rebases,
        )
      }

      state.rebases += 1
      state.lastRevisionMismatch = {
        source: 'settings',
        expectedRevision: state.current.revision,
        observedRevision: outcome.foundRevision,
      }
      state.current = await layer.readFresh()
    }
  }

  private async prepareAndApplyRawWrite(
    request: SettingsRawWriteRequest,
    fingerprint: string,
  ): Promise<WriteExecution> {
    const document = this.prepareRawDocument(request.target, request.text)
    recordRequestContext({ settings: { settingIds: document.registeredSettingIds } })
    const layer = this.layerFor(request.target)

    return layer.coordinateWrite((context) =>
      this.applyRawWriteCoordinated(request, document, fingerprint, layer, context),
    )
  }

  private async applyRawWriteCoordinated(
    request: SettingsRawWriteRequest,
    document: PreparedRawDocument,
    fingerprint: string,
    layer: SettingsFileLayer,
    context: LayerWriteContext,
  ): Promise<WriteExecution> {
    try {
      this.acceptFreshIfNeeded(layer, context.current)
      if (context.current.text === document.text) {
        return this.acceptNoop(layer, context.current, 'raw', fingerprint, context, 0)
      }

      const expectedRevision = request.baseRevision || null
      if (context.current.revision !== expectedRevision) {
        throw rawRevisionStaleError({
          coordinatorWaitMs: context.coordinatorWaitMs,
          foundRevision: context.current.revision ?? '',
          target: request.target,
        })
      }

      const outcome = await this.commitStagedFile({
        attempt: 1,
        destination: context.destination,
        expectedRevision: context.current.revision,
        id: request.writeId,
        kind: 'raw',
        mode: await fileMode(context.destination),
        target: request.target,
        text: document.text,
      })
      if (outcome.kind === 'revision-mismatch') {
        this.acceptFreshIfNeeded(layer, await layer.readFresh())
        throw rawRevisionStaleError({
          coordinatorWaitMs: context.coordinatorWaitMs,
          foundRevision: outcome.foundRevision ?? '',
          target: request.target,
        })
      }

      return this.acceptCommittedWrite(
        layer,
        document.text,
        outcome.revision,
        request.writeId,
        'raw',
        fingerprint,
        context.coordinatorWaitMs,
        0,
      )
    } catch (error) {
      throw attachWriteMetrics(error, context.coordinatorWaitMs, 0)
    }
  }

  private async commitStagedFile(input: {
    readonly attempt: number
    readonly beforeCommit?: () => Promise<void> | void
    readonly destination: string
    readonly expectedRevision: string | null
    readonly id: string
    readonly kind: 'raw' | 'secret' | 'semantic'
    readonly mode: number | undefined
    readonly target: SettingsWriteTarget | 'secrets'
    readonly text: string
  }): Promise<StagedCommitOutcome> {
    const staged = await stageSettingsFile(input.destination, input.text, input.mode)
    let outcome: StagedCommitOutcome
    try {
      await this.writeHooks.afterStage?.({
        attempt: input.attempt,
        id: input.id,
        kind: input.kind,
        staged,
        target: input.target,
      })
      await input.beforeCommit?.()
      outcome = await tryCommitStagedSettingsFile(staged, input.expectedRevision)
      if (outcome.kind === 'revision-mismatch') {
        await discardStagedSettingsFile(staged)
        return outcome
      }
    } catch (error) {
      await discardStagedSettingsFile(staged)
      throw error
    }

    await this.writeHooks.afterCommit?.({
      attempt: input.attempt,
      destination: input.destination,
      id: input.id,
      kind: input.kind,
      revision: outcome.revision,
      target: input.target,
    })
    return outcome
  }

  private acceptNoop(
    layer: SettingsFileLayer,
    current: LayerContents,
    kind: WriteKind,
    fingerprint: string,
    context: LayerWriteContext,
    rebaseAttempts: number,
  ): WriteExecution {
    const changed = this.acceptFreshIfNeeded(layer, current)
    const snapshot = changed?.snapshot ?? this.snapshot()
    const changedSettingIds = changed?.changedSettingIds ?? []

    return execution(
      kind,
      fingerprint,
      changedSettingIds,
      snapshot,
      context.coordinatorWaitMs,
      rebaseAttempts,
    )
  }

  private acceptCommittedWrite(
    layer: SettingsFileLayer,
    text: string,
    revision: string,
    originMutationId: string,
    kind: WriteKind,
    fingerprint: string,
    coordinatorWaitMs: number,
    rebaseAttempts: number,
  ): WriteExecution {
    const change = layer.acceptCommitted(text, revision)
    const changedSettingIds = changedRegisteredSettingIds(change.previous.raw, change.next.raw)
    const event = this.publish(changedSettingIds, originMutationId)

    return execution(
      kind,
      fingerprint,
      event.changedSettingIds,
      event.snapshot,
      coordinatorWaitMs,
      rebaseAttempts,
    )
  }

  private acceptFreshIfNeeded(
    layer: SettingsFileLayer,
    current: LayerContents,
  ): SettingsEvent | null {
    const previous = layer.snapshot()
    if (sameLayerBytes(previous, current)) return null

    const change = layer.acceptFresh(current)
    return this.publish(changedRegisteredSettingIds(change.previous.raw, change.next.raw))
  }

  private prepareReduction(
    current: Readonly<Record<string, unknown>>,
    operations: readonly SettingsOperation[],
  ): PreparedReduction {
    for (const operation of operations) {
      if (operation.kind !== 'keybinding.delete') continue
      const currentEntries = current['keybindings.overrides'] ?? []
      if (jsonEqual(currentEntries, operation.expected)) continue
      throw settingsErrors.KEYBINDINGS_STALE({
        internal: {
          index: operation.index,
          expectedCount: operation.expected.length,
          currentCount: Array.isArray(currentEntries) ? currentEntries.length : 0,
        },
      })
    }
    const reduction = applySettingsOperations(current, operations)
    this.assertReductionValid(reduction.raw, reduction.touchedSettingIds)
    const changedSettingIds = reduction.touchedSettingIds.filter((id) =>
      settingChanged(current, reduction.raw, id),
    )
    const edits = changedSettingIds.map((key) => documentEdit(reduction.raw, key))

    return { changedSettingIds, edits }
  }

  private prepareRawDocument(target: SettingsWriteTarget, text: string): PreparedRawDocument {
    const parsed = parseSettingsDocumentWithRoot(text)
    if (parsed.parseErrors.length > 0) {
      throw settingsErrors.FILE_MALFORMED({
        detail: parsed.parseErrors[0].message,
        internal: { at: 'raw-write', target, parseErrorCount: parsed.parseErrors.length },
      })
    }

    const rawFinding = findSubmittedRawProviderCredential(parsed.root)
    if (rawFinding?.kind === 'credential') {
      throw settingsErrors.CREDENTIAL_VALUE_NOT_ALLOWED({
        internal: {
          at: 'raw-write',
          target,
          providerInstanceId: rawFinding.providerInstanceId,
          variableName: rawFinding.variableName,
        },
      })
    }
    if (rawFinding?.kind === 'ambiguous-duplicate') {
      throw settingsErrors.FILE_MALFORMED({
        detail: `duplicate property "${rawFinding.property}" is not allowed in providers.instances`,
        internal: {
          at: 'raw-write',
          target,
          duplicateProperty: rawFinding.property,
          providerInstanceId: rawFinding.providerInstanceId,
          variableName: rawFinding.variableName,
        },
      })
    }

    return { registeredSettingIds: Object.keys(parsed.values).filter(isSettingId), text }
  }

  private assertCurrentDocumentValid(current: LayerContents) {
    if (current.parseErrors.length === 0) return

    throw settingsErrors.FILE_MALFORMED({
      detail: current.parseErrors[0].message,
      internal: { at: 'current-document', parseErrorCount: current.parseErrors.length },
    })
  }

  private assertReductionValid(raw: Readonly<Record<string, unknown>>, ids: readonly SettingId[]) {
    for (const id of ids) {
      if (!Object.hasOwn(raw, id)) continue
      const parsed = v.safeParse(descriptorFor(id).schema, raw[id])
      if (parsed.success) continue

      throw settingsErrors.WRITE_INVALID({
        key: id,
        reason: validationReason(parsed.issues),
        internal: { at: 'reduction', issueCount: parsed.issues.length },
      })
    }
  }

  private assertRequestWritable(ids: readonly SettingId[], target: SettingsWriteTarget) {
    this.layerFor(target)
    for (const id of ids) this.assertWritable(id, target)
  }

  private assertWritable(key: SettingId, target: SettingsWriteTarget) {
    if (!isSettingId(key))
      throw settingsErrors.UNKNOWN_KEY({
        key,
        internal: { at: 'assert-writable', registeredCount: SETTING_IDS.length },
      })
    if (Object.hasOwn(this.policy, key))
      throw settingsErrors.POLICY_CONTROLLED({
        key,
        internal: { policyKeys: Object.keys(this.policy) },
      })

    const { scope } = descriptorFor(key)
    if (layerAllowsScope(target, scope)) return

    throw settingsErrors.SCOPE_NOT_ALLOWED({
      key,
      scope,
      target,
      internal: { at: 'assert-writable' },
    })
  }

  private async runIdempotentWrite(
    kind: WriteKind,
    id: string,
    fingerprint: string,
    operation: () => Promise<WriteExecution>,
  ): Promise<IdempotentWrite> {
    const retained = this.receipts.get(id)
    if (retained) return this.duplicateWrite(retained, kind, fingerprint)

    const inFlight = this.inFlightWrites.get(id)
    if (inFlight) return this.awaitDuplicateWrite(inFlight, kind, fingerprint)

    const promise = Promise.resolve().then(operation)
    const marker = { fingerprint, kind, promise }
    this.inFlightWrites.set(id, marker)

    try {
      const completed = await promise
      this.rememberReceipt(id, completed.receipt)
      return { ...completed, duplicate: false }
    } finally {
      if (this.inFlightWrites.get(id) === marker) this.inFlightWrites.delete(id)
    }
  }

  private duplicateWrite(
    receipt: WriteReceipt,
    kind: WriteKind,
    fingerprint: string,
  ): IdempotentWrite {
    this.assertFingerprint(receipt, kind, fingerprint)

    return {
      duplicate: true,
      metrics: { coordinatorWaitMs: 0, rebaseAttempts: 0 },
      receipt,
      snapshot: this.snapshot(),
    }
  }

  private async awaitDuplicateWrite(
    inFlight: InFlightWrite,
    kind: WriteKind,
    fingerprint: string,
  ): Promise<IdempotentWrite> {
    this.assertFingerprint(inFlight, kind, fingerprint)
    const completed = await inFlight.promise

    return { ...completed, duplicate: true, snapshot: this.snapshot() }
  }

  private assertFingerprint(
    retained: Pick<WriteReceipt, 'fingerprint' | 'kind'>,
    kind: WriteKind,
    fingerprint: string,
  ) {
    if (retained.kind === kind && retained.fingerprint === fingerprint) return

    throw settingsErrors.ID_COLLISION({
      internal: {
        retainedKind: retained.kind,
        requestedKind: kind,
        fingerprintMatches: retained.fingerprint === fingerprint,
      },
    })
  }

  private rememberReceipt(id: string, receipt: WriteReceipt) {
    this.receipts.set(id, receipt)
    while (this.receipts.size > this.receiptLimit) {
      const oldest = this.receipts.keys().next().value
      if (typeof oldest !== 'string') return
      this.receipts.delete(oldest)
    }
  }

  private attemptStopReason(
    rebases: number,
    elapsedMs: number,
    signal?: AbortSignal,
  ): SettingsWriteContentionContext['reason'] | null {
    if (signal?.aborted) return 'aborted'
    if (rebases >= this.rebaseAttempts) return 'attempt-limit'
    if (elapsedMs <= this.rebaseBudgetMs) return null

    return 'time-budget'
  }

  private publishLayerChange(change: LayerChange) {
    this.publish(changedRegisteredSettingIds(change.previous.raw, change.next.raw))
  }

  private publish(
    changedSettingIds: readonly SettingId[],
    originMutationId?: string,
  ): SettingsEvent {
    this.sequence += 1
    this.cachedSnapshot = null
    this.reloadSecretRefs()
    const event: SettingsEvent = {
      changedSettingIds,
      originMutationId,
      snapshot: this.streamSubscribers > 0 ? this.snapshotForClient() : this.snapshot(),
    }

    for (const listener of this.listeners) this.notifyListener(listener, event)
    return event
  }

  private notifyListener(listener: (event: SettingsEvent) => void, event: SettingsEvent) {
    try {
      listener(event)
    } catch (error) {
      recordRequestContext({
        area: 'settings',
        operation: 'notify',
        settingsListenerError: error,
      })
    }
  }

  private acceptSecretRefs() {
    const secrets = this.secretStore.readSync()
    this.secretRefs = new Set(secrets.keys())
    const nonEmpty: SecretRef[] = []
    for (const [ref, value] of secrets) {
      if (value.trim()) nonEmpty.push(ref)
    }
    this.nonEmptySecretRefs = new Set(nonEmpty)
  }

  private loadSecretRefsAtStartup(filePath: string) {
    try {
      this.acceptSecretRefs()
    } catch (error) {
      throw settingsErrors.SECRETS_UNREADABLE({
        file: filePath,
        detail: error instanceof Error ? error.message : String(error),
        cause: error instanceof Error ? error : undefined,
        internal: { at: 'startup', errorCode: errorStringField(error, 'code') },
      })
    }
  }

  private reloadSecretRefs() {
    try {
      this.acceptSecretRefs()
      this.secretRefsStale = false
    } catch (error) {
      this.secretRefsStale = true
      recordRequestWarning('settings.secrets.unreadable', {
        area: 'settings',
        operation: 'invalidate',
        settings: { secretRefsStale: true },
        error: operatorErrorSummary(error),
      })
    }
  }

  private maskingRefs(): ReadonlySet<SecretRef> {
    return this.secretRefsStale ? EVERY_SECRET_REF : this.secretRefs
  }

  private layerFor(target: SettingsWriteTarget): SettingsFileLayer {
    if (target === 'user') return this.user
    if (this.workspace) return this.workspace

    throw settingsErrors.SCOPE_NOT_ALLOWED({
      key: 'workspace settings',
      scope: 'window',
      target: 'workspace (no folder open)',
      internal: { at: 'layer-for', requested: target },
    })
  }

  private fileLayers(): SettingsFileLayer[] {
    return this.workspace ? [this.user, this.workspace] : [this.user]
  }

  private layers(): SettingsLayer[] {
    const layers: SettingsLayer[] = this.fileLayers().map((layer) => ({
      id: layer.id,
      raw: layer.snapshot().raw,
    }))
    if (Object.keys(this.policy).length > 0) layers.push({ id: 'policy', raw: this.policy })

    return layers
  }

  private layerSnapshots() {
    const files = this.fileLayers().map<SettingsLayerSnapshot>((layer) => layerSnapshot(layer))
    if (Object.keys(this.policy).length === 0) return files

    return files.concat([{ id: 'policy' as SettingsLayerId, present: true, raw: this.policy }])
  }

  private serverVersion(): SettingsServerVersion {
    return { epoch: this.epoch, sequence: this.sequence }
  }
}

function assertNoSubmittedSeedCredentials(operations: readonly SettingsOperation[]) {
  for (const operation of operations) {
    if (operation.kind !== 'provider.setEnabled' || !operation.createIfMissing) continue
    const submitted = findSubmittedSeedCredential(
      operation.createIfMissing.environment,
      operation.providerInstanceId,
    )
    if (!submitted) continue

    throw settingsErrors.CREDENTIAL_VALUE_NOT_ALLOWED({
      internal: {
        at: 'semantic-write',
        operationKind: operation.kind,
        providerInstanceId: submitted.providerInstanceId,
        variableName: submitted.variableName,
      },
    })
  }
}

function hasDeclaredProviderVariable(
  instances: readonly ProviderInstanceConfig[],
  providerInstanceId: string,
  variableName: string,
): boolean {
  const instance = instances.find((entry) => entry.providerInstanceId === providerInstanceId)
  if (!instance) return false

  return instance.environment.some((variable) => variable.name === variableName)
}

function execution(
  kind: WriteKind,
  fingerprint: string,
  changedSettingIds: readonly SettingId[],
  snapshot: SettingsSnapshot,
  coordinatorWaitMs: number,
  rebaseAttempts: number,
): WriteExecution {
  return {
    metrics: { coordinatorWaitMs, rebaseAttempts },
    receipt: { appliedVersion: snapshot.serverVersion, changedSettingIds, fingerprint, kind },
    snapshot,
  }
}

function layerSnapshot(layer: SettingsFileLayer) {
  const contents = layer.snapshot()

  return {
    id: layer.id,
    present: contents.present,
    raw: contents.raw as Record<string, unknown>,
    file: {
      text: contents.text,
      revision: contents.revision ?? '',
      parseErrors: [...contents.parseErrors],
      keyRanges: { ...contents.keyRanges },
    },
  }
}

function changedRegisteredSettingIds(
  previous: Readonly<Record<string, unknown>>,
  next: Readonly<Record<string, unknown>>,
): SettingId[] {
  return SETTING_IDS.filter((id) => settingChanged(previous, next, id))
}

function settingChanged(
  previous: Readonly<Record<string, unknown>>,
  next: Readonly<Record<string, unknown>>,
  id: SettingId,
) {
  if (Object.hasOwn(previous, id) !== Object.hasOwn(next, id)) return true

  return !jsonEqual(previous[id], next[id])
}

function documentEdit(raw: Readonly<Record<string, unknown>>, key: SettingId): DocumentEdit {
  if (!Object.hasOwn(raw, key)) return { key }

  return { key, value: raw[key] }
}

function sameLayerBytes(left: LayerContents, right: LayerContents) {
  return left.revision === right.revision && left.text === right.text
}

function semanticFingerprint(request: SettingsMutationRequest): string {
  return fingerprint({ operations: request.operations, target: request.target })
}

function rawFingerprint(request: SettingsRawWriteRequest): string {
  return fingerprint({
    baseRevision: request.baseRevision,
    target: request.target,
    textHash: createHash('sha256').update(request.text).digest('hex'),
  })
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(stableSerialize(value)).digest('hex')
}

function stableSerialize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(',')}]`
  if (!isRecord(value)) return JSON.stringify(value) ?? 'null'

  const entries = Object.keys(value)
    .toSorted()
    .map((key) => `${JSON.stringify(key)}:${stableSerialize(value[key])}`)

  return `{${entries.join(',')}}`
}

function successLogContext(write: IdempotentWrite) {
  return {
    settings: {
      appliedSequence: write.receipt.appliedVersion.sequence,
      coordinatorWaitMs: write.metrics.coordinatorWaitMs,
      epoch: write.receipt.appliedVersion.epoch,
      outcome: write.duplicate ? 'duplicate-ack' : 'applied',
      rebaseAttempts: write.metrics.rebaseAttempts,
    },
  }
}

function providerSecretSuccessContext(write: {
  readonly metrics: WriteMetrics
  readonly result: ProviderSecretMutationResult
}) {
  return {
    settings: {
      appliedSequence: write.result.appliedVersion.sequence,
      coordinatorWaitMs: write.metrics.coordinatorWaitMs,
      epoch: write.result.appliedVersion.epoch,
      outcome: write.result.changed ? 'applied' : 'unchanged',
      rebaseAttempts: write.metrics.rebaseAttempts,
    },
  }
}

function failureLogContext(error: unknown) {
  const code = errorStringField(error, 'code')
  const status = errorNumberField(error, 'statusCode') ?? errorNumberField(error, 'status')

  return {
    settings: {
      error: { code, status },
      contention:
        code === 'settings.WRITE_CONTENDED' && isEvlogError(error) ? error.internal : undefined,
      coordinatorWaitMs: numberErrorField(error, 'coordinatorWaitMs') ?? 0,
      outcome: failureOutcome(code),
      rebaseAttempts: numberErrorField(error, 'attempts') ?? 0,
    },
  }
}

function failureOutcome(code: string | undefined) {
  if (code === 'settings.WRITE_CONTENDED') return 'contended'
  if (code === 'settings.RAW_REVISION_STALE') return 'raw-conflict'

  return 'rejected'
}

function numberErrorField(error: unknown, key: string) {
  if (!isRecord(error)) return undefined
  const value = error[key]

  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function attachWriteMetrics(error: unknown, coordinatorWaitMs: number, attempts: number) {
  if (!isRecord(error)) return error

  if (numberErrorField(error, 'coordinatorWaitMs') === undefined) {
    Object.assign(error, { coordinatorWaitMs })
  }
  if (numberErrorField(error, 'attempts') === undefined) Object.assign(error, { attempts })

  return error
}

async function fileMode(filePath: string): Promise<number | undefined> {
  try {
    return (await stat(filePath)).mode & 0o777
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return undefined
    throw error
  }
}

function positiveInteger(value: number | undefined, fallback: number) {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback
}

function positiveNumber(value: number | undefined, fallback: number) {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback
}

function validationReason(issues: readonly { readonly message: string }[]) {
  const messages = issues.slice(0, 3).map((issue) => issue.message.split(' but received ')[0])

  return messages.join('; ')
}
