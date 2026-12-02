import { WorkspaceConflictNotificationContext } from '@/features/workspace/state/conflict-notification-context'
import {
  captureFilesystemLocal,
  type FilesystemLocalCapture,
  type SnapshotComparisonRequest,
  type SnapshotComparisonLease,
} from '@/lib/comparisons/snapshot-comparison'
import { confirmedEnvironmentId } from '@/lib/environments/state/domain'
import type { SnapshotComparisonScope } from '@/lib/documents/utils/snapshot-comparison'
import { isPdfFile } from '@/lib/content/pdf-format'
import { supportsTextFile } from '@/lib/files/file-snapshot'
import { materializeFileSnapshot, type FileSnapshot } from '@/lib/files/file-snapshot'
import { parentPath } from '@/lib/documents/utils/path-formatters'
import { startWorkspaceEventStreams } from '@/features/workspace/state/event-streams'
import { subscribeWorkspaceReconnect } from '@/features/workspace/state/reconnect-subscription'
import { startPageSubscription } from '@/lib/state/page-subscription'
import { entryFromResponse } from '@/lib/files/file-system-types'
import type { PickedFsEntry } from '@/lib/files/file-system-types'
import { fileDocumentKey, filesystemPath } from '@/lib/documents/utils/identity'
import { filePathsForTabs } from '@/lib/documents/utils/capabilities'
import type {
  DocumentKey,
  DocumentRef,
  FilesystemPath,
  TabContent,
} from '@/lib/documents/utils/types'
import { useEditorCommands } from '@/features/editor/hooks/use-editor-commands'
import {
  useEditorConflictStoreApi,
  type EditorConflictStoreApi,
} from '@/features/editor/state/conflict-state'
import {
  useEditorDocumentStoreApi,
  type LiveEditorDocument,
} from '@/features/editor/state/document/document-state'
import { useEditorWorkspaceStoreApi } from '@/lib/workbench-layout/workspace-store'
import { toClientError } from '@/lib/errors/client-error-taxonomy'
import { reportError } from '@/lib/error-feedback/client-error-feedback'
import {
  cancelFileSnapshotPath,
  ensureFileSnapshotQuery,
  evictFileSnapshotPath,
  invalidateFileSnapshotPath,
  invalidateFileSnapshotTarget,
  moveFileSnapshotQueryData,
  refetchFileSnapshotPath,
  setFileSnapshotQueryData,
} from '@/lib/files/file-snapshot-query-cache'
import { fetchFile, fetchTree } from '@/lib/files/file-server'
import type { FileResult } from '@/lib/files/file-system-types'
import type { Client } from '@/lib/environments/client'
import { clientForQueryClient, originForQueryClient } from '@/lib/environments/state/query-clients'
import { setWatchCoverage, watchCoverageKey } from '@/lib/state/watch-coverage'
import {
  createDirectoryChurn,
  type DirectoryChurn,
} from '@/features/workspace/utils/directory-churn'
import {
  fileSystemKeys,
  gitKeys,
  isFileMetadataQueryKey,
  isFileSnapshotQueryKey,
} from '@/lib/requests/query-keys'
import { invalidateCheckout } from '@/lib/comparisons/invalidate-checkout'
import { Throttler } from '@tanstack/react-pacer/throttler'
import { toTreePath } from '@/lib/documents/utils/path-formatters'
import { createWideEventScope } from '@/lib/client-logging/wide-event-scope'
import { editorMutationKeys } from '@/features/editor/utils/mutation-keys'
import type { WideEventScope } from '@workspace/observability/scope'
import {
  mayTrustCachedSnapshot,
  planFetchedOpenFileRefresh,
  planWorkspaceFilesystemEvents,
  planWorkspaceReady,
  type WorkspaceEventPlan,
  type WorkspaceFetchedOpenFileOperation,
  type WorkspaceOpenFileOperation,
  type WorkspaceOpenFileRefresh,
  type WorkspaceOpenFileSnapshot,
  type WorkspaceTreeOperation,
} from '@/features/workspace/utils/event-model'
import {
  adoptFilesystemSnapshot,
  dismissFilesystemConflicts,
  markDeletedFilesystemDocument,
  notifyChangedFilesystemConflict,
  notifyRenamedFilesystemConflict,
  type WorkspaceConflictContext,
} from '@/features/workspace/state/event-conflict-adapter'
import {
  patchTreeEntryMetadata,
  replaceDirectoryLoad,
  type TreeModel,
} from '@/lib/files/tree-model'
import {
  focusManager,
  onlineManager,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query'
import { use, useEffect, useEffectEvent } from 'react'
import type { TreeEntry, WatchServerMessage } from '@workspace/contracts'
import {
  useWorkspaceEditEventClassifier,
  useWorkspaceEditInFlightSettler,
  type WorkspaceWriteEventCandidate,
} from '@/lib/workspace-edits/providers/host-context'

export type FilesystemEvent = Extract<
  WatchServerMessage,
  { type: 'created' | 'changed' | 'deleted' | 'renamed' }
>

const EVENT_BATCH_DELAY_MS = 100

const FILE_REFRESH_RETRY_DELAY_MS = 80

const FILE_REFRESH_RETRY_ATTEMPTS = 5

// Leading + trailing throttle so a runaway stream of filesystem events (an
// external tool writing into the workspace) cannot refetch git status on
// every batch.
const GIT_INVALIDATION_THROTTLE_MS = 2_000

export function useWorkspaceEvents(rootFolder: PickedFsEntry | null) {
  const queryClient = useQueryClient()
  const presentConflict = use(WorkspaceConflictNotificationContext)
  const conflictStore = useEditorConflictStoreApi()
  const documentStore = useEditorDocumentStoreApi()
  const workspaceStore = useEditorWorkspaceStoreApi()
  const { discardLiveEditorDocument, renameLiveEditorDocument, selectContent } = useEditorCommands()
  const isOwnWorkspaceEditEvent = useWorkspaceEditEventClassifier()
  const settleInFlightWrite = useWorkspaceEditInFlightSettler()
  const rootPath = rootFolder?.path ?? null
  const applyEvents = useEffectEvent(
    (
      events: FilesystemEvent[],
      signal: AbortSignal,
      currentRootPath: string,
      eventsScope: WideEventScope,
      scheduleGitInvalidation: () => void,
    ) => {
      void (async () => {
        await settleBatchInFlightWrites(events, settleInFlightWrite)
        if (signal.aborted) return
        const documentState = documentStore.getState()
        const workspaceState = workspaceStore.getState()
        await applyWorkspaceEvents({
          conflictStore,
          acquireSnapshotComparison: documentState.acquireSnapshotComparison,
          discardLiveEditorDocument,
          dirtyDocumentKeys: documentState.dirtyDocumentKeys,
          ensureUnsyncedEditorDocument: documentState.ensureUnsyncedEditorDocument,
          events,
          forceReplaceLiveEditorDocument: documentState.forceReplaceLiveEditorDocument,
          getLiveEditorDocument: documentState.getLiveEditorDocument,
          setFileOrphaned: documentState.setFileOrphaned,
          isOwnWorkspaceEditEvent,
          openFilePaths: filePathsForTabs(workspaceState.openTabContents),
          queryClient,
          presentConflict,
          renameLiveEditorDocument,
          rootPath: currentRootPath,
          scheduleGitInvalidation,
          selectContent,
          signal,
          scope: eventsScope,
        })
      })().catch((error: unknown) => {
        if (signal.aborted) return

        eventsScope.warn('Failed to apply workspace filesystem events.', { error })
        reportError(toClientError(error))
      })
    },
  )
  const applyReady = useEffectEvent(
    (
      signal: AbortSignal,
      currentRootPath: string,
      eventsScope: WideEventScope,
      scheduleGitInvalidation: () => void,
      readyFiles?: readonly string[],
    ) => {
      const documentState = documentStore.getState()
      const workspaceState = workspaceStore.getState()

      void applyWorkspaceReady({
        conflictStore,
        acquireSnapshotComparison: documentState.acquireSnapshotComparison,
        discardLiveEditorDocument,
        dirtyDocumentKeys: documentState.dirtyDocumentKeys,
        ensureUnsyncedEditorDocument: documentState.ensureUnsyncedEditorDocument,
        forceReplaceLiveEditorDocument: documentState.forceReplaceLiveEditorDocument,
        getLiveEditorDocument: documentState.getLiveEditorDocument,
        setFileOrphaned: documentState.setFileOrphaned,
        openFilePaths: readyFiles ?? filePathsForTabs(workspaceState.openTabContents),
        queryClient,
        presentConflict,
        readyFilePaths: readyFiles,
        renameLiveEditorDocument,
        rootPath: currentRootPath,
        scheduleGitInvalidation,
        selectContent,
        signal,
        scope: eventsScope,
      }).catch((error: unknown) => {
        if (signal.aborted) return

        eventsScope.warn('Failed to apply workspace ready events.', { error })
        reportError(toClientError(error))
      })
    },
  )

  useEffect(() => {
    if (!rootPath) return

    return startPageSubscription(() => {
      const controller = new AbortController()
      const gitInvalidation = new Throttler(() => invalidateGitState(queryClient), {
        wait: GIT_INVALIDATION_THROTTLE_MS,
      })
      const eventsScope = createWideEventScope({
        action: 'workspace.events.summary',
        area: 'workspace-events',
        path: rootPath,
      })
      const churn = createDirectoryChurn()
      const coverageKey = watchCoverageKey(originForQueryClient(queryClient), rootPath)
      let limited = false
      const queue = createEventQueue((events) => {
        churn.record(events.flatMap((event) => filesystemEventDirectories(event, rootPath)))
        applyEvents(events, controller.signal, rootPath, eventsScope, gitInvalidation.maybeExecute)
      })
      eventsScope.increment('subscription.subscribeCount')

      const streams = startWorkspaceEventStreams({
        client: clientForQueryClient(queryClient),
        rootPath,
        onMessage: (message) => {
          if (message.type === 'ready') {
            eventsScope.increment('subscription.readyCount')
            limited = message.watch?.mode === 'limited'
            if (message.watch) eventsScope.set({ watch: message.watch })
            setWatchCoverage(coverageKey, message.watch)
            applyReady(controller.signal, rootPath, eventsScope, gitInvalidation.maybeExecute)
            return
          }
          if (message.type === 'coverage') {
            eventsScope.increment('subscription.coverageCount')
            eventsScope.set({ watch: message.watch })
            limited = message.watch.mode === 'limited'
            setWatchCoverage(coverageKey, message.watch)
            // What changed below the top level while it was limited arrived nowhere; read it again.
            applyReady(controller.signal, rootPath, eventsScope, gitInvalidation.maybeExecute)
            return
          }
          if (message.type === 'git') {
            eventsScope.increment('subscription.gitStateCount')
            void invalidateCheckout(queryClient, message.path, rootPath)
            return
          }
          if (message.type === 'error') {
            eventsScope.increment('subscription.errorCount')
            eventsScope.warn(message.message, {
              code: message.code,
            })
            reportError(toClientError(message))
            return
          }
          if (
            message.type === 'subscribed' ||
            message.type === 'unsubscribed' ||
            message.type === 'pong'
          ) {
            return
          }

          queue.push(message)
        },
        onFilesReady: (files) => {
          eventsScope.increment('subscription.filesReadyCount')
          applyReady(controller.signal, rootPath, eventsScope, gitInvalidation.maybeExecute, files)
        },
        onError: (error: unknown) => {
          if (controller.signal.aborted) return

          eventsScope.increment('stream.errorCount')
          eventsScope.warn('Workspace event stream failed.', { error })
          reportError(toClientError(error))
        },
        onInterrupted: ({ scope, error, retryInMs }) => {
          eventsScope.increment(`stream.${scope}InterruptionCount`)
          eventsScope.set({
            stream: { lastInterruption: { scope, failed: error !== undefined, retryInMs } },
          })
        },
      })
      // An accepted handshake revives exhausted watches, including windows opened during an outage.
      const unsubscribeReconnect = subscribeWorkspaceReconnect(
        originForQueryClient(queryClient),
        () => streams.resume(),
      )
      const unsubscribeFiles = workspaceStore.subscribe(
        (state) => state.openTabContents,
        (contents) => streams.setFiles(filePathsForTabs(contents)),
        { fireImmediately: true },
      )
      // The stream can outlive an outage that failed the reads its events asked for.
      const unsubscribeOnline = onlineManager.subscribe((online) => {
        if (!online) return
        eventsScope.increment('subscription.onlineResyncCount')
        applyReady(controller.signal, rootPath, eventsScope, gitInvalidation.maybeExecute)
      })
      // A limited root reports only its top level, so coming back to the window rereads the rest.
      const unsubscribeFocus = focusManager.subscribe((focused) => {
        if (!focused || !limited) return
        eventsScope.increment('subscription.focusResyncCount')
        applyReady(controller.signal, rootPath, eventsScope, gitInvalidation.maybeExecute)
      })

      return () => {
        unsubscribeReconnect()
        unsubscribeFocus()
        setWatchCoverage(coverageKey, undefined)
        unsubscribeOnline()
        unsubscribeFiles()
        streams.close()
        controller.abort()
        gitInvalidation.cancel()
        queue.clear()
        eventsScope.increment('subscription.unsubscribeCount')
        recordEventChurn(eventsScope, churn)
        endWorkspaceEventsScope(eventsScope)
      }
    })
  }, [queryClient, rootPath, workspaceStore])

  useEffect(() => {
    return () => dismissFilesystemConflicts(conflictStore)
  }, [conflictStore, rootPath])
}

function endWorkspaceEventsScope(eventsScope: WideEventScope) {
  if (!workspaceEventsScopeHasWork(eventsScope)) return

  eventsScope.end()
}

function workspaceEventsScopeHasWork(eventsScope: WideEventScope) {
  if (eventsScope.count('warningCount') > 0) return true
  if (eventsScope.count('events.eventCount') > 0) return true
  if (eventsScope.count('subscription.readyCount') > 0) return true
  if (eventsScope.count('subscription.errorCount') > 0) return true

  if (eventsScope.count('stream.projectInterruptionCount') > 0) return true
  if (eventsScope.count('stream.filesInterruptionCount') > 0) return true
  return eventsScope.count('stream.errorCount') > 0
}

type WorkspaceEventContext = Omit<
  Parameters<typeof applyWorkspaceEventPlan>[0],
  'plan' | 'ignoreOpenFileRefreshErrors' | 'conflictSources'
> & {
  openFilePaths: readonly string[]
  scope: WideEventScope
}

export async function applyWorkspaceEvents({
  events,
  isOwnWorkspaceEditEvent,
  openFilePaths,
  scope,
  settleInFlightWrite,
  ...context
}: WorkspaceEventContext & {
  events: FilesystemEvent[]
  isOwnWorkspaceEditEvent: (event: WorkspaceWriteEventCandidate) => boolean
  settleInFlightWrite?: (writeId: string) => Promise<void>
}) {
  await settleBatchInFlightWrites(events, settleInFlightWrite)
  if (context.signal.aborted) return
  const conflictSources = captureWorkspaceConflictSources(context, openFilePaths)
  reconcileFileSnapshotsForWorkspaceEvents(
    context.queryClient,
    events,
    openFilePaths,
    context.getLiveEditorDocument,
    isOwnWorkspaceEditEvent,
  )
  for (const path of openFilePaths) {
    if (!isPdfFile(path)) continue
    const affected = events.some(
      (event) =>
        path === event.path ||
        path.startsWith(`${event.path}/`) ||
        (event.type === 'renamed' &&
          (path === event.oldPath || path.startsWith(`${event.oldPath}/`))),
    )
    if (!affected) continue
    await context.queryClient.invalidateQueries({
      queryKey: fileSystemKeys.fileMetadata(path),
      exact: true,
    })
  }
  const plan = planWorkspaceFilesystemEvents({
    events,
    isOwnEvent: isOwnWorkspaceEditEvent,
    openFiles: openFileSnapshots(
      openFilePaths,
      context.dirtyDocumentKeys,
      context.getLiveEditorDocument,
    ),
    rootPath: context.rootPath,
  })
  logWorkspaceEventBatch(scope, events)
  logWorkspaceEventPlan(scope, 'workspace.events.plan', plan)
  await applyWorkspaceEventPlan({ ...context, conflictSources, plan })
}

function settleBatchInFlightWrites(
  events: readonly FilesystemEvent[],
  settleInFlightWrite: ((writeId: string) => Promise<void>) | undefined,
): Promise<void> {
  if (!settleInFlightWrite) return Promise.resolve()
  const writeIds = new Set(events.flatMap((event) => (event.writeId ? [event.writeId] : [])))
  if (writeIds.size === 0) return Promise.resolve()
  return Promise.all(Array.from(writeIds, (writeId) => settleInFlightWrite(writeId))).then(
    () => undefined,
  )
}

function invalidateGitState(queryClient: ReturnType<typeof useQueryClient>) {
  void queryClient.invalidateQueries({ queryKey: gitKeys.all })
}

function reconcileFileSnapshotsForWorkspaceEvents(
  queryClient: ReturnType<typeof useQueryClient>,
  events: readonly FilesystemEvent[],
  openFilePaths: readonly string[],
  getLiveEditorDocument: (key: DocumentKey) => LiveEditorDocument | null,
  isOwnWorkspaceEditEvent: (event: WorkspaceWriteEventCandidate) => boolean,
) {
  const openSet = new Set(openFilePaths)
  const snapshotPaths = cachedFileSnapshotPaths(queryClient)
  const metadataPaths = cachedFileMetadataPaths(queryClient)
  const hasCachedQueries = snapshotPaths.length > 0 || metadataPaths.length > 0

  for (const event of events) {
    if (isOwnWorkspaceEditEvent(event)) continue
    notifyInvalidatedSnapshotTargets(queryClient, event)
    if (!hasCachedQueries) continue
    reconcileCachesForEvent(
      queryClient,
      event,
      openSet,
      getLiveEditorDocument,
      snapshotPaths,
      metadataPaths,
    )
  }
}

function notifyInvalidatedSnapshotTargets(
  queryClient: ReturnType<typeof useQueryClient>,
  event: FilesystemEvent,
) {
  if (event.type === 'renamed') {
    invalidateFileSnapshotTarget(queryClient, event.oldPath)
  }
  invalidateFileSnapshotTarget(queryClient, event.path)
}

function reconcileCachesForEvent(
  queryClient: ReturnType<typeof useQueryClient>,
  event: FilesystemEvent,
  openSet: ReadonlySet<string>,
  getLiveEditorDocument: (key: DocumentKey) => LiveEditorDocument | null,
  snapshotPaths: readonly FilesystemPath[],
  metadataPaths: readonly FilesystemPath[],
) {
  if (event.type === 'deleted') {
    reconcileAffectedSnapshotPaths(
      queryClient,
      event.path,
      openSet,
      getLiveEditorDocument,
      snapshotPaths,
      'evict',
    )
    reconcileAffectedMetadataPaths(queryClient, event.path, openSet, metadataPaths, 'evict')
    return
  }
  if (event.type === 'renamed') {
    reconcileAffectedSnapshotPaths(
      queryClient,
      event.oldPath,
      openSet,
      getLiveEditorDocument,
      snapshotPaths,
      'evict',
    )
    reconcileAffectedSnapshotPaths(
      queryClient,
      event.path,
      openSet,
      getLiveEditorDocument,
      snapshotPaths,
      'invalidate',
    )
    reconcileAffectedMetadataPaths(queryClient, event.oldPath, openSet, metadataPaths, 'evict')
    reconcileAffectedMetadataPaths(queryClient, event.path, openSet, metadataPaths, 'invalidate')
    return
  }
  reconcileAffectedSnapshotPaths(
    queryClient,
    event.path,
    openSet,
    getLiveEditorDocument,
    snapshotPaths,
    'invalidate',
  )
  reconcileAffectedMetadataPaths(queryClient, event.path, openSet, metadataPaths, 'invalidate')
}

function reconcileAffectedSnapshotPaths(
  queryClient: ReturnType<typeof useQueryClient>,
  targetPath: string,
  openSet: ReadonlySet<string>,
  getLiveEditorDocument: (key: DocumentKey) => LiveEditorDocument | null,
  cachedPaths: readonly FilesystemPath[],
  unopenedAction: 'evict' | 'invalidate',
) {
  for (const path of cachedPaths) {
    if (!pathMatchesTarget(path, targetPath)) continue
    if (openSet.has(path)) {
      reconcileOpenSnapshotPath(queryClient, path, getLiveEditorDocument, unopenedAction)
      continue
    }
    if (unopenedAction === 'evict') {
      evictFileSnapshotPath(queryClient, path)
      continue
    }
    invalidateFileSnapshotPath(queryClient, path)
  }
}

function reconcileOpenSnapshotPath(
  queryClient: ReturnType<typeof useQueryClient>,
  path: FilesystemPath,
  getLiveEditorDocument: (key: DocumentKey) => LiveEditorDocument | null,
  unopenedAction: 'evict' | 'invalidate',
) {
  if (unopenedAction === 'evict' || getLiveEditorDocument(fileDocumentKey(path))) {
    cancelFileSnapshotPath(queryClient, path)
    return
  }
  // Tabs still on their first open have no live document yet, so planOpenFileOperations
  // skips them; refetch active observers immediately rather than stranding them idle.
  refetchFileSnapshotPath(queryClient, path)
}

function reconcileAffectedMetadataPaths(
  queryClient: ReturnType<typeof useQueryClient>,
  targetPath: string,
  openSet: ReadonlySet<string>,
  metadataPaths: readonly FilesystemPath[],
  action: 'evict' | 'invalidate',
) {
  for (const path of metadataPaths) {
    if (!pathMatchesTarget(path, targetPath)) continue
    const queryKey = fileSystemKeys.fileMetadata(path)
    if (action === 'evict') {
      queryClient.removeQueries({ exact: true, queryKey, type: 'inactive' })
      if (openSet.has(path) && isPdfFile(path)) continue
      void queryClient.cancelQueries({ exact: true, queryKey })
      void queryClient.invalidateQueries(
        { exact: true, queryKey, refetchType: 'active' },
        { cancelRefetch: true },
      )
      continue
    }
    if (openSet.has(path) && isPdfFile(path)) continue
    void queryClient.invalidateQueries({ exact: true, queryKey, refetchType: 'none' })
  }
}

function reconcileUnopenedFileSnapshotsForReady(
  queryClient: ReturnType<typeof useQueryClient>,
  rootPath: string,
  openFilePaths: readonly string[],
  getLiveEditorDocument: (key: DocumentKey) => LiveEditorDocument | null,
  readyFilePaths?: readonly string[],
) {
  const targets = readyFilePaths ?? [rootPath]
  for (const target of targets) {
    invalidateFileSnapshotTarget(queryClient, target)
  }
  const openSet = new Set(openFilePaths)
  for (const path of cachedFileSnapshotPaths(queryClient)) {
    if (!pathMatchesAnyTarget(path, targets)) continue
    if (!openSet.has(path)) {
      invalidateFileSnapshotPath(queryClient, path)
      continue
    }
    if (!getLiveEditorDocument(fileDocumentKey(path))) {
      refetchFileSnapshotPath(queryClient, path)
    }
  }
  for (const path of cachedFileMetadataPaths(queryClient)) {
    if (!pathMatchesAnyTarget(path, targets)) continue
    if (openSet.has(path) && isPdfFile(path)) continue
    void queryClient.invalidateQueries({
      exact: true,
      queryKey: fileSystemKeys.fileMetadata(path),
      refetchType: 'none',
    })
  }
}

function cachedFileSnapshotPaths(queryClient: ReturnType<typeof useQueryClient>): FilesystemPath[] {
  const paths: FilesystemPath[] = []
  for (const query of queryClient
    .getQueryCache()
    .findAll({ queryKey: fileSystemKeys.fileSnapshots() })) {
    if (!isFileSnapshotQueryKey(query.queryKey)) continue
    paths.push(filesystemPath(query.queryKey[2]))
  }
  return paths
}

function cachedFileMetadataPaths(queryClient: ReturnType<typeof useQueryClient>): FilesystemPath[] {
  const paths: FilesystemPath[] = []
  for (const query of queryClient
    .getQueryCache()
    .findAll({ queryKey: fileSystemKeys.fileMetadataAll() })) {
    if (!isFileMetadataQueryKey(query.queryKey)) continue
    paths.push(filesystemPath(query.queryKey[2]))
  }
  return paths
}

function pathMatchesAnyTarget(path: string, targets: readonly string[]): boolean {
  return targets.some((target) => pathMatchesTarget(path, target))
}

function pathMatchesTarget(path: string, target: string): boolean {
  if (path === target) return true
  if (target === '/') return path.startsWith('/')
  return path.startsWith(`${target}/`)
}

function logWorkspaceEventBatch(scope: WideEventScope, events: readonly FilesystemEvent[]) {
  if (!events.length) return

  scope.increment('events.batchCount')
  scope.increment('events.eventCount', events.length)
  scope.set({
    events: {
      latestBatchTypes: filesystemEventCounts(events),
    },
  })
}

function logWorkspaceEventPlan(
  scope: WideEventScope,
  action: 'workspace.events.plan' | 'workspace.events.ready_plan',
  plan: WorkspaceEventPlan,
) {
  scope.increment('plans.count')
  scope.increment(`plans.${action === 'workspace.events.ready_plan' ? 'readyCount' : 'batchCount'}`)
  scope.increment('plans.openFileOperationCount', plan.openFileOperations.length)
  scope.increment('plans.treeOperationCount', plan.treeOperations.length)
  if (plan.shouldInvalidateGitState) scope.increment('plans.gitInvalidationCount')

  scope.set({
    plans: {
      latestAction: action,
      latestInvalidatesGitState: plan.shouldInvalidateGitState,
      latestOpenFileOperationCount: plan.openFileOperations.length,
      latestTreeOperationCount: plan.treeOperations.length,
    },
  })
}

function filesystemEventCounts(events: readonly FilesystemEvent[]) {
  const counts: Record<string, number> = {}

  for (const event of events) {
    counts[event.type] = (counts[event.type] ?? 0) + 1
  }

  return counts
}

function filesystemEventDirectories(event: FilesystemEvent, rootPath: string): readonly string[] {
  if (event.type === 'renamed') {
    return [parentPath(event.path, rootPath), parentPath(event.oldPath, rootPath)]
  }

  return [parentPath(event.path, rootPath)]
}

// Folded into the summary at scope end (not per batch) because `set` deep-merge
// concatenates arrays — repeated sets of `topDirectories` would grow without
// bound.
function recordEventChurn(scope: WideEventScope, churn: DirectoryChurn) {
  const summary = churn.summary()
  if (!summary) return

  scope.set({ events: { churn: summary } })
}

export async function applyWorkspaceReady({
  openFilePaths,
  readyFilePaths,
  scope,
  ...context
}: WorkspaceEventContext & { readonly readyFilePaths?: readonly string[] }) {
  const conflictSources = captureWorkspaceConflictSources(context, openFilePaths)
  reconcileUnopenedFileSnapshotsForReady(
    context.queryClient,
    context.rootPath,
    openFilePaths,
    context.getLiveEditorDocument,
    readyFilePaths,
  )
  await Promise.all(
    openFilePaths
      .filter((path) => isPdfFile(path))
      .map((path) =>
        context.queryClient.invalidateQueries({
          queryKey: fileSystemKeys.fileMetadata(path),
          exact: true,
        }),
      ),
  )
  const plan = planWorkspaceReady({
    openFiles: openFileSnapshots(
      openFilePaths,
      context.dirtyDocumentKeys,
      context.getLiveEditorDocument,
    ),
    rootPath: context.rootPath,
  })
  logWorkspaceEventPlan(scope, 'workspace.events.ready_plan', plan)
  await applyWorkspaceEventPlan({
    ...context,
    conflictSources,
    ignoreOpenFileRefreshErrors: true,
    plan,
  })
}

async function applyWorkspaceEventPlan({
  conflictStore,
  acquireSnapshotComparison,
  conflictSources,
  discardLiveEditorDocument,
  dirtyDocumentKeys,
  ensureUnsyncedEditorDocument,
  forceReplaceLiveEditorDocument,
  getLiveEditorDocument,
  setFileOrphaned,
  ignoreOpenFileRefreshErrors = false,
  plan,
  queryClient,
  presentConflict,
  renameLiveEditorDocument,
  rootPath,
  scheduleGitInvalidation,
  selectContent,
  signal,
}: {
  acquireSnapshotComparison: (request: SnapshotComparisonRequest) => SnapshotComparisonLease
  conflictSources: WorkspaceConflictSources
  conflictStore: EditorConflictStoreApi
  discardLiveEditorDocument: (document: DocumentRef) => { wasDirty: boolean }
  dirtyDocumentKeys: ReadonlySet<DocumentKey>
  ensureUnsyncedEditorDocument: WorkspaceConflictContext['ensureUnsyncedEditorDocument']
  forceReplaceLiveEditorDocument: (file: FileResult) => { wasDirty: boolean }
  getLiveEditorDocument: (key: DocumentKey) => LiveEditorDocument | null
  setFileOrphaned: WorkspaceConflictContext['setFileOrphaned']
  ignoreOpenFileRefreshErrors?: boolean
  plan: WorkspaceEventPlan
  queryClient: ReturnType<typeof useQueryClient>
  presentConflict?: WorkspaceConflictContext['presentConflict']
  renameLiveEditorDocument: (from: FilesystemPath, to: FilesystemPath) => { wasDirty: boolean }
  rootPath: string
  scheduleGitInvalidation: () => void
  selectContent: (content: TabContent) => void
  signal: AbortSignal
}) {
  const client = conflictSources.client
  const conflictContext: WorkspaceConflictContext = {
    comparisonScope: conflictSources.scope,
    localCaptures: conflictSources.local,
    acquireSnapshotComparison,
    signal,
    client,
    conflictStore,
    discardLiveEditorDocument,
    ensureUnsyncedEditorDocument,
    fetchFile: (path, signal) => fetchFileWithRetry(path, signal, client),
    forceReplaceLiveEditorDocument,
    getLiveEditorDocument,
    setFileOrphaned,
    queryClient,
    presentConflict,
    renameLiveEditorDocument,
    selectContent,
  }

  if (plan.shouldInvalidateGitState) scheduleGitInvalidation()

  await applyTreeOperations(queryClient, rootPath, plan.treeOperations, signal)
  await applyOpenFileOperations({
    conflictContext,
    dirtyDocumentKeys,
    forceReplaceLiveEditorDocument,
    ignoreRefreshErrors: ignoreOpenFileRefreshErrors,
    operations: plan.openFileOperations,
    queryClient,
    signal,
  })
}

async function applyTreeOperations(
  queryClient: ReturnType<typeof useQueryClient>,
  rootPath: string,
  operations: readonly WorkspaceTreeOperation[],
  signal: AbortSignal,
) {
  for (const operation of operations) {
    if (operation.type !== 'patch-changed-tree-entries') continue

    patchChangedTreeEntries(queryClient, rootPath, operation.entries)
  }

  await Promise.all(
    operations.map((operation) =>
      applyTreeRefreshOperation(queryClient, rootPath, operation, signal).catch(() => null),
    ),
  )
}

function patchChangedTreeEntries(
  queryClient: ReturnType<typeof useQueryClient>,
  rootPath: string,
  entries: readonly TreeEntry[],
) {
  if (!entries.length) return

  const rootTreeKey = fileSystemKeys.tree(rootPath)
  queryClient.setQueryData(rootTreeKey, (current: TreeModel | undefined) => {
    if (!current) return current

    return entries.reduce(
      (model, entry) => patchTreeEntryMetadata(model, rootPath, entryFromResponse(entry)),
      current,
    )
  })
}

async function applyTreeRefreshOperation(
  queryClient: ReturnType<typeof useQueryClient>,
  rootPath: string,
  operation: WorkspaceTreeOperation,
  signal: AbortSignal,
) {
  if (operation.type === 'refresh-tree-directory') {
    await refreshTreeDirectory(queryClient, rootPath, operation.path, signal)
    return
  }
  if (operation.type !== 'refresh-ready-tree') return

  // Whatever was listed before the watch attached can miss what changed while it attached.
  const model = queryClient.getQueryData<TreeModel>(fileSystemKeys.tree(rootPath))
  if (!model) {
    await queryClient.invalidateQueries({ queryKey: fileSystemKeys.tree(rootPath), exact: true })
    return
  }
  const directories = Array.from(model?.loadedDirectoryPaths ?? [], (treePath) =>
    treePath ? `${operation.path}/${treePath}` : operation.path,
  )
  await Promise.all(
    [operation.path]
      .concat(directories)
      .map((path) => refreshTreeDirectory(queryClient, rootPath, path, signal)),
  )
}

async function refreshTreeDirectory(
  queryClient: ReturnType<typeof useQueryClient>,
  rootPath: string,
  path: string,
  signal: AbortSignal,
) {
  const rootTreeKey = fileSystemKeys.tree(rootPath)
  const model = queryClient.getQueryData<TreeModel>(rootTreeKey)
  if (!model) return
  if (!shouldRefreshDirectory(model, rootPath, path)) return

  const result = await fetchTree(filesystemPath(path), signal, clientForQueryClient(queryClient))
  queryClient.setQueryData(rootTreeKey, (current: TreeModel | undefined) => {
    if (!current) return current

    return replaceDirectoryLoad(current, rootPath, result)
  })
}

async function applyOpenFileOperations({
  conflictContext,
  dirtyDocumentKeys,
  forceReplaceLiveEditorDocument,
  ignoreRefreshErrors,
  operations,
  queryClient,
  signal,
}: {
  conflictContext: WorkspaceConflictContext
  dirtyDocumentKeys: ReadonlySet<DocumentKey>
  forceReplaceLiveEditorDocument: (file: FileResult) => { wasDirty: boolean }
  ignoreRefreshErrors: boolean
  operations: readonly WorkspaceOpenFileOperation[]
  queryClient: ReturnType<typeof useQueryClient>
  signal: AbortSignal
}) {
  for (const operation of operations) {
    try {
      await applyOpenFileOperation({
        conflictContext,
        dirtyDocumentKeys,
        forceReplaceLiveEditorDocument,
        operation,
        queryClient,
        signal,
      })
    } catch (error) {
      if (ignoreRefreshErrors && operation.type === 'refresh-open-file') continue

      throw error
    }
  }
}

function openFileSnapshots(
  openFilePaths: readonly string[],
  dirtyDocumentKeys: ReadonlySet<DocumentKey>,
  getLiveEditorDocument: (key: DocumentKey) => LiveEditorDocument | null,
): WorkspaceOpenFileSnapshot[] {
  return openFilePaths.map((path) =>
    openFileSnapshot(path, dirtyDocumentKeys, getLiveEditorDocument),
  )
}

function openFileSnapshot(
  path: string,
  dirtyDocumentKeys: ReadonlySet<DocumentKey>,
  getLiveEditorDocument: (key: DocumentKey) => LiveEditorDocument | null,
): WorkspaceOpenFileSnapshot {
  const liveDocument = getLiveEditorDocument(fileDocumentKey(filesystemPath(path)))

  return {
    hasLiveDocument: Boolean(liveDocument),
    isDirty:
      dirtyDocumentKeys.has(fileDocumentKey(filesystemPath(path))) ||
      liveDocument?.buffer.isDirty() === true,
    path,
  }
}

async function applyOpenFileOperation({
  conflictContext,
  dirtyDocumentKeys,
  forceReplaceLiveEditorDocument,
  operation,
  queryClient,
  signal,
}: {
  conflictContext: WorkspaceConflictContext
  dirtyDocumentKeys: ReadonlySet<DocumentKey>
  forceReplaceLiveEditorDocument: (file: FileResult) => { wasDirty: boolean }
  operation: WorkspaceOpenFileOperation
  queryClient: ReturnType<typeof useQueryClient>
  signal: AbortSignal
}) {
  if (operation.type === 'rename-open-file') {
    await applyRenameOpenFileOperation({
      conflictContext,
      dirtyDocumentKeys,
      forceReplaceLiveEditorDocument,
      from: operation.from,
      queryClient,
      signal,
      to: operation.to,
    })
    return
  }
  if (operation.type === 'renamed-conflict') {
    await applyRenamedConflictOperation(operation.localPath, operation.remotePath, conflictContext)
    return
  }

  await applyRefreshOpenFileOperation({
    conflictContext,
    dirtyDocumentKeys,
    forceReplaceLiveEditorDocument,
    queryClient,
    refresh: operation,
    signal,
  })
}

async function applyRefreshOpenFileOperation({
  conflictContext,
  dirtyDocumentKeys,
  forceReplaceLiveEditorDocument,
  queryClient,
  refresh,
  signal,
}: {
  conflictContext: WorkspaceConflictContext
  dirtyDocumentKeys: ReadonlySet<DocumentKey>
  forceReplaceLiveEditorDocument: (file: FileResult) => { wasDirty: boolean }
  queryClient: ReturnType<typeof useQueryClient>
  refresh: WorkspaceOpenFileRefresh
  signal: AbortSignal
}) {
  const path = refresh.path
  // Share reads with the selected-file query. Only that query owns cancellation;
  // subscription teardown stops application without cancelling other consumers.
  if (signal.aborted) return
  if (isPdfFile(path)) {
    await queryClient.invalidateQueries({
      queryKey: fileSystemKeys.fileMetadata(path),
      exact: true,
    })
    return
  }
  await settlePendingSaves(queryClient, fileDocumentKey(filesystemPath(path)), signal)
  if (signal.aborted) return

  const cached = queryClient.getQueryData<FileSnapshot>(fileSystemKeys.fileSnapshot(path))
  const snapshot = await ensureFileSnapshotQuery(queryClient, filesystemPath(path), {
    fetcher: (targetPath, readSignal) => {
      const client = conflictContext.client
      if (refresh.reason === 'deleted') return fetchFile(targetPath, readSignal, client)
      return fetchFileWithRetry(targetPath, readSignal, client)
    },
    // fetchFileWithRetry retries internally; query-level retry would stack.
    retry: false,
    ...(mayTrustCachedSnapshot(refresh, cached?.version) ? {} : { staleTime: 0 }),
  }).catch((error: unknown) => {
    if (signal.aborted) return null
    if (toClientError(error).category !== 'not_found') throw error
    markDeletedFilesystemDocument(filesystemPath(path), conflictContext)
    return null
  })
  if (signal.aborted || !snapshot) return
  const file = materializeFileSnapshot(snapshot)
  conflictContext.setFileOrphaned(fileDocumentKey(filesystemPath(path)), false)

  setFileSnapshotQueryData(queryClient, snapshot)
  const operation = planFetchedOpenFileRefresh({
    baseVersion: liveDocumentVersion(path, conflictContext),
    isDirty: isDirtyLiveDocument(path, dirtyDocumentKeys, conflictContext),
    liveText: liveDocumentText(path, conflictContext),
    path,
    remoteText: supportsTextFile(file) ? file.content : null,
    remoteVersion: file.version,
  })
  applyFetchedOpenFileOperation(operation, file, forceReplaceLiveEditorDocument, conflictContext)
}

function applyFetchedOpenFileOperation(
  operation: WorkspaceFetchedOpenFileOperation,
  file: FileResult,
  forceReplaceLiveEditorDocument: (file: FileResult) => { wasDirty: boolean },
  context: WorkspaceConflictContext,
) {
  if (operation.type === 'unchanged-open-file') return
  if (operation.type === 'changed-conflict') {
    notifyChangedFilesystemConflict(filesystemPath(operation.path), file, context)
    return
  }
  if (!context.getLiveEditorDocument(fileDocumentKey(file.path))) return

  if (!supportsTextFile(file)) {
    adoptFilesystemSnapshot(file.path, file, context)
    return
  }
  forceReplaceLiveEditorDocument(file)
}

async function applyRenameOpenFileOperation({
  conflictContext,
  dirtyDocumentKeys,
  forceReplaceLiveEditorDocument,
  from,
  queryClient,
  signal,
  to,
}: {
  conflictContext: WorkspaceConflictContext
  dirtyDocumentKeys: ReadonlySet<DocumentKey>
  forceReplaceLiveEditorDocument: (file: FileResult) => { wasDirty: boolean }
  from: string
  queryClient: ReturnType<typeof useQueryClient>
  signal: AbortSignal
  to: string
}) {
  const sourceLive = conflictContext.getLiveEditorDocument(fileDocumentKey(filesystemPath(from)))
  const destinationLive = conflictContext.getLiveEditorDocument(fileDocumentKey(filesystemPath(to)))
  if (destinationLive && destinationLive.buffer !== sourceLive?.buffer) {
    // Destination became occupied after planning; refresh both paths instead of clobbering it.
    await applyRefreshOpenFileOperation({
      conflictContext,
      dirtyDocumentKeys,
      forceReplaceLiveEditorDocument,
      queryClient,
      refresh: { path: from, reason: 'deleted', type: 'refresh-open-file' },
      signal,
    })
    await applyRefreshOpenFileOperation({
      conflictContext,
      dirtyDocumentKeys,
      forceReplaceLiveEditorDocument,
      queryClient,
      refresh: { path: to, reason: 'changed', type: 'refresh-open-file' },
      signal,
    })
    return
  }

  // A buffer that turned dirty after planning moves with its unsaved text; nothing is lost.
  conflictContext.renameLiveEditorDocument(filesystemPath(from), filesystemPath(to))
  moveFileSnapshotQueryData(conflictContext.queryClient, filesystemPath(from), filesystemPath(to))
}

async function applyRenamedConflictOperation(
  localPath: string,
  remotePath: string,
  context: WorkspaceConflictContext,
) {
  await notifyRenamedFilesystemConflict(
    filesystemPath(localPath),
    filesystemPath(remotePath),
    context,
  )
}

function pendingSaves(queryClient: QueryClient, key: DocumentKey) {
  return queryClient
    .getMutationCache()
    .findAll({ mutationKey: editorMutationKeys.save(key), status: 'pending' })
}

function settlePendingSaves(queryClient: QueryClient, key: DocumentKey, signal: AbortSignal) {
  if (pendingSaves(queryClient, key).length === 0) return Promise.resolve()

  return new Promise<void>((resolve) => {
    const finish = () => {
      unsubscribe()
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const unsubscribe = queryClient.getMutationCache().subscribe(() => {
      if (pendingSaves(queryClient, key).length === 0) finish()
    })
    signal.addEventListener('abort', finish)
  })
}

function liveDocumentVersion(path: string, context: WorkspaceConflictContext) {
  const sync = context.getLiveEditorDocument(fileDocumentKey(filesystemPath(path)))?.sync
  return sync?.kind === 'file' ? sync.fileVersion : null
}

function liveDocumentText(path: string, context: WorkspaceConflictContext) {
  return (
    context
      .getLiveEditorDocument(fileDocumentKey(filesystemPath(path)))
      ?.buffer.materializeFullText() ?? null
  )
}

async function fetchFileWithRetry(path: string, signal: AbortSignal, client: Client) {
  let lastError: unknown = null

  for (let attempt = 0; attempt < FILE_REFRESH_RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await fetchFile(filesystemPath(path), signal, client)
    } catch (error) {
      lastError = error
      if (signal.aborted) throw error
      await delay(FILE_REFRESH_RETRY_DELAY_MS, signal)
    }
  }

  throw lastError
}

function isDirtyLiveDocument(
  path: string,
  dirtyDocumentKeys: ReadonlySet<DocumentKey>,
  context: WorkspaceConflictContext,
) {
  return (
    dirtyDocumentKeys.has(fileDocumentKey(filesystemPath(path))) ||
    context.getLiveEditorDocument(fileDocumentKey(filesystemPath(path)))?.buffer.isDirty() === true
  )
}

function shouldRefreshDirectory(model: TreeModel, rootPath: string, path: string) {
  if (path === rootPath) return true

  const treePath = toTreePath(path, rootPath)
  return model.loadedDirectoryPaths.has(treePath)
}

function createEventQueue(onFlush: (events: FilesystemEvent[]) => void) {
  let queued: FilesystemEvent[] = []
  const sequences = new Set<number>()
  let timeout: number | null = null

  return {
    clear: () => {
      queued = []
      sequences.clear()
      if (timeout === null) return

      window.clearTimeout(timeout)
      timeout = null
    },
    push: (event: FilesystemEvent) => {
      if (event.sequence !== undefined && sequences.has(event.sequence)) return
      if (event.sequence !== undefined) sequences.add(event.sequence)
      queued.push(event)
      if (timeout !== null) return

      timeout = window.setTimeout(() => {
        const events = queued
        queued = []
        sequences.clear()
        timeout = null
        onFlush(events)
      }, EVENT_BATCH_DELAY_MS)
    },
  }
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }

    const onAbort = () => {
      window.clearTimeout(timeout)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    const timeout = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

type WorkspaceConflictSources = {
  readonly scope: SnapshotComparisonScope
  readonly client: Client
  readonly local: ReadonlyMap<FilesystemPath, FilesystemLocalCapture>
}
function captureWorkspaceConflictSources(
  context: Pick<
    WorkspaceEventContext,
    'queryClient' | 'rootPath' | 'getLiveEditorDocument' | 'conflictStore'
  >,
  paths: readonly string[],
): WorkspaceConflictSources {
  const scope = {
    environmentId: confirmedEnvironmentId(originForQueryClient(context.queryClient)),
    rootPath: filesystemPath(context.rootPath),
  }
  const client = clientForQueryClient(context.queryClient)
  const local = new Map<FilesystemPath, FilesystemLocalCapture>()
  const capturedPaths = paths.concat(
    Object.values(context.conflictStore.getState().conflicts).map((conflict) => conflict.localPath),
  )
  for (const rawPath of capturedPaths) {
    const path = filesystemPath(rawPath)
    if (local.has(path)) continue
    local.set(
      path,
      captureFilesystemLocal(
        path,
        context.getLiveEditorDocument(fileDocumentKey(path))?.buffer ?? null,
      ),
    )
  }
  return { scope, client, local }
}
