import { readSettingsMirror } from '@/lib/application/settings-boot-mirror'
import {
  scopedSessionKey,
  type ProjectId,
  type ScopedProjectRef,
  type ScopedWorktreeRef,
} from '@workspace/contracts'
import { selectCurrentWorktree, selectWorktreeAtPath } from '@workspace/client-core/chat/selectors'
import { activeChatProjection } from '@/lib/chat-session/state/active-projection'
import {
  useChatProjectionStore,
  selectChatProjectionSlice,
} from '@/lib/chat-session/state/chat-projection-store'
import { railOrderOverrides } from '@/features/chat-mode/state/rail-order-intents'
import { useSessionMultiSelectStore } from '@/features/chat-mode/state/session-multi-select-store'
import { useSessionRailStore } from '@/features/chat-mode/state/session-rail-store'
import { useSessionReadStore } from '@/lib/session-history/state/read-store'
import { useSessionSearchStore } from '@/features/chat-mode/state/session-search-store'
import { useSessionSelectionStore } from '@/features/chat-mode/state/session-selection-store'
import { currentRailEnvironments } from '@/features/chat-mode/state/rail-environments'
import type { SessionClickIntent } from '@workspace/client-core/chat/rail/multi-select'
import { activeProjectSession } from '@/features/chat-mode/utils/active-session'
import { activeWorktree } from '@/features/chat-mode/utils/active-worktree'
import { sessionRailModel, type SessionRailItem } from '@workspace/client-core/chat/rail/model'
import { useActiveProjectStore } from '@/features/workspace/state/active-project'
import { activeEnvironmentId } from '@/lib/environments/state/domain'
import type { ChatNavigation } from '@/lib/navigation/chat'
import { isPhoneShell } from '@/lib/platform/shell/state/store'
export type SessionTraversalDirection = 'next' | 'previous'
export type SessionOpenOptions = {
  readonly baseWorktree?: ScopedWorktreeRef
}
export async function openSessionRow(
  navigation: Pick<ChatNavigation, 'openChat'>,
  session: SessionRailItem,
) {
  const result = await navigation.openChat({
    environmentId: session.environmentId,
    sessionId: session.id,
    surface: 'main',
  })
  return result.status === 'applied'
}
export function activateSessionRow(
  navigation: Pick<ChatNavigation, 'openChat'>,
  session: SessionRailItem,
  intent: SessionClickIntent,
) {
  const multi = useSessionMultiSelectStore.getState()
  if (intent === 'toggle') {
    multi.toggle(session.ref)
    return true
  }
  if (intent === 'extend') {
    multi.extendTo(
      session.ref,
      visibleSessions().map((item) => item.ref),
    )
    return true
  }
  if (isPhoneShell()) multi.clear()
  else multi.markOnly(session.ref)
  return openSessionRow(navigation, session)
}
export function clearSessionMultiSelect() {
  useSessionMultiSelectStore.getState().clear()
}
export async function startSessionDraft(
  navigation: Pick<ChatNavigation, 'startDraft'>,
  ref: ScopedProjectRef,
  options: SessionOpenOptions = {},
) {
  const base = options.baseWorktree
  if (base && base.environmentId !== ref.environmentId) return false
  const result = await navigation.startDraft(ref, base?.worktreeId)
  return result.status === 'applied'
}
export function startScopedSessionDraft(navigation: Pick<ChatNavigation, 'startDraft'>) {
  const project = draftProject()
  return project ? startProjectDraft(navigation, project) : false
}
function draftProject(): ScopedProjectRef | null {
  const scope = useSessionRailStore.getState().scope
  if (!scope) {
    const projectId = activeProjectId()
    return projectId ? { environmentId: activeEnvironmentId(), projectId } : null
  }
  const group = currentRailModel().projects.find((candidate) => candidate.groupKey === scope)
  if (!group) return null
  // The selected owner wins over the group's representative, so the draft keeps its checkout.
  const { selection } = useSessionSelectionStore.getState()
  if (selection.kind === 'auto') return group.ref
  const selected = group.members.find(
    ({ ref }) =>
      ref.environmentId === selection.environmentId && ref.projectId === selection.projectId,
  )
  return selected?.ref ?? group.ref
}
function startProjectDraft(
  navigation: Pick<ChatNavigation, 'startDraft'>,
  { environmentId, projectId }: ScopedProjectRef,
) {
  const { selection, restored, draftWorktreeId } = useSessionSelectionStore.getState()
  const slice = selectChatProjectionSlice(useChatProjectionStore.getState(), environmentId)
  const resolved = activeProjectSession({
    slice,
    environmentId,
    projectId,
    selection,
    restored,
  })
  const selected = resolved.sessionId ? slice.sessionById[resolved.sessionId] : null
  const worktree = activeWorktree({
    environmentId,
    projectId,
    selection,
    sessionWorktree: selected ? slice.worktreeById[selected.worktreeId] : null,
    draftWorktree: draftWorktreeId ? slice.worktreeById[draftWorktreeId] : null,
    currentWorktree: selectCurrentWorktree(slice, projectId),
  })
  if (!worktree) return false
  return startSessionDraft(
    navigation,
    { environmentId, projectId },
    { baseWorktree: { environmentId, worktreeId: worktree.id } },
  )
}
/** A fresh draft in the workbench's Chat panel, which holds one project's sessions. */
export async function startSidebarSessionDraft(navigation: Pick<ChatNavigation, 'openChat'>) {
  const projectId = activeProjectId()
  if (!projectId) return false

  const result = await navigation.openChat({
    environmentId: activeEnvironmentId(),
    newDraft: true,
    projectId,
    sessionId: null,
    surface: 'sidebar',
  })
  return result.status === 'applied'
}
export function selectAdjacentSession(
  navigation: Pick<ChatNavigation, 'openChat'>,
  direction: SessionTraversalDirection,
) {
  const sessions = visibleSessions()
  if (!sessions.length) return false
  const index = sessions.findIndex((session) => session.key === selectedSessionKey())
  if (index < 0)
    return openSessionAt(navigation, sessions, direction === 'next' ? 0 : sessions.length - 1)
  const step = direction === 'next' ? 1 : -1
  return openSessionAt(navigation, sessions, (index + step + sessions.length) % sessions.length)
}
/** Positions 1–8 open that row; 9 opens the last, as it selects the last tab. */
export function jumpToSession(navigation: Pick<ChatNavigation, 'openChat'>, position: number) {
  const sessions = visibleSessions()
  return openSessionAt(navigation, sessions, position === 9 ? sessions.length - 1 : position - 1)
}
function openSessionAt(
  navigation: Pick<ChatNavigation, 'openChat'>,
  sessions: readonly SessionRailItem[],
  index: number,
) {
  const session = sessions[index]
  if (!session) return false
  return activateSessionRow(navigation, session, 'open')
}
// The rail's displayed order: grouped by project, collapsed groups showing only the active row.
function visibleSessions() {
  return currentRailModel().groups.flatMap((group) => group.sessions)
}
function currentRailModel() {
  const rail = useSessionRailStore.getState()
  const settings = readSettingsMirror()
  return sessionRailModel({
    grouping: {
      mode: settings['chat.projectGrouping'],
      overrides: settings['chat.projectGroupingOverrides'],
    },
    activeSessionKey: selectedSessionKey(),
    collapsedProjectIds: rail.collapsedProjectIds,
    environments: currentRailEnvironments(),
    orderOverrides: railOrderOverrides(),
    query: rail.query,
    scope: rail.scope,
    machineFilter: rail.machineFilter,
    searchMatches:
      useSessionSearchStore.getState().matchedQuery === rail.query.trim()
        ? useSessionSearchStore.getState().matchBySessionKey
        : {},
    seenBySessionKey: useSessionReadStore.getState().seenBySessionKey,
    view: rail.view,
  })
}
function selectedSessionKey() {
  const { selection } = useSessionSelectionStore.getState()
  return selection.kind === 'session' ? scopedSessionKey(selection) : null
}
function activeProjectId(): ProjectId | null {
  const workspaceRoot = useActiveProjectStore.getState().workspaceRoot
  return workspaceRoot !== null
    ? (selectWorktreeAtPath(activeChatProjection(), workspaceRoot)?.projectId ?? null)
    : null
}
