import type { PhoneScreen } from '@workspace/client-core/address/grammar'
import type { SessionRailView } from '@workspace/client-core/chat/rail/model'
import type { LogsFilterState } from '@workspace/client-core/logs/filters'
import type {
  EnvironmentId,
  ProjectId,
  ScopedSessionRef,
  SessionId,
  WorktreeId,
} from '@workspace/contracts'
import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import type { ChatSelection } from '@/lib/chat-session/chat-selection'

/**
 * Which workspace `(environmentId, workspaceRoot)` is currently claimed by the route.
 * Keyed by environment so two environments sharing a local path cannot collide, and each
 * claim is a distinct object identity so a slow earlier open can tell when a newer claim
 * superseded it.
 */
export type ActiveWorkspaceClaim = {
  readonly environmentId: EnvironmentId | null
  readonly workspaceRoot: string | null
  /** Set when the open behind this claim gives up: the claim it replaced. */
  abandonedFor?: ActiveWorkspaceClaim
}

export type MainChatRouteState = {
  readonly selection: ChatSelection
  /**
   * True while `selection` came from an address or disk cache rather than a live click,
   * so a missing session settles as unavailable instead of waiting forever.
   */
  readonly restored: boolean
  readonly draftGeneration: number
  readonly draftWorktreeId: WorktreeId | null
}

export type RouteSelectionState = {
  readonly logs: LogsFilterState | null
  readonly settingsCategory: string | null
  readonly railView: SessionRailView
  readonly phoneScreen: PhoneScreen | null
  readonly sidebarChat: ChatSelection
  readonly mainChat: MainChatRouteState
  readonly activeWorkspace: ActiveWorkspaceClaim
}

type ChatSelectionPersistence = {
  readonly read: () => ChatSelection
  readonly write: (selection: ChatSelection) => void
}

const initialActiveWorkspace: ActiveWorkspaceClaim = { environmentId: null, workspaceRoot: null }

const initialMainChat: MainChatRouteState = {
  selection: { kind: 'auto' },
  restored: false,
  draftGeneration: 0,
  draftWorktreeId: null,
}

const routeSelectionStore = createStore<RouteSelectionState>(() => ({
  logs: null,
  settingsCategory: null,
  railView: 'active',
  phoneScreen: null,
  sidebarChat: { kind: 'auto' },
  mainChat: initialMainChat,
  activeWorkspace: initialActiveWorkspace,
}))

const persistenceByEnvironment = new Map<EnvironmentId, ChatSelectionPersistence>()
let restoringMainChat = false

routeSelectionStore.subscribe((state, previous) => {
  if (restoringMainChat) return
  if (state.mainChat.selection === previous.mainChat.selection) return
  const selection = state.mainChat.selection
  const owner = selection.kind === 'auto' ? previous.mainChat.selection : selection
  if (owner.kind === 'auto') return
  persistenceByEnvironment.get(owner.environmentId)?.write(selection)
})

export function useRouteSelection<T>(selector: (state: RouteSelectionState) => T): T {
  return useStore(routeSelectionStore, selector)
}

// --- Logs filters (`log.*`) ---

export function readRouteLogsFilters(fallback: LogsFilterState): LogsFilterState {
  return routeSelectionStore.getState().logs ?? fallback
}

export function setRouteLogsFilters(logs: LogsFilterState | null): void {
  if (routeSelectionStore.getState().logs === logs) return
  routeSelectionStore.setState({ logs })
}

// --- Settings category (`settings=...`) ---

export function readRouteSettingsCategory(): string | null {
  return routeSelectionStore.getState().settingsCategory
}

export function setRouteSettingsCategory(settingsCategory: string | null): void {
  if (routeSelectionStore.getState().settingsCategory === settingsCategory) return
  routeSelectionStore.setState({ settingsCategory })
}

export function useRouteSettingsCategory(): string | null {
  return useStore(routeSelectionStore, (state) => state.settingsCategory)
}

// --- Session rail view (`rail=active|archived`) ---

export function readRouteRailView(): SessionRailView {
  return routeSelectionStore.getState().railView
}

export function setRouteRailView(railView: SessionRailView): void {
  if (routeSelectionStore.getState().railView === railView) return
  routeSelectionStore.setState({ railView })
}

export function useRouteRailView(): SessionRailView {
  return useStore(routeSelectionStore, (state) => state.railView)
}

// --- Phone screen (`screen=...`) ---

export function readRoutePhoneScreen(): PhoneScreen | null {
  return routeSelectionStore.getState().phoneScreen
}

export function setRoutePhoneScreen(phoneScreen: PhoneScreen | null): void {
  if (routeSelectionStore.getState().phoneScreen === phoneScreen) return
  routeSelectionStore.setState({ phoneScreen })
}

export function useRoutePhoneScreen(): PhoneScreen | null {
  return useStore(routeSelectionStore, (state) => state.phoneScreen)
}

// --- Sidebar chat selection (`chat=t/...`) ---

export function readRouteSidebarChat(): ChatSelection {
  return routeSelectionStore.getState().sidebarChat
}

export function setRouteSidebarChat(sidebarChat: ChatSelection): void {
  routeSelectionStore.setState({ sidebarChat })
}

export function useRouteSidebarChat(): ChatSelection {
  return useStore(routeSelectionStore, (state) => state.sidebarChat)
}

// --- Main chat selection (`chat/t/...`) ---

export function readRouteMainChat(): MainChatRouteState {
  return routeSelectionStore.getState().mainChat
}

export function useRouteMainChat<T>(selector: (mainChat: MainChatRouteState) => T): T {
  return useStore(routeSelectionStore, (state) => selector(state.mainChat))
}

export function selectRouteMainSession(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  sessionId: SessionId,
  restored = false,
): void {
  routeSelectionStore.setState((state) => ({
    mainChat: {
      ...state.mainChat,
      restored,
      selection: { kind: 'session', environmentId, projectId, sessionId },
    },
  }))
}

export function startRouteMainDraft(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  worktreeId?: WorktreeId,
  draftId: string = crypto.randomUUID(),
): void {
  routeSelectionStore.setState((state) => ({
    mainChat: {
      draftGeneration: state.mainChat.draftGeneration + 1,
      draftWorktreeId: worktreeId ?? null,
      restored: false,
      selection: { kind: 'draft', environmentId, projectId, draftId },
    },
  }))
}

export function clearRouteMainChat(): void {
  routeSelectionStore.setState((state) => ({
    mainChat: {
      ...state.mainChat,
      draftWorktreeId: null,
      restored: false,
      selection: { kind: 'auto' },
    },
  }))
}

export function releaseRouteMainSession(
  ref: ScopedSessionRef,
  sessionIds: readonly SessionId[],
): void {
  const selection = routeSelectionStore.getState().mainChat.selection
  if (selection.kind !== 'session') return
  if (selection.environmentId !== ref.environmentId || selection.sessionId !== ref.sessionId) return
  const index = sessionIds.indexOf(ref.sessionId)
  const neighbour = index === -1 ? null : (sessionIds[index + 1] ?? sessionIds[index - 1] ?? null)
  if (!neighbour) {
    clearRouteMainChat()
    return
  }
  selectRouteMainSession(selection.environmentId, selection.projectId, neighbour, false)
}

export function registerMainChatPersistence(
  environmentId: EnvironmentId,
  persistence: ChatSelectionPersistence,
): void {
  persistenceByEnvironment.set(environmentId, persistence)
}

export function restoreEnvironmentMainChat(environmentId: EnvironmentId): void {
  const persistence = persistenceByEnvironment.get(environmentId)
  if (!persistence) return
  const selection = persistence.read()
  restoringMainChat = true
  try {
    routeSelectionStore.setState((state) => ({
      mainChat: {
        ...state.mainChat,
        draftWorktreeId: null,
        restored: selection.kind !== 'auto',
        selection,
      },
    }))
  } finally {
    restoringMainChat = false
  }
}

export function restoreRouteMainChat(mainChat: MainChatRouteState): void {
  restoringMainChat = true
  try {
    routeSelectionStore.setState({ mainChat })
  } finally {
    restoringMainChat = false
  }
}

export function resetRouteMainChat(): void {
  clearRouteMainChat()
  for (const persistence of persistenceByEnvironment.values()) persistence.write({ kind: 'auto' })
}

// --- Active workspace claim (`environmentId` + `workspaceRoot`) ---

export function readRouteWorkspace(): ActiveWorkspaceClaim {
  return routeSelectionStore.getState().activeWorkspace
}

export function useRouteWorkspace(): ActiveWorkspaceClaim {
  return useStore(routeSelectionStore, (state) => state.activeWorkspace)
}

export function activeWorkspaceRootForEnvironment(
  claim: ActiveWorkspaceClaim,
  environmentId: EnvironmentId,
): string | null {
  if (claim.workspaceRoot === null) return null
  if (claim.environmentId !== null && claim.environmentId !== environmentId) return null
  return claim.workspaceRoot
}

/** Each activation allocates a fresh claim object so a slow open can tell when it was superseded. */
export function activateRouteWorkspace(
  environmentId: EnvironmentId | null,
  workspaceRoot: string | null,
): ActiveWorkspaceClaim {
  const claim: ActiveWorkspaceClaim = { environmentId, workspaceRoot }
  routeSelectionStore.setState({ activeWorkspace: claim })
  return claim
}

export function holdsRouteWorkspace(claim: ActiveWorkspaceClaim): boolean {
  return routeSelectionStore.getState().activeWorkspace === claim
}

export function releaseRouteWorkspace(
  claim: ActiveWorkspaceClaim,
  previous: ActiveWorkspaceClaim,
): boolean {
  claim.abandonedFor = previous
  if (!holdsRouteWorkspace(claim)) return false
  let target = previous
  while (target.abandonedFor) target = target.abandonedFor
  restoreRouteWorkspace(target)
  return true
}

export function restoreRouteWorkspace(claim: ActiveWorkspaceClaim): void {
  routeSelectionStore.setState({ activeWorkspace: claim })
}
