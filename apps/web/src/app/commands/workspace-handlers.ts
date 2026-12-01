import { readTerminalNamespace } from '@/lib/platform/terminal-namespace'
import { clientForQueryClient, originForQueryClient } from '@/lib/environments/state/query-clients'
import type { QueryClient } from '@tanstack/react-query'

import { filesystemPath } from '@/lib/documents/utils/identity'
import {
  fileOperationDocuments,
  reverseLatestFileOperation,
  type FileOperationRuntime,
} from '@/features/workspace/state/file-operations'
import type { NavigationResult } from '@/lib/navigation/result'
import {
  jumpToSession,
  selectAdjacentSession,
  startScopedSessionDraft,
  startSidebarSessionDraft,
  type SessionTraversalDirection,
} from '@/features/chat-mode/state/session-commands'
import { readRouteMainChat } from '@/lib/navigation/route-selection'
import { setChatModeSessionRailOpen, showChatModeToolTab } from '@/features/chat-mode/utils/panels'
import { downloadSessionTranscript } from '@/features/chat/state/transcript-export'
import {
  undoLatestSessionAction,
  redoLatestSessionAction,
} from '@/features/chat-mode/state/session-undo'
import { documentKey } from '@/lib/documents/utils/identity'
import { runMutation } from '@/lib/requests/mutations/run'
import { copyTextToClipboard } from '@/lib/platform/clipboard'
import { useStudioStore } from '@/lib/appearance/theme-studio/state/studio-store'
import { historyRestoreMutationOptions } from '@/features/editor/state/history/history-mutations'
import { adjacentHistoryState } from '@/features/editor/utils/document/history-navigation'
import {
  documentSourcePath,
  filesystemResource,
  saveCapability,
} from '@/lib/documents/utils/capabilities'
import { documentTab, sameTabContent } from '@/lib/documents/utils/tabs'
import type { DocumentRef, EditorTabRecord, TabId } from '@/lib/documents/utils/types'
import type { EditorDocumentStoreApi } from '@/features/editor/state/document/document-state'
import { nextEditorDiffViewMode } from '@/features/editor/utils/language/diff-view-mode'
import { commitMessageFilePath } from '@/keymap/utils/commit-message-file'
import { focusInsideSidebar } from '@/keymap/utils/sidebar-focus'
import {
  markdownViewOverride,
  setMarkdownViewOverride,
  markdownRenderedPaneOverride,
  setMarkdownRenderedPaneOverride,
} from '@/lib/content/markdown-mode/state/overrides'
import { isMarkdownPath, nextMarkdownView } from '@/lib/content/markdown-mode/utils/mode'
import { readSettingsMirror } from '@/lib/application/settings-boot-mirror'
import { selectionPrompt, type SelectedLines } from '@/keymap/utils/selection-prompt'
import { confirmedEnvironmentId } from '@/lib/environments/state/domain'
import { toTreePath } from '@/lib/documents/utils/path-formatters'
import { resolveSelection } from '@singapore-editor/core/document'
import { serializeComposerMention } from '@workspace/contracts'
import {
  activeEditorTabForWorkbenchPanels,
  openTerminalTabInWorkbenchPanels,
  selectAdjacentTerminalTabInWorkbenchPanels,
  showWorkbenchBottomTab,
  setWorkbenchSidebarOpen,
  showWorkbenchSidebarTab,
  toggleWorkbenchBottomTab,
  WORKBENCH_SIDEBAR_TABS,
  type TerminalTabDirection,
  type WorkbenchPanels,
  type WorkbenchSidebarTab,
} from '@/lib/workbench-layout/panels'
import { killTerminalTab } from '@/features/workbench/state/kill-terminal-tab'
import { fetchFile } from '@/lib/files/file-server'
import { setFileSnapshotQueryData } from '@/lib/files/file-snapshot-query-cache'
import type {
  AsyncCommandSettlement,
  AsyncCommandStart,
  ImmediateCommandDisposition,
} from '@/keymap/state/command-bus'
import {
  focusTargetById,
  focusTargetIdsEqual,
  registeredFocusTarget,
  type FocusDestination,
  type FocusIntent,
  type FocusTargetId,
  type FocusTargetToken,
  type FocusTransitionTicket,
  type FocusTransitionOutcome,
} from '@/lib/focus/state/service'
import { matchesActiveSurface } from '@/lib/focus/utils/active-surface'
import { toggledWorkspaceUiMode } from '@/lib/application/ui-mode'
import { allEditorGroups, activeEditorGroup } from '@/lib/documents/utils/groups'
import type { EditorGroup, GroupEdge } from '@/lib/documents/utils/group-types'
import { groupSplitVerdict } from '@/features/workbench/state/group-geometry'

import type {
  CommandHandlers,
  WorkspaceCommandHandlerContext,
  WorkspaceCommandRuntime,
  WorkspaceCommandSnapshot,
} from './runtime-types'
import type { baseWorkspaceCommands } from '@/keymap/workspace-commands'
import type { ItemPosition } from '@workspace/client-core/commands/item-position'

const handled = { status: 'handled' } as const
const declined = { reason: 'handler-declined', status: 'unhandled' } as const
type StartedCommand = Extract<AsyncCommandStart, { readonly status: 'started' }>

/**
 * Session traversal only means something while the chat layout is the one on screen —
 * in the workbench there is no rail to count rows in and no stage to hand them to.
 */
function runSessionCommand(
  context: WorkspaceCommandHandlerContext,
  run: () => boolean | Promise<boolean>,
) {
  if (context.snapshot.uiMode !== 'chat') return declined

  const result = run()
  if (result instanceof Promise) return operationStart(result)
  return dispositionFor(result)
}

/**
 * A keyboard chat switch leaves focus in the chat's composer, as a tab switch does in the editor.
 * The request lapses once another chat is selected, so a later pointer switch keeps its focus.
 */
function switchSessionCommand(
  context: WorkspaceCommandHandlerContext,
  run: () => boolean | Promise<boolean>,
): StartedCommand | ImmediateCommandDisposition {
  if (context.snapshot.uiMode !== 'chat') return declined

  const { runtime } = context
  const before = selectedChatKey()
  const leaving = runtime.focus.resolveTarget({
    compatible: (target) => target.layout === 'chat' && target.id.kind === 'chat-composer',
  })?.token
  return {
    completion: Promise.resolve(run()).then((accepted) => {
      const rootPath = runtime.workspace.getState().rootFolder?.path
      if (!accepted || !rootPath) return declined
      const destination = selectedChatKey()
      // The old chat's composer stays registered until the new one replaces it.
      const switched = destination !== before
      const id = { key: rootPath, kind: 'chat-composer' } as const
      return transitionStart(
        runtime.focus.request({
          isValid: () =>
            runtime.workspace.getState().uiMode === 'chat' && selectedChatKey() === destination,
          kind: 'match',
          matches: (target) =>
            target.layout === 'chat' &&
            focusTargetIdsEqual(target.id, id) &&
            !(switched && target.token === leaving),
        }),
      ).completion
    }),
    status: 'started',
  }
}

function selectedChatKey() {
  const { selection } = readRouteMainChat()
  if (selection.kind === 'session') return `session:${selection.sessionId}`
  if (selection.kind === 'draft') return `draft:${selection.draftId}`
  return selection.kind
}

function exportSelectedSessionTranscript() {
  const { selection } = readRouteMainChat()
  if (selection.kind !== 'session') return false

  return downloadSessionTranscript(selection, 'markdown').then(() => true)
}

function dispositionFor(accepted: boolean): ImmediateCommandDisposition {
  return accepted ? handled : declined
}

async function revertSelectedEditorDocument(
  documentStore: EditorDocumentStoreApi,
  queryClient: QueryClient,
  activeDocument: DocumentRef | null,
) {
  const resource = filesystemResource(activeDocument)
  if (!resource) return false

  const file = await fetchFile(
    resource.path,
    new AbortController().signal,
    clientForQueryClient(queryClient),
  )
  setFileSnapshotQueryData(queryClient, file)
  documentStore.getState().forceReplaceLiveEditorDocument(file)
  return true
}

function operationStart(operation: Promise<boolean>): StartedCommand {
  return {
    completion: operation.then((accepted) => dispositionFor(accepted)),
    status: 'started',
  }
}

function reverseFileOperationStart(
  { runtime, snapshot }: WorkspaceCommandHandlerContext,
  direction: 'redo' | 'undo',
) {
  const rootPath = snapshot.rootPath
  if (!rootPath) return declined
  const fileOperations: FileOperationRuntime = {
    documents: fileOperationDocuments({
      documentStore: runtime.documents.store,
      queryClient: runtime.documents.queryClient,
      renameLiveEditorDocument: runtime.editor.renameLiveEditorDocument,
      workspaceStore: runtime.workspace,
    }),
    queryClient: runtime.documents.queryClient,
    rootPath: filesystemPath(rootPath),
    workspaceEdits: runtime.workspaceEdits,
  }
  return operationStart(reverseLatestFileOperation(fileOperations, direction))
}

function navigationStart(operation: Promise<NavigationResult>): StartedCommand {
  return afterNavigation(operation, () => handled)
}

function splitActiveEditor(runtime: WorkspaceCommandRuntime, edge: GroupEdge) {
  const panels = runtime.workspace.getState().workbenchPanels
  const group = activeEditorGroup(panels.editorGroups)
  const tab = activeEditorTabForWorkbenchPanels(panels)
  if (!tab || tab.content.kind !== 'document' || tab.content.document.kind === 'search')
    return declined
  if (groupSplitVerdict(group.id, edge) === 'too-small') return declined
  return afterNavigation(
    runtime.editor.placeTab({
      tabId: tab.id,
      mode: 'copy',
      target: { kind: 'edge', groupId: group.id, edge },
    }),
    () => focusActiveSurface(runtime),
  )
}

function focusEditorGroup(runtime: WorkspaceCommandRuntime, index: number) {
  const groups = runtime.workspace.getState().workbenchPanels.editorGroups
  const group = allEditorGroups(groups)[index]
  if (!group) return declined
  return afterNavigation(runtime.editor.setActiveGroup(group.id), () => focusActiveSurface(runtime))
}

function afterNavigation(
  operation: Promise<NavigationResult>,
  next: () => StartedCommand | ImmediateCommandDisposition,
): StartedCommand {
  return {
    status: 'started',
    completion: operation.then((result) => {
      if (result.status === 'superseded')
        return { reason: 'domain-discarded', status: 'cancelled' } as const
      if (result.status === 'unavailable') return declined
      const outcome = next()
      return outcome.status === 'started' ? outcome.completion : outcome
    }),
  }
}

function resolvedOperationStart(operation: Promise<unknown>): StartedCommand {
  return {
    completion: operation.then(() => handled),
    status: 'started',
  }
}

function focusStart(
  runtime: WorkspaceCommandRuntime,
  destination: FocusDestination,
  intent: FocusIntent = 'focus',
  acknowledged: ImmediateCommandDisposition = handled,
): StartedCommand {
  return transitionStart(runtime.focus.request(destination, intent), acknowledged)
}

function transitionStart(
  ticket: FocusTransitionTicket,
  acknowledged: ImmediateCommandDisposition = handled,
): StartedCommand {
  return {
    completion: ticket.completion.then((outcome) => focusSettlement(outcome, acknowledged)),
    status: 'started',
  }
}

function focusIdStart(
  runtime: WorkspaceCommandRuntime,
  id: FocusTargetId,
  intent: FocusIntent = 'focus',
  acknowledged: ImmediateCommandDisposition = handled,
) {
  return focusStart(runtime, focusTargetById(id), intent, acknowledged)
}

// Matched by session id: every tab registers a target for the same root path.
function focusActiveTerminalStart(
  runtime: WorkspaceCommandRuntime,
  rootPath: string,
  panels: WorkbenchPanels,
) {
  const sessionId = panels.activeTerminalTabId
  if (!sessionId) return handled

  return focusIdInLayoutStart(runtime, { kind: 'terminal', rootPath, sessionId }, 'workbench')
}

function selectAdjacentTerminal(
  { runtime, snapshot }: WorkspaceCommandHandlerContext,
  direction: TerminalTabDirection,
) {
  const rootPath = snapshot.rootPath
  if (!rootPath) return declined

  const panels = selectAdjacentTerminalTabInWorkbenchPanels(snapshot.workbenchPanels, direction)
  if (panels === snapshot.workbenchPanels) return declined

  runtime.workspace.getState().setWorkbenchPanels(panels)
  return focusActiveTerminalStart(runtime, rootPath, panels)
}

function focusFileTree(
  { runtime, snapshot }: WorkspaceCommandHandlerContext,
  intent: FocusIntent = 'focus',
) {
  const rootPath = snapshot.rootPath
  if (!rootPath) return declined
  return afterNavigation(
    runtime.navigation.setWorkbenchPanels(
      showWorkbenchSidebarTab(snapshot.workbenchPanels, 'files'),
      runtime.workspace,
      'workbench',
    ),
    () => focusIdInLayoutStart(runtime, { kind: 'file-tree', rootPath }, 'workbench', intent),
  )
}

function focusIdInLayoutStart(
  runtime: WorkspaceCommandRuntime,
  id: FocusTargetId,
  layout: 'chat' | 'workbench',
  intent: FocusIntent = 'focus',
  acknowledged: ImmediateCommandDisposition = handled,
) {
  return focusStart(
    runtime,
    {
      isValid: () => runtime.workspace.getState().uiMode === layout,
      kind: 'match',
      matches: (target) => target.layout === layout && focusTargetIdsEqual(target.id, id),
    },
    intent,
    acknowledged,
  )
}

function focusSettlement(
  outcome: FocusTransitionOutcome,
  acknowledged: ImmediateCommandDisposition,
): AsyncCommandSettlement {
  if (outcome.status === 'acknowledged') return acknowledged
  if (outcome.status === 'superseded') {
    return { reason: 'domain-discarded', status: 'cancelled' }
  }

  return declined
}

function settingStart(
  submission: ReturnType<WorkspaceCommandRuntime['settings']['setTheme']>,
): AsyncCommandStart {
  if (submission.kind === 'noop') return handled

  return {
    completion: submission.settled.then((settlement) => {
      if (settlement === 'acknowledged') return handled
      if (settlement === 'discarded') {
        return { reason: 'domain-discarded', status: 'cancelled' } as const
      }

      return {
        failure: { operationId: submission.mutationId, owner: 'domain' },
        status: 'failed',
      } as const
    }),
    status: 'started',
  }
}

// The chronological history commands: one state either way in sequence order, whatever branch.
function stepHistory(
  { runtime, snapshot }: WorkspaceCommandHandlerContext,
  step: -1 | 1,
): StartedCommand | typeof declined {
  const document = snapshot.activeDocument
  if (!document) return declined
  const live = runtime.documents.store.getState().getLiveEditorDocument(documentKey(document))
  if (!live) return declined
  const target = adjacentHistoryState(live.buffer.getHistoryGraph(), step)
  if (target === null) return declined

  return operationStart(
    runMutation(
      runtime.documents.queryClient,
      historyRestoreMutationOptions(live.key, live.buffer),
      target,
    ),
  )
}

function focusActiveSurface(runtime: WorkspaceCommandRuntime): StartedCommand {
  let workspace = runtime.workspace.getState()
  if (workspace.uiMode === 'chat') {
    if (
      workspace.chatModePanels.activeToolTab !== 'editor' ||
      !workspace.chatModePanels.toolPaneOpen
    )
      return afterNavigation(
        runtime.navigation.setChatModePanels(
          showChatModeToolTab(workspace.chatModePanels, 'editor'),
          runtime.workspace,
        ),
        () => focusActiveSurface(runtime),
      )
  }
  const activeTab = activeEditorTabForWorkbenchPanels(workspace.workbenchPanels)
  if (!activeTab) {
    return focusStart(runtime, {
      isValid: () => false,
      kind: 'match',
      matches: () => false,
    })
  }
  const layout = workspace.uiMode

  const document = activeTab.content.kind === 'document' ? activeTab.content.document : null
  const activeDiffPath =
    document?.kind === 'compare-saved' || document?.kind === 'git-diff'
      ? documentSourcePath(document)
      : null
  const activeSearchRoot = document?.kind === 'search' ? document.root : null
  const identity = {
    diffPath: activeDiffPath,
    layout,
    searchRoot: activeSearchRoot,
    tabId: activeTab.id,
  } as const

  return focusStart(runtime, {
    isValid: () => {
      const current = activeEditorTabForWorkbenchPanels(
        runtime.workspace.getState().workbenchPanels,
      )
      return (
        runtime.workspace.getState().uiMode === layout &&
        current?.id === activeTab.id &&
        sameTabContent(current.content, activeTab.content)
      )
    },
    kind: 'match',
    matches: (target) => matchesActiveSurface(target, identity),
  })
}

function focusAppShell(runtime: WorkspaceCommandRuntime): StartedCommand {
  return focusIdStart(runtime, { kind: 'app-shell' })
}

function focusActiveSurfaceOrShell(runtime: WorkspaceCommandRuntime): StartedCommand {
  if (activeEditorTabForWorkbenchPanels(runtime.workspace.getState().workbenchPanels)) {
    return focusActiveSurface(runtime)
  }

  return focusAppShell(runtime)
}

function focusWorkbench(runtime: WorkspaceCommandRuntime): StartedCommand {
  const last = runtime.focus.getSnapshot().lastCommandTarget
  if (
    last?.layout === 'workbench' &&
    workbenchFocusArea(last.area) &&
    runtime.focus.isRegistered(last.token)
  ) {
    return focusStart(runtime, registeredFocusTarget(last.token))
  }

  return focusActiveSurfaceOrShell(runtime)
}

function workbenchFocusArea(area: string) {
  return !['chat', 'command-palette', 'dialog', 'global', 'settings'].includes(area)
}

function chatFocusStart(
  runtime: WorkspaceCommandRuntime,
  rootPath: string | null,
  layout: 'chat' | 'workbench',
) {
  if (!rootPath) return declined

  return focusIdInLayoutStart(runtime, { key: rootPath, kind: 'chat-composer' }, layout)
}

// Visibility only: the selected panel and outside focus stay as they were.
function toggleWorkbenchSidebar({ runtime, snapshot }: WorkspaceCommandHandlerContext) {
  if (!snapshot.rootPath) return declined

  const panels = setWorkbenchSidebarOpen(
    snapshot.workbenchPanels,
    !snapshot.workbenchPanels.sidebarOpen,
  )
  const stranded = !panels.sidebarOpen && focusInsideSidebar()
  return afterNavigation(
    runtime.navigation.setWorkbenchPanels(panels, runtime.workspace, 'workbench'),
    () => (stranded ? focusActiveSurfaceOrShell(runtime) : handled),
  )
}

function toggleSessionRail({ runtime, snapshot }: WorkspaceCommandHandlerContext) {
  const open = !snapshot.chatModePanels.sessionRailOpen
  const stranded = !open && focusInsideSidebar()
  return afterNavigation(
    runtime.navigation.setChatModePanels(
      setChatModeSessionRailOpen(snapshot.chatModePanels, open),
      runtime.workspace,
    ),
    () => (stranded ? chatFocusStart(runtime, snapshot.rootPath, 'chat') : handled),
  )
}

function addSelectionToChat({ runtime, snapshot }: WorkspaceCommandHandlerContext) {
  const target = chatAttachTarget(runtime, snapshot)
  if (!target || !snapshot.activeTabId) return declined

  const selections = selectedLines(runtime, snapshot.activeTabId)
  if (selections.length === 0) return attachFileMention(runtime, target)
  const text = selectionPrompt(target.path, selections)
  return dispositionFor(runtime.composer.attachText('editor-selection', text, target.destination))
}

function attachFileMention(
  runtime: WorkspaceCommandRuntime,
  target: NonNullable<ReturnType<typeof chatAttachTarget>>,
) {
  const mention = serializeComposerMention(target.path)
  return dispositionFor(runtime.composer.attachText('editor-file', mention, target.destination))
}

// The active file, workspace-relative, and the workspace whose composer should take it.
function chatAttachTarget(runtime: WorkspaceCommandRuntime, snapshot: WorkspaceCommandSnapshot) {
  const path = filesystemResource(snapshot.activeDocument)?.path
  if (!path || !snapshot.rootPath) return null

  return {
    destination: {
      environmentId: confirmedEnvironmentId(originForQueryClient(runtime.documents.queryClient)),
      rootPath: snapshot.rootPath,
    },
    path: toTreePath(path, snapshot.rootPath),
  }
}

function selectedLines(runtime: WorkspaceCommandRuntime, tabId: TabId): readonly SelectedLines[] {
  const documents = runtime.documents.store.getState()
  const view = documents.getEditorView(tabId)
  const live = view ? documents.getLiveEditorDocument(view.documentKey) : null
  if (!view || !live) return []

  const pieces = live.buffer.getSnapshot()
  const text = live.buffer.getTextSnapshot()
  return view.view.getSelections().selections.flatMap((selection) => {
    const { endOffset, startOffset } = resolveSelection(pieces, selection)
    if (startOffset === endOffset) return []
    return [
      {
        startLine: text.lineAt(startOffset) + 1,
        endLine: text.lineAt(endOffset - 1) + 1,
        text: text.readRange(startOffset, endOffset),
      },
    ]
  })
}

/**
 * One key per slot for both screens: the snapshot's layout picks editor tabs or chats,
 * so a user override moves both at once. Hidden from the palette, like next/previous.
 */
export function selectItemHandler(position: ItemPosition, context: WorkspaceCommandHandlerContext) {
  if (context.snapshot.uiMode === 'chat')
    return switchSessionCommand(context, () => jumpToSession(context.runtime.navigation, position))
  const group = activeEditorGroup(context.snapshot.workbenchPanels.editorGroups)
  return selectEditorTab(
    context.runtime,
    group,
    position === 9 ? group.tabs.at(-1) : group.tabs[position - 1],
  )
}

function adjacentItemHandler(direction: SessionTraversalDirection) {
  return (context: WorkspaceCommandHandlerContext) => {
    if (context.snapshot.uiMode === 'chat')
      return switchSessionCommand(context, () =>
        selectAdjacentSession(context.runtime.navigation, direction),
      )
    const group = activeEditorGroup(context.snapshot.workbenchPanels.editorGroups)
    return selectEditorTab(context.runtime, group, adjacentTab(group, direction))
  }
}

// Wraps at both ends, like the session rail.
function adjacentTab(group: EditorGroup, direction: SessionTraversalDirection) {
  const count = group.tabs.length
  if (count === 0) return undefined
  const index = group.tabs.findIndex((tab) => tab.id === group.selectedTabId)
  if (index < 0) return group.tabs[direction === 'next' ? 0 : count - 1]
  const step = direction === 'next' ? 1 : -1
  return group.tabs[(index + step + count) % count]
}

function selectEditorTab(
  runtime: WorkspaceCommandRuntime,
  group: EditorGroup,
  tab: EditorTabRecord | undefined,
) {
  if (!tab) return declined
  return afterNavigation(runtime.editor.selectTab({ groupId: group.id, tabId: tab.id }), () =>
    focusActiveSurface(runtime),
  )
}

// Panels exist only in the workbench; chat has no numbered target for these keys.
export function sidebarPanelHandler(
  position: ItemPosition,
  context: WorkspaceCommandHandlerContext,
) {
  const tab = WORKBENCH_SIDEBAR_TABS[position - 1]
  if (context.snapshot.uiMode !== 'workbench' || !tab) return declined
  return toggleSidebarPanel(context, tab)
}

function toggleSidebarPanel(
  { runtime, snapshot }: WorkspaceCommandHandlerContext,
  tab: WorkbenchSidebarTab,
) {
  const rootPath = snapshot.rootPath
  if (!rootPath) return declined

  const current = snapshot.workbenchPanels
  const showing = current.sidebarOpen && current.activeSidebarTab === tab
  const panels = showing
    ? setWorkbenchSidebarOpen(current, false)
    : showWorkbenchSidebarTab(current, tab)
  const stranded = !panels.sidebarOpen && focusInsideSidebar()
  return afterNavigation(
    runtime.navigation.setWorkbenchPanels(panels, runtime.workspace, 'workbench'),
    () => {
      if (panels.sidebarOpen) return focusSidebarPanel(runtime, rootPath, tab)
      return stranded ? focusActiveSurfaceOrShell(runtime) : handled
    },
  )
}

function focusSidebarPanel(
  runtime: WorkspaceCommandRuntime,
  rootPath: string,
  tab: WorkbenchSidebarTab,
) {
  if (tab === 'chat') return chatFocusStart(runtime, rootPath, 'workbench')
  return focusIdInLayoutStart(runtime, sidebarFocusTarget(rootPath, tab), 'workbench')
}

function sidebarFocusTarget(
  rootPath: string,
  tab: Exclude<WorkbenchSidebarTab, 'chat'>,
): FocusTargetId {
  if (tab === 'git') return { kind: 'git', rootPath }
  if (tab === 'logs') return { kind: 'logs' }
  if (tab === 'search') return { kind: 'search', rootPath, surface: 'sidebar' }
  return { kind: 'file-tree', rootPath }
}

export const workspaceHandlers = {
  'workspace.fixDiagnostic': ({ target }) =>
    target.kind === 'diagnostic' && target.execute() ? handled : declined,
  'workspace.toggleCheckpointChange': ({ target }) =>
    target.kind === 'checkpoint-change' && target.execute() ? handled : declined,
  'workspace.undoWorkspaceEdit': ({ runtime }) => operationStart(runtime.workspaceEdits.undo()),
  'workspace.redoWorkspaceEdit': ({ runtime }) => operationStart(runtime.workspaceEdits.redo()),
  'workspace.undoSessionAction': ({ runtime }) =>
    operationStart(undoLatestSessionAction(runtime.navigation)),
  'workspace.redoSessionAction': ({ runtime }) =>
    operationStart(redoLatestSessionAction(runtime.navigation)),
  'fileTree.undo': (context) => reverseFileOperationStart(context, 'undo'),
  'fileTree.redo': (context) => reverseFileOperationStart(context, 'redo'),
  'workspace.showQuickAccess': ({ invocation, runtime }) =>
    transitionStart(
      runtime.shell.showCommandPalette('', invocation.origin as FocusTargetToken | null),
    ),
  'workspace.showCommandPalette': ({ invocation, runtime }) =>
    transitionStart(
      runtime.shell.showCommandPalette('>', invocation.origin as FocusTargetToken | null),
    ),
  'workspace.selectAppColors': ({ invocation, runtime }) =>
    transitionStart(
      runtime.shell.showCommandPalette('colors ', invocation.origin as FocusTargetToken | null),
    ),
  'workspace.selectThemeBundle': ({ invocation, runtime }) =>
    transitionStart(
      runtime.shell.showCommandPalette('theme ', invocation.origin as FocusTargetToken | null),
    ),
  'workspace.openThemeStudio': ({ runtime }) => {
    const studio = useStudioStore.getState()
    studio.openStudio()
    return focusIdStart(runtime, { kind: 'theme-studio' })
  },
  'workspace.selectWallpaper': ({ invocation, runtime }) =>
    transitionStart(
      runtime.shell.showCommandPalette('wallpaper ', invocation.origin as FocusTargetToken | null),
    ),
  'workspace.runProjectScript': ({ invocation, runtime }) =>
    transitionStart(
      runtime.shell.showCommandPalette('run ', invocation.origin as FocusTargetToken | null),
    ),
  'workspace.switchSession': ({ invocation, runtime }) =>
    transitionStart(
      runtime.shell.showCommandPalette('sess ', invocation.origin as FocusTargetToken | null),
    ),
  'workspace.goToLine': ({ invocation, runtime }) =>
    transitionStart(
      runtime.shell.showCommandPalette(':', invocation.origin as FocusTargetToken | null),
    ),
  'workspace.showUnicodeSettings': ({ invocation, runtime }) =>
    transitionStart(
      runtime.shell.showSettings(invocation.origin as FocusTargetToken | null, 'unicode'),
    ),
  'workspace.showFontSettings': ({ invocation, runtime }) =>
    transitionStart(
      runtime.shell.showSettings(invocation.origin as FocusTargetToken | null, 'font'),
    ),
  'workspace.showWatchSettings': ({ invocation, runtime }) =>
    transitionStart(
      runtime.shell.showSettings(
        invocation.origin as FocusTargetToken | null,
        'files.watchDirectoryLimit',
      ),
    ),
  'workspace.cloneRepository': ({ runtime }) => {
    runtime.shell.showCloneRepository()
    return { status: 'handled' }
  },
  'workspace.startPullRequestSession': ({ runtime }) => {
    runtime.shell.showStartPullRequestSession()
    return { status: 'handled' }
  },
  'workspace.showUsage': ({ invocation, runtime }) =>
    transitionStart(
      runtime.shell.showSettings(invocation.origin as FocusTargetToken | null, 'usage'),
    ),
  'workspace.showMcpServers': ({ invocation, runtime }) =>
    transitionStart(
      runtime.shell.showSettings(invocation.origin as FocusTargetToken | null, 'mcp'),
    ),
  'workspace.showTransparencySettings': ({ invocation, runtime }) =>
    transitionStart(
      runtime.shell.showSettings(invocation.origin as FocusTargetToken | null, 'workbench.surface'),
    ),
  'fileTree.newFile': (context) => focusFileTree(context, 'create-file'),
  'fileTree.newFolder': (context) => focusFileTree(context, 'create-folder'),
  'workspace.showSettings': ({ invocation, runtime }) =>
    transitionStart(
      runtime.shell.showSettings(
        invocation.origin as FocusTargetToken | null,
        undefined,
        invocation.input?.project,
      ),
    ),
  'workspace.openFilePicker': ({ runtime }) => {
    runtime.shell.openPicker()
    return handled
  },
  'workspace.openSearchEditor': ({ runtime, snapshot }) => {
    const rootPath = snapshot.rootPath
    if (!rootPath) return declined

    return afterNavigation(runtime.editor.openSearchEditor(snapshot.rootPath), () =>
      focusActiveSurface(runtime),
    )
  },
  'workspace.quickOpenPreviousEditor': ({ runtime }) => {
    return afterNavigation(runtime.editor.selectPreviousEditor(), () => focusActiveSurface(runtime))
  },
  'workspace.quickOpenView': ({ invocation, runtime }) =>
    transitionStart(
      runtime.shell.showCommandPalette('view ', invocation.origin as FocusTargetToken | null),
    ),
  'workspace.gotoSymbol': ({ invocation, runtime, snapshot }) => {
    if (!filesystemResource(snapshot.activeDocument)) return declined

    return transitionStart(
      runtime.shell.showCommandPalette('@', invocation.origin as FocusTargetToken | null),
    )
  },
  'workspace.showAllEditors': ({ invocation, runtime }) =>
    transitionStart(
      runtime.shell.showCommandPalette('edt ', invocation.origin as FocusTargetToken | null),
    ),
  'workspace.saveFile': ({ runtime, snapshot }) => {
    const document = snapshot.activeDocument
    if (!document || saveCapability(document).kind === 'none') return declined
    return operationStart(runtime.documents.save.save(documentKey(document)))
  },
  'workspace.saveAllFiles': ({ runtime }) =>
    resolvedOperationStart(runtime.documents.save.saveAll()),
  'workspace.compareWithSaved': ({ runtime, snapshot }) => {
    const resource = filesystemResource(snapshot.activeDocument)
    if (!resource) return declined

    return afterNavigation(
      runtime.editor.openTabContent(documentTab({ kind: 'compare-saved', file: resource })),
      () => focusActiveSurface(runtime),
    )
  },
  'workspace.showHistory': ({ runtime, snapshot }) => {
    const resource = filesystemResource(snapshot.activeDocument)
    if (!resource) return declined

    // No editor focus target to chase: the pane owns its own keyboard surface.
    return navigationStart(
      runtime.editor.openTabContent(documentTab({ kind: 'history', file: resource })),
    )
  },
  'workspace.historyBack': (context) => stepHistory(context, -1),
  'workspace.historyForward': (context) => stepHistory(context, 1),
  'workspace.openFileAtHead': ({ runtime, snapshot }) => {
    const resource = filesystemResource(snapshot.activeDocument)
    if (!resource) return declined

    return {
      completion: runtime.files.openFileAtRef(resource.path, 'HEAD').then(async (opened) => {
        if (!opened) return declined

        return focusActiveSurface(runtime).completion
      }),
      status: 'started',
    }
  },
  'workspace.revertFile': ({ runtime, snapshot }) => {
    if (!filesystemResource(snapshot.activeDocument)) return declined

    return operationStart(
      revertSelectedEditorDocument(
        runtime.documents.store,
        runtime.documents.queryClient,
        snapshot.activeDocument,
      ),
    )
  },
  'workspace.reopenClosedEditor': ({ runtime }) => {
    return afterNavigation(runtime.editor.reopenClosedEditor(), () => focusActiveSurface(runtime))
  },
  'workspace.addSelectionToChat': addSelectionToChat,
  'workspace.showSpellingSuggestions': ({ runtime, snapshot }) => {
    if (!snapshot.activeTabId) return declined
    runtime.editorUi.getState().requestTextMenu(snapshot.activeTabId)
    return handled
  },
  'workspace.toggleMarkdownRenderedPane': ({ snapshot }) => {
    const document = snapshot.activeDocument
    const path = filesystemResource(document)?.path
    if (!document || !path || !isMarkdownPath(path)) return declined
    const key = documentKey(document)
    const current =
      markdownRenderedPaneOverride(key) ?? readSettingsMirror()['editor.markdownRenderedPane']
    setMarkdownRenderedPaneOverride(key, !current)
    return handled
  },
  'workspace.cycleMarkdownView': ({ snapshot }) => {
    const document = snapshot.activeDocument
    const path = filesystemResource(document)?.path
    if (!document || !path || !isMarkdownPath(path)) return declined
    const key = documentKey(document)
    const current = markdownViewOverride(key) ?? readSettingsMirror()['editor.markdownView']
    setMarkdownViewOverride(key, nextMarkdownView(current))
    return handled
  },
  'workspace.addFileToChat': ({ runtime, snapshot }) => {
    const target = chatAttachTarget(runtime, snapshot)
    return target ? attachFileMention(runtime, target) : declined
  },
  'workspace.toggleSidebarVisibility': (context) =>
    context.snapshot.uiMode === 'chat'
      ? toggleSessionRail(context)
      : toggleWorkbenchSidebar(context),
  'workspace.togglePanel': ({ runtime, snapshot }) => {
    const rootPath = snapshot.rootPath
    if (!rootPath) return declined

    const workspace = runtime.workspace.getState()
    const revealing = workspace.uiMode !== 'workbench'
    const panels = revealing
      ? showWorkbenchBottomTab(snapshot.workbenchPanels, 'terminal')
      : toggleWorkbenchBottomTab(snapshot.workbenchPanels, 'terminal')
    return afterNavigation(
      runtime.navigation.setWorkbenchPanels(panels, runtime.workspace, 'workbench'),
      () => {
        if (!panels.bottomPanelOpen) return handled
        return focusActiveTerminalStart(runtime, rootPath, panels)
      },
    )
  },
  'workspace.splitEditorRight': ({ runtime }) => splitActiveEditor(runtime, 'right'),
  'workspace.splitEditorDown': ({ runtime }) => splitActiveEditor(runtime, 'bottom'),
  'workspace.moveTabToGroup': ({ runtime }) => {
    const panels = runtime.workspace.getState().workbenchPanels
    const tab = activeEditorTabForWorkbenchPanels(panels)
    if (!tab || allEditorGroups(panels.editorGroups).length < 2) return declined
    runtime.editor.requestMoveTab(tab.id)
    return handled
  },
  'workspace.focusFirstEditorGroup': ({ runtime }) => focusEditorGroup(runtime, 0),
  'workspace.focusSecondEditorGroup': ({ runtime }) => focusEditorGroup(runtime, 1),
  'workspace.focusThirdEditorGroup': ({ runtime }) => focusEditorGroup(runtime, 2),
  'workspace.focusEditor': ({ runtime }) => focusActiveSurface(runtime),
  'workspace.focusFileTree': (context) => focusFileTree(context, 'focus'),
  'workspace.findInFileTree': (context) => focusFileTree(context, 'open-search'),
  'workspace.revealActiveFileInTree': (context) => {
    if (!filesystemResource(context.snapshot.activeDocument)) return declined
    return focusFileTree(context, 'reveal-active')
  },
  'workspace.focusGit': ({ runtime, snapshot }) => {
    const rootPath = snapshot.rootPath
    if (!rootPath) return declined

    return afterNavigation(
      runtime.navigation.setWorkbenchPanels(
        showWorkbenchSidebarTab(snapshot.workbenchPanels, 'git'),
        runtime.workspace,
        'workbench',
      ),
      () => focusIdInLayoutStart(runtime, { kind: 'git', rootPath }, 'workbench'),
    )
  },
  'workspace.copyAddress': ({ runtime }) => {
    return resolvedOperationStart(
      copyTextToClipboard(runtime.navigation.copyAddress().href, 'address'),
    )
  },
  'workspace.navigateBack': ({ runtime }) => {
    runtime.navigation.back()
    return handled
  },
  'workspace.navigateForward': ({ runtime }) => {
    runtime.navigation.forward()
    return handled
  },
  'workspace.revealChat': ({ runtime, snapshot }) => {
    if (snapshot.uiMode !== 'chat') {
      return afterNavigation(
        runtime.navigation.setWorkbenchPanels(
          showWorkbenchSidebarTab(snapshot.workbenchPanels, 'chat'),
          runtime.workspace,
        ),
        () => chatFocusStart(runtime, snapshot.rootPath, snapshot.uiMode),
      )
    }

    return chatFocusStart(runtime, snapshot.rootPath, snapshot.uiMode)
  },
  'workspace.revealTerminal': ({ runtime, snapshot }) => {
    const rootPath = snapshot.rootPath
    if (!rootPath) return declined

    const panels = showWorkbenchBottomTab(snapshot.workbenchPanels, 'terminal')
    return afterNavigation(
      runtime.navigation.setWorkbenchPanels(panels, runtime.workspace, 'workbench'),
      () => focusActiveTerminalStart(runtime, rootPath, panels),
    )
  },
  'workspace.newTerminal': ({ runtime, snapshot }) => {
    const rootPath = snapshot.rootPath
    if (!rootPath) return declined

    const panels = showWorkbenchBottomTab(
      openTerminalTabInWorkbenchPanels(snapshot.workbenchPanels, readTerminalNamespace()),
      'terminal',
    )
    return afterNavigation(
      runtime.navigation.setWorkbenchPanels(panels, runtime.workspace, 'workbench'),
      () => focusActiveTerminalStart(runtime, rootPath, panels),
    )
  },
  'workspace.killTerminal': ({ runtime, snapshot }) => {
    const rootPath = snapshot.rootPath
    const tabId = snapshot.workbenchPanels.activeTerminalTabId
    if (!rootPath || !tabId) return declined

    const queryClient = runtime.documents.queryClient
    const server = {
      client: clientForQueryClient(queryClient),
      origin: originForQueryClient(queryClient),
    }
    const panels = killTerminalTab(snapshot.workbenchPanels, server, rootPath, tabId)
    runtime.workspace.getState().setWorkbenchPanels(panels)
    return focusActiveTerminalStart(runtime, rootPath, panels)
  },
  'workspace.focusNextTerminal': (context) => selectAdjacentTerminal(context, 'next'),
  'workspace.focusPreviousTerminal': (context) => selectAdjacentTerminal(context, 'previous'),
  'workspace.closeCurrentTab': ({ runtime, snapshot }) => {
    if (!snapshot.activeTabId) return declined

    const result = runtime.tabs.requestCloseTab(snapshot.activeTabId)
    if (result.status === 'rejected') return declined
    if (result.status === 'deferred') {
      return focusIdStart(
        runtime,
        { dialogTarget: result.dialogTarget, kind: 'unsaved-dialog' },
        'focus',
        { reason: 'dirty-close', status: 'deferred' },
      )
    }

    return afterNavigation(result.completion, () => focusActiveSurfaceOrShell(runtime))
  },
  'workspace.newChat': ({ runtime, snapshot }) => {
    const start = snapshot.uiMode === 'chat' ? startScopedSessionDraft : startSidebarSessionDraft
    const started = start(runtime.navigation)
    return operationStart(started instanceof Promise ? started : Promise.resolve(started))
  },
  'workspace.acceptCommitMessage': ({ runtime, snapshot }) => {
    const path = commitMessageFilePath(snapshot.activeDocument)
    const tabId = snapshot.activeTabId
    if (!path || !tabId || !snapshot.rootPath || !snapshot.activeDocument) return declined

    // Armed before the save: closing the tab is what commits, and a reload
    // since the file opened would have forgotten that a commit was waiting.
    runtime.git.setPendingMessageFile(snapshot.rootPath, path)
    const saved = runtime.documents.save.save(documentKey(snapshot.activeDocument))
    return operationStart(saved.then((ok) => ok && closeSavedTab(runtime, tabId)))
  },
  'workspace.discardCommitMessage': ({ runtime, snapshot }) => {
    const path = commitMessageFilePath(snapshot.activeDocument)
    if (!path || !snapshot.activeTabId || !snapshot.rootPath) return declined

    runtime.git.setPendingMessageFile(snapshot.rootPath, null)
    runtime.editor.discardAndCloseTab(snapshot.activeTabId)
    return resolvedOperationStart(Promise.resolve())
  },
  'workspace.toggleDiffViewMode': ({ runtime, snapshot }) => {
    // Through the settings write path: the command and the settings page are two
    // front doors onto one value.
    return settingStart(
      runtime.settings.setDiffViewMode(
        nextEditorDiffViewMode(snapshot.diffViewMode),
        'workspace.toggleDiffViewMode',
      ),
    )
  },
  'workspace.toggleUiMode': ({ runtime, snapshot }) => {
    const nextMode = toggledWorkspaceUiMode(snapshot.uiMode)
    return afterNavigation(runtime.navigation.setMode(nextMode, runtime.workspace), () => {
      if (nextMode === 'chat') return chatFocusStart(runtime, snapshot.rootPath, 'chat')
      return focusWorkbench(runtime)
    })
  },
  'workspace.showChatMode': ({ runtime, snapshot }) => {
    return afterNavigation(runtime.navigation.setMode('chat', runtime.workspace), () =>
      chatFocusStart(runtime, snapshot.rootPath, 'chat'),
    )
  },
  'workspace.showWorkbenchMode': ({ runtime }) => {
    return afterNavigation(runtime.navigation.setMode('workbench', runtime.workspace), () =>
      focusWorkbench(runtime),
    )
  },
  'workspace.selectColorMode': ({ invocation, runtime }) =>
    transitionStart(
      runtime.shell.showCommandPalette('color ', invocation.origin as FocusTargetToken | null),
    ),
  'workspace.selectColorTheme': ({ invocation, runtime }) =>
    transitionStart(
      runtime.shell.showCommandPalette('code ', invocation.origin as FocusTargetToken | null),
    ),
  'workspace.setDarkTheme': ({ runtime }) =>
    settingStart(runtime.settings.setTheme('dark', 'workspace.setDarkTheme')),
  'workspace.setLightTheme': ({ runtime }) =>
    settingStart(runtime.settings.setTheme('light', 'workspace.setLightTheme')),
  'workspace.setSystemTheme': ({ runtime }) =>
    settingStart(runtime.settings.setTheme('system', 'workspace.setSystemTheme')),
  'wallpaper.next': ({ runtime }) => operationStart(runtime.settings.nextWallpaper()),
  'workspace.toggleWallpaper': ({ runtime, snapshot }) => {
    // Through the settings write path, not a store setter. The command and the
    // settings page are two front doors onto one value; if they wrote to
    // different places they would disagree the first time either was used.
    return settingStart(
      runtime.settings.setWallpaperEnabled(!snapshot.wallpaperEnabled, 'workspace.toggleWallpaper'),
    )
  },
  'workspace.newSession': (context) =>
    runSessionCommand(context, () => startScopedSessionDraft(context.runtime.navigation)),
  'workspace.exportTranscript': (context) =>
    runSessionCommand(context, exportSelectedSessionTranscript),
  'workspace.nextItem': adjacentItemHandler('next'),
  'workspace.previousItem': adjacentItemHandler('previous'),
  'workspace.toggleSessionRail': (context) => {
    if (context.snapshot.uiMode !== 'chat') return declined
    return toggleSessionRail(context)
  },
} satisfies CommandHandlers<(typeof baseWorkspaceCommands)[number]>

function closeSavedTab(runtime: WorkspaceCommandRuntime, tabId: TabId) {
  runtime.editor.closeTab(tabId)
  return true
}
