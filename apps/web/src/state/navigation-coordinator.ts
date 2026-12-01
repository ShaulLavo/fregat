import { pageLocalEntryDepth } from '@/lib/navigation/page-history'
import type { NavigationResult } from '@/lib/navigation/result'
import type { Address } from '@workspace/client-core/address/grammar'
import { formatAddress } from '@workspace/client-core/address/grammar'
import { NO_WORKSPACE_TOKEN, parseWorkspaceToken } from '@workspace/client-core/address/workspace'
import {
  selectEnvironmentEntry,
  type EnvironmentsState,
} from '@workspace/client-core/environments/state/store'
import { applyAddressView } from '@/features/address/state/apply-view'
import { writeAddressCache } from '@/features/address/state/storage'
import { addressEnvironments } from '@/features/address/utils/environments'
import { addressHrefFromBrowser } from '@/features/address/utils/browser-url'
import {
  intentForAddress,
  parseAddressIntent,
  resolveIntentEnvironment,
  type AddressIntent,
} from '@/features/address/utils/intent'
import {
  addressForHistoryTraversal,
  type NavigationHistoryTarget,
} from '@/features/address/utils/history'
import {
  buildAddressLocation,
  navigateAddress,
  hasAvailableRoute,
} from '@/features/address/utils/route-options'
import { budgetAddress } from '@/features/address/utils/snapshot'
import { useEnvironmentsStore } from '@/lib/environments/store'
import { errorMessage } from '@/lib/errors/error-message'
import { log } from '@/lib/client-logging/client-logging'
import type { ApplicationRuntime } from '@/state/application-runtime'
import type { EnvironmentId, WorktreeId } from '@workspace/contracts'
import type { EditorWorkspaceStoreApi } from '@/lib/workbench-layout/workspace-store'
import type { ApplicationRouter } from '@/state/router'
import { captureAddress } from '@/state/navigation-capture'
import {
  clearPendingPublication,
  rememberPendingPublication,
  takePendingPublication,
} from '@/state/navigation-publication'

/** What a pending navigation is opening, when the destination names something worth showing. */
export type NavigationTarget = { readonly name: string; readonly path: string }

/** Typed route resolution state bound to a monotonic route generation. */
type RouteResolution =
  | {
      readonly kind: 'unresolved'
      readonly generation: number
      readonly href: string
      readonly target?: NavigationTarget
    }
  | {
      readonly kind: 'available'
      readonly generation: number
      readonly href: string
      readonly environmentId: EnvironmentId | null
      readonly rootPath: string | null
    }
  | {
      readonly kind: 'unavailable'
      readonly generation: number
      readonly href: string
      readonly reason: string
    }

export type NavigationStatus =
  | {
      readonly status: 'pending'
      readonly generation: number
      readonly resolution: Extract<RouteResolution, { readonly kind: 'unresolved' }>
      readonly href: string
      readonly target?: NavigationTarget
    }
  | {
      readonly status: 'applied'
      readonly generation: number
      readonly resolution: Extract<RouteResolution, { readonly kind: 'available' }>
      readonly href: string
    }
  | {
      readonly status: 'unavailable'
      readonly generation: number
      readonly resolution: Extract<RouteResolution, { readonly kind: 'unavailable' }>
      readonly href: string
      readonly reason: string
    }

type ApplicationReason = 'boot' | 'traverse' | 'navigate'
type HistoryWriteMode = 'immediate' | 'continuous'
/** What a request may change: the view inside the current workspace, or the workspace itself. */
export type NavigationReach = 'view' | 'workspace'
type SupersedeKind = 'request' | 'transient' | 'history' | 'attach' | 'unavailable' | 'detach'
type PendingHistory = { readonly owner: ApplicationRuntime; readonly identity: string }
type WorkspaceAddressOwner = Pick<Address, 'workspace' | 'environmentId' | 'rejectedEnvironment'>
type AddressReconciliation = {
  readonly owner: EditorWorkspaceStoreApi
  readonly transform: (address: Address, rootPath: string | null) => Address
}
type EditorOperationOwner = {
  readonly workspace: EditorWorkspaceStoreApi
  readonly rootPath: string | null
}

type Operation = {
  readonly generation: number
  readonly abort: AbortController
  readonly reason: ApplicationReason
  readonly reach: NavigationReach
  readonly historyWriteMode: HistoryWriteMode
  readonly settle: (result: NavigationResult) => void
  readonly result: Promise<NavigationResult>
  href: string | null
  intent: AddressIntent | null
  intentEnvironments: EnvironmentsState['entries'] | null
  beforeApply?: () => void
  commitEditorState?: (owner: EditorWorkspaceStoreApi) => boolean
  editorOwner?: EditorOperationOwner
  draftWorktreeId?: WorktreeId
  preserveTransient: boolean
  applying: boolean
  historyIdentity: string | null
  writing: boolean
  reconciled: boolean
  reconciliations: AddressReconciliation[]
}

export type NavigationPreparation = {
  readonly application: ApplicationRuntime
  readonly signal: AbortSignal
  readonly isCurrent: () => boolean
  readonly address: Address
}

type Destination = {
  readonly address: Address
  readonly replace: boolean
  readonly target?: NavigationTarget
  readonly historyTarget?: NavigationHistoryTarget | null
  readonly preserveTransient?: boolean
  readonly beforeApply?: () => void
  readonly commitEditorState?: (owner: EditorWorkspaceStoreApi) => boolean
  readonly editorOwner?: EditorOperationOwner
  readonly draftWorktreeId?: WorktreeId
}

function pendingStatus(
  generation: number,
  href: string,
  target?: NavigationTarget,
): Extract<NavigationStatus, { readonly status: 'pending' }> {
  return {
    status: 'pending',
    generation,
    href,
    target,
    resolution: { kind: 'unresolved', generation, href, target },
  }
}

function appliedStatus(
  generation: number,
  href: string,
  owner: ApplicationRuntime | null,
): Extract<NavigationStatus, { readonly status: 'applied' }> {
  const snapshot = owner?.getSnapshot()
  const environmentId = snapshot
    ? (selectEnvironmentEntry(useEnvironmentsStore.getState(), snapshot.origin)?.environmentId ??
      null)
    : null
  const rootPath = snapshot?.editor.workspaceStore.getState().rootFolder?.path ?? null
  return {
    status: 'applied',
    generation,
    href,
    resolution: { kind: 'available', generation, href, environmentId, rootPath },
  }
}

function unavailableStatus(
  generation: number,
  href: string,
  reason: string,
): Extract<NavigationStatus, { readonly status: 'unavailable' }> {
  return {
    status: 'unavailable',
    generation,
    href,
    reason,
    resolution: { kind: 'unavailable', generation, href, reason },
  }
}

export function createNavigationCoordinator(router: ApplicationRouter, initial: AddressIntent) {
  const resumedHref = takePendingPublication({
    identity: historyIdentity(),
    href: router.history.location.href,
    reload: performance
      .getEntriesByType('navigation')
      .some((entry) => 'type' in entry && entry.type === 'reload'),
  })
  if (resumedHref) initial = parseAddressIntent(resumedHref)
  const initialLocation = router.buildLocation({
    to: router.latestLocation.pathname,
    search: true,
    params: true,
    hash: true,
  })
  let application: ApplicationRuntime | null = null
  let generation = 0
  let operation: Operation | null = null
  let accepted = initial.address
  let status: NavigationStatus = pendingStatus(0, router.history.location.href)
  const listeners = new Set<() => void>()
  let stopped = false
  let bootIntentAvailable = true
  let attachment = 0
  let observedIdentity = historyIdentity()
  let subscriptions: Array<() => void> = []
  let pendingHistory: PendingHistory | null = null
  let detachedHistory: PendingHistory | null = null
  let historyTimer: ReturnType<typeof setTimeout> | null = null
  let publication: { readonly href: string } | null = null

  function historyIdentity() {
    const state = router.history.location.state
    return `${state.__TSR_index}:${state.__TSR_key ?? ''}`
  }

  function publish(next: NavigationStatus) {
    status = next
    for (const listener of listeners) listener()
  }

  function begin(
    reason: ApplicationReason,
    href: string | null,
    historyWriteMode: HistoryWriteMode = 'immediate',
    kind: SupersedeKind = 'history',
    reach: NavigationReach = 'workspace',
  ): Operation {
    cancel(historyWriteMode === 'continuous', { kind, generation: generation + 1 })
    const completion = Promise.withResolvers<NavigationResult>()
    const nextGeneration = ++generation
    const next: Operation = {
      generation: nextGeneration,
      abort: new AbortController(),
      reason,
      reach,
      historyWriteMode,
      href,
      intent: null,
      intentEnvironments: null,
      applying: false,
      preserveTransient: false,
      writing: false,
      reconciled: false,
      reconciliations: [],
      historyIdentity: href ? historyIdentity() : null,
      result: completion.promise,
      settle: completion.resolve,
    }
    operation = next
    publish(pendingStatus(nextGeneration, href ?? router.history.location.href))
    return next
  }

  function cancel(
    preserveHistory = false,
    by: { readonly kind: SupersedeKind; readonly generation?: number } = { kind: 'detach' },
  ) {
    if (!preserveHistory) cancelHistory()
    const cancelled = operation
    operation = null
    if (!cancelled) return
    cancelled.abort.abort()
    cancelled.settle({ status: 'superseded' })
    logSuperseded(cancelled, by)
  }

  function logSuperseded(
    op: Operation,
    by: { readonly kind: SupersedeKind | 'apply'; readonly generation?: number },
  ) {
    log.info({
      action: 'navigation.completed',
      area: 'address',
      status: 'superseded',
      generation: op.generation,
      reason: op.reason,
      reach: op.reach,
      historyWriteMode: op.historyWriteMode,
      supersededBy: by,
    })
  }

  /** A pending move to another workspace; a view change inside the one being left waits it out. */
  function switchingWorkspace() {
    const op = operation
    if (!op?.intent || op.reach !== 'workspace' || op.reason === 'boot' || !application)
      return false
    return !sameWorkspaceOwner(op.intent.address, captureAddress(application, accepted))
  }

  function droppedForSwitch(kind: SupersedeKind): Promise<NavigationResult> {
    log.info({
      action: 'navigation.dropped',
      area: 'address',
      kind,
      pendingGeneration: operation?.generation,
    })
    return Promise.resolve({ status: 'superseded' })
  }

  function cancelHistory() {
    if (historyTimer !== null) clearTimeout(historyTimer)
    historyTimer = null
    pendingHistory = null
    publication = null
    clearPendingPublication()
  }

  function scheduleHistory(owner: ApplicationRuntime, address: Address) {
    pendingHistory = { owner, identity: historyIdentity() }
    rememberPendingPublication({
      identity: pendingHistory.identity,
      sourceHref: router.history.location.href,
      href: formatAddress(address),
    })
    if (historyTimer !== null) return
    // Share one cadence across edits; per-keystroke writes exhaust Safari's history quota.
    historyTimer = setTimeout(() => void publishHistory(), 250)
  }

  async function publishHistory() {
    historyTimer = null
    const pending = pendingHistory
    pendingHistory = null
    if (!pending || stopped || pending.owner !== application) return
    if (pending.identity !== historyIdentity()) return
    const canonical = budgetAddress(captureAddress(pending.owner, accepted)).address
    const href = buildAddressLocation(router, canonical).publicHref
    if (href === router.history.location.href) {
      clearPendingPublication()
      return
    }
    const writing = { href }
    publication = writing
    try {
      const navigation = navigateAddress(router, canonical, { replace: true })
      router.history.flush()
      clearPendingPublication()
      await navigation
    } catch (error) {
      if (publication !== writing) return
      const reason = errorMessage(error, 'The address could not be updated.')
      log.error({ action: 'navigation.history', area: 'address', status: 'failed', reason })
      publish(unavailableStatus(++generation, href, reason))
    } finally {
      if (publication === writing) publication = null
    }
  }

  function isCurrent(op: Operation, owner = application) {
    if (stopped || application !== owner || operation !== op || op.abort.signal.aborted)
      return false
    return (
      (op.href === null || op.href === router.history.location.href) &&
      (op.historyIdentity === null || op.historyIdentity === historyIdentity())
    )
  }

  /** Decode and normalize once per route generation; re-resolve only when environment entries change. */
  function reachedIntent(op: Operation): AddressIntent {
    const entries = useEnvironmentsStore.getState().entries
    if (op.intent) {
      if (op.intent.source === 'command' || op.intentEnvironments === entries) return op.intent
      op.intent = resolveIntentEnvironment(op.intent, addressEnvironments(entries))
      op.intentEnvironments = entries
      return op.intent
    }
    if (op.reason === 'boot') {
      op.intent = resolveIntentEnvironment(initial, addressEnvironments(entries))
      op.intentEnvironments = entries
      return op.intent
    }
    const incoming = parseAddressIntent(
      addressHrefFromBrowser(router.history.location.href),
      addressEnvironments(entries),
    )
    op.intent =
      op.reason === 'traverse'
        ? intentForAddress(
            addressForHistoryTraversal(
              incoming.address,
              router.history.location.state.platformNavigationTarget,
            ),
          )
        : incoming
    op.intentEnvironments = entries
    return op.intent
  }

  function finish(op: Operation, result: NavigationResult) {
    if (operation !== op) return
    if (op.historyWriteMode === 'immediate') router.history.flush()
    op.settle(result)
    operation = null
    const href =
      op.historyWriteMode === 'continuous' && result.status === 'applied'
        ? buildAddressLocation(router, accepted).publicHref
        : router.history.location.href
    if (result.status === 'superseded') {
      logSuperseded(op, { kind: 'apply' })
      return
    }
    publish(
      result.status === 'applied'
        ? appliedStatus(op.generation, href, application)
        : unavailableStatus(op.generation, href, result.reason),
    )
    const budget = op.intent ? budgetAddress(op.intent.address) : null
    log.info({
      action: 'navigation.completed',
      area: 'address',
      status: result.status,
      generation: op.generation,
      reason: op.reason,
      historyWriteMode: op.historyWriteMode,
      hrefLength: href.length,
      unavailableReason: result.status === 'unavailable' ? result.reason : undefined,
      omittedFields: budget?.omissions ?? [],
      destinationOverBudget: budget?.destinationOverBudget ?? false,
    })
  }

  async function apply(op = operation) {
    const owner = application
    if (!op || !owner || !isCurrent(op, owner) || op.applying) return
    op.applying = true
    try {
      while (isCurrent(op, owner)) {
        const reconciled = await applyCurrent(op, owner)
        if (!reconciled) return
      }
    } catch (error) {
      if (!isCurrent(op, owner)) return
      finish(op, {
        status: 'unavailable',
        reason: errorMessage(error, 'This destination could not be opened.'),
      })
    }
  }

  async function applyCurrent(op: Operation, owner: ApplicationRuntime): Promise<boolean> {
    if (!hasAvailableRoute(router)) {
      finish(op, { status: 'unavailable', reason: 'This destination is unavailable.' })
      return false
    }
    const beforeApply = op.beforeApply
    op.beforeApply = undefined
    beforeApply?.()
    const intent = reachedIntent(op)
    const result = await applyAddressView({
      application: owner,
      address: intent,
      reason: op.reason,
      isCurrent: () =>
        isCurrent(op, owner) && op.intent === intent && editorOwnerIsCurrent(op, owner),
      signal: op.abort.signal,
      preserveTransient: op.preserveTransient,
      commitEditorState: op.commitEditorState,
      draftWorktreeId: op.draftWorktreeId,
      reconcileResources: (workspace, rootPath) =>
        reconcileResolvedAddress(op, workspace, rootPath),
    })
    if (!isCurrent(op, owner)) return false
    if (op.intent !== intent) return true
    if (result.status !== 'applied') {
      if (op.commitEditorState && result.status === 'superseded')
        await restoreEditorAddress(op, owner)
      if (!isCurrent(op, owner)) return false
      finish(op, result.status === 'superseded' ? { status: 'superseded' } : result)
      return false
    }
    accepted = intent.address
    const complete = captureAddress(owner, accepted)
    const canonical = budgetAddress(complete).address
    const location = buildAddressLocation(router, canonical)
    const shouldCanonicalize =
      op.historyWriteMode === 'immediate' &&
      location.publicHref !== router.history.location.href &&
      (op.reason !== 'traverse' || result.redirected === true || op.reconciled)
    if (shouldCanonicalize) {
      op.href = location.publicHref
      op.historyIdentity = null
      op.writing = true
      if (location.href === router.latestLocation.href) {
        // Router skips same-route commits after its search parser canonicalizes the href.
        router.history.replace(location.publicHref, router.history.location.state)
      } else {
        await navigateAddress(router, canonical, { replace: true })
      }
      if (!isCurrent(op, owner)) return false
      if (op.intent !== intent) return true
    }
    accepted = canonical
    bootIntentAvailable = false
    writeAddressCache(formatAddress(canonical))
    if (op.historyWriteMode === 'continuous') scheduleHistory(owner, canonical)
    finish(op, { status: 'applied' })
    return false
  }

  function editorOwnerIsCurrent(op: Operation, owner: ApplicationRuntime) {
    if (!op.editorOwner) return true
    const workspace = owner.getSnapshot().editor.workspaceStore
    return (
      workspace === op.editorOwner.workspace &&
      (workspace.getState().rootFolder?.path ?? null) === op.editorOwner.rootPath
    )
  }

  async function restoreEditorAddress(op: Operation, owner: ApplicationRuntime) {
    const canonical = budgetAddress(captureAddress(owner, accepted)).address
    const href = buildAddressLocation(router, canonical).publicHref
    op.href = href
    op.historyIdentity = null
    op.writing = true
    await navigateAddress(router, canonical, { replace: true })
    if (!isCurrent(op, owner)) return
    accepted = canonical
    writeAddressCache(formatAddress(canonical))
    publish(appliedStatus(op.generation, href, owner))
  }

  async function commit(op: Operation, destination: Destination) {
    if (!isCurrent(op)) return
    if (destination.target) {
      publish(pendingStatus(op.generation, router.history.location.href, destination.target))
    }
    const intent = intentForAddress(destination.address, { complete: true })
    op.intent = intent
    op.intentEnvironments = useEnvironmentsStore.getState().entries
    op.editorOwner = destination.editorOwner
    op.commitEditorState = destination.commitEditorState
    op.beforeApply = destination.beforeApply
    op.draftWorktreeId = destination.draftWorktreeId
    op.preserveTransient = destination.preserveTransient ?? false
    if (op.historyWriteMode === 'continuous') {
      await apply(op)
      return
    }
    const wire = budgetAddress(intent.address).address
    op.href = buildAddressLocation(router, wire).publicHref
    op.historyIdentity = null
    op.writing = true
    await navigateAddress(router, wire, {
      replace:
        destination.replace ||
        (currentAddress().workspace === NO_WORKSPACE_TOKEN &&
          intent.address.workspace !== null &&
          parseWorkspaceToken(intent.address.workspace).kind === 'workspace'),
      historyTarget: destination.historyTarget,
    })
    if (!isCurrent(op)) return
    await apply(op)
  }

  function request(
    prepare: (context: NavigationPreparation) => Destination | Promise<Destination>,
    historyWriteMode: HistoryWriteMode = 'immediate',
    reach: NavigationReach = 'view',
  ): Promise<NavigationResult> {
    if (!application || stopped) return Promise.resolve({ status: 'superseded' })
    if (reach === 'view' && switchingWorkspace()) return droppedForSwitch('request')
    const owner = application
    const address = currentAddress()
    const op = begin('navigate', null, historyWriteMode, 'request', reach)
    void prepareAndCommit(op, owner, address, prepare)
    return op.result
  }

  async function prepareAndCommit(
    op: Operation,
    owner: ApplicationRuntime,
    address: Address,
    prepare: (context: NavigationPreparation) => Destination | Promise<Destination>,
  ) {
    try {
      const destination = await prepare({
        application: owner,
        address,
        signal: op.abort.signal,
        isCurrent: () => isCurrent(op, owner),
      })
      await commit(op, destination)
    } catch (error) {
      if (isCurrent(op, owner))
        finish(op, {
          status: 'unavailable',
          reason: errorMessage(error, 'This destination could not be opened.'),
        })
    }
  }

  function currentAddress() {
    const current = application ? captureAddress(application, accepted) : accepted
    if (!operation?.intent || operation.intent.source === 'incoming') return current
    const pending = operation.intent.address
    return sameWorkspaceOwner(pending, current) ? pending : current
  }

  function sameWorkspaceOwner(left: WorkspaceAddressOwner, right: WorkspaceAddressOwner) {
    const primary = addressEnvironments(
      useEnvironmentsStore.getState().entries,
    ).primaryEnvironmentId
    if ((left.environmentId ?? primary) !== (right.environmentId ?? primary)) return false
    if (left.rejectedEnvironment !== right.rejectedEnvironment) return false
    const leftRoot = parseWorkspaceToken(left.workspace ?? '-')
    const rightRoot = parseWorkspaceToken(right.workspace ?? '-')
    if (leftRoot.kind === 'none') return rightRoot.kind === 'none'
    return (
      leftRoot.kind === 'workspace' &&
      rightRoot.kind === 'workspace' &&
      leftRoot.id === rightRoot.id
    )
  }

  function reconcileResolvedAddress(
    op: Operation,
    owner: EditorWorkspaceStoreApi,
    rootPath: string | null,
  ) {
    if (!op.reconciliations.length || !isCurrent(op)) return
    const intent = reachedIntent(op)
    const address = intent.address
    let next = address
    for (const reconciliation of op.reconciliations) {
      if (reconciliation.owner !== owner) continue
      next = reconciliation.transform(next, rootPath)
    }
    op.reconciliations = []
    if (next !== address) {
      op.reconciled = true
      op.intent = intentForAddress(next, { complete: intent.source === 'command' })
      op.intentEnvironments = useEnvironmentsStore.getState().entries
    }
  }

  function reconcileAddress(
    owner: EditorWorkspaceStoreApi,
    transform: AddressReconciliation['transform'],
  ): Promise<NavigationResult> {
    if (!application?.getEditorForWorkspace(owner)) return Promise.resolve({ status: 'superseded' })
    const current = captureAddress(application, accepted)
    const op = operation
    if (op) {
      op.reconciliations.push({ owner, transform })
      reconcileVisibleAddress(op, current)
      return op.result
    }
    if (application.getSnapshot().editor.workspaceStore !== owner)
      return Promise.resolve({ status: 'superseded' })
    const address = transform(current, owner.getState().rootFolder?.path ?? null)
    const location = buildAddressLocation(router, budgetAddress(address).address)
    if (location.publicHref === router.history.location.href)
      return Promise.resolve({ status: 'applied' })
    return request(() => ({ address, replace: true, preserveTransient: true }))
  }

  function reconcileVisibleAddress(op: Operation, current: Address) {
    if (!application || !op.intent || !sameWorkspaceOwner(op.intent.address, current)) return
    const workspace = application.getSnapshot().editor.workspaceStore
    reconcileResolvedAddress(op, workspace, workspace.getState().rootFolder?.path ?? null)
  }

  function onHistory({ action }: Parameters<Parameters<typeof router.history.subscribe>[0]>[0]) {
    const href = router.history.location.href
    observedIdentity = historyIdentity()
    if (pageLocalEntryDepth(router.history.location.state) !== null) return
    const traversing = action.type === 'BACK' || action.type === 'FORWARD' || action.type === 'GO'
    if (!traversing && publication?.href === href) return
    if (!traversing && operation?.writing && operation.href === href) {
      operation.historyIdentity = historyIdentity()
      operation.writing = false
      return
    }
    const normalizingBoot =
      bootIntentAvailable && action.type === 'REPLACE' && href === initialLocation.publicHref
    if (normalizingBoot) {
      begin('boot', href)
      return
    }
    bootIntentAvailable = false
    begin(traversing ? 'traverse' : 'navigate', href)
  }

  function observe() {
    if (subscriptions.length) return
    subscriptions = [
      router.history.subscribe(onHistory),
      router.subscribe('onBeforeNavigate', () => {
        if (pageLocalEntryDepth(router.history.location.state) !== null) return
        const href = router.history.location.href
        if (publication?.href === href) return
        if (!operation || (operation.href !== null && operation.href !== href))
          begin('navigate', href)
      }),
      router.subscribe('onResolved', () => {
        if (pageLocalEntryDepth(router.history.location.state) !== null) return
        void apply()
      }),
    ]
  }

  function stopObserving() {
    for (const unsubscribe of subscriptions) unsubscribe()
    subscriptions = []
  }

  function pendingOutsideWorkspace(current: Address) {
    if (!operation) return false
    if (operation.href === null) return true
    const pending = reachedIntent(operation).address
    if (operation.reason === 'boot' && pending.workspace === null) return false
    return !sameWorkspaceOwner(pending, current)
  }

  function ownsWorkspace(owner: EditorWorkspaceStoreApi, path: string) {
    if (!application || application.getSnapshot().editor.workspaceStore !== owner) return false
    if (owner.getState().rootFolder?.path !== path) return false
    return !pendingOutsideWorkspace(captureAddress(application, accepted))
  }

  function invalidateWorkspace(
    owner: EditorWorkspaceStoreApi,
    path: string,
    reason: string,
    clear: () => void,
  ) {
    if (!application || application.getSnapshot().editor.workspaceStore !== owner) return
    if (owner.getState().rootFolder?.path !== path) return
    const keepPending = pendingOutsideWorkspace(captureAddress(application, accepted))
    clear()
    accepted = budgetAddress(captureAddress(application, accepted)).address
    writeAddressCache(formatAddress(accepted))
    if (keepPending) return
    cancel()
    publish(unavailableStatus(++generation, router.history.location.href, reason))
  }

  observe()

  return {
    router,
    initial,
    getApplication: () => application,
    ownsWorkspace,
    invalidateWorkspace,
    request,
    reconcileAddress,
    currentAddress,
    getSnapshot: () => status,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    permitsRecentRoot: (snapshot: NavigationStatus) =>
      initial.address.workspace === null &&
      initial.unavailable === null &&
      snapshot.status === 'applied',
    attach(owner: ApplicationRuntime) {
      const retained = pendingHistory ?? detachedHistory
      const resumed =
        retained?.owner === owner && retained.identity === historyIdentity()
          ? captureAddress(owner, accepted)
          : null
      detachedHistory = null
      if (historyIdentity() !== observedIdentity) bootIntentAvailable = false
      observedIdentity = historyIdentity()
      observe()
      application = owner
      stopped = false
      const currentAttachment = ++attachment
      const reason = bootIntentAvailable ? 'boot' : (operation?.reason ?? 'navigate')
      const op = begin(reason, router.history.location.href, 'immediate', 'attach')
      if (resumed) {
        op.intent = intentForAddress(resumed, { complete: true })
        op.intentEnvironments = useEnvironmentsStore.getState().entries
        op.preserveTransient = true
      }
      void router
        .load()
        .then(() => apply(op))
        .catch((error: unknown) => {
          if (isCurrent(op, owner))
            finish(op, {
              status: 'unavailable',
              reason: errorMessage(error, 'This destination could not be opened.'),
            })
        })
      return () => {
        if (application !== owner || attachment !== currentAttachment) return
        detachedHistory = pendingHistory
        cancel()
        stopObserving()
        application = null
      }
    },
    transient(select: (owner: ApplicationRuntime) => void): Promise<NavigationResult> {
      if (!application) return Promise.resolve({ status: 'superseded' })
      if (switchingWorkspace()) return droppedForSwitch('transient')
      cancel(true, { kind: 'transient' })
      select(application)
      publish(appliedStatus(++generation, router.history.location.href, application))
      return Promise.resolve({ status: 'applied' })
    },
    unavailable(reason: string) {
      cancel(false, { kind: 'unavailable' })
      publish(unavailableStatus(++generation, router.history.location.href, reason))
    },
    dispose() {
      stopped = true
      detachedHistory = null
      cancel()
      stopObserving()
      application = null
      listeners.clear()
    },
  }
}
