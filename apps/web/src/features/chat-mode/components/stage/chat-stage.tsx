import { useHeldUntilReady } from '@/hooks/use-held-until-ready'
import { useSessionRailItem } from '@/hooks/use-session-rail-item'
import { EMPTY_ACTIVITIES } from '@/lib/chat-session/empty-activities'
import { useApplicationRuntime } from '@/hooks/use-application-runtime'
import { confirmedEnvironmentOrigin } from '@/lib/environments/state/domain'
import { useNavigation } from '@/hooks/use-navigation'
import { useChatProjection } from '@/lib/chat-session/hooks/use-chat-projection'
import { useSessionReady } from '@/lib/chat-session/hooks/use-session-ready'
import type { SessionId } from '@workspace/contracts'
import { RenderErrorBoundary } from '@workspace/ui/patterns/render-error-boundary'

import { contextUsageForActivities } from '@workspace/client-core/chat/context-usage'
import { selectChatSessionById } from '@workspace/client-core/chat/selectors'
import { StageBody, type StageBodyViews } from '@/features/chat-mode/components/stage/stage-body'
import type { StageHeaderProps } from '@/features/chat-mode/components/stage/stage-header'
import type { ComponentType } from 'react'
import { useMarkSessionSeen } from '@/features/chat-mode/hooks/use-mark-session-seen'
import type { ChatModeSession } from '@/features/chat-mode/providers/session-context'
import { useSessionSelectionStore } from '@/features/chat-mode/state/session-selection-store'
import { isDraftFor } from '@/features/chat-mode/utils/active-session'
import { sessionVisitAt } from '@workspace/client-core/chat/rail/unread'

export function ChatStage({
  Header,
  Conversation,
  Draft,
  selected,
}: StageBodyViews & {
  readonly Header: ComponentType<StageHeaderProps>
  readonly selected: ChatModeSession
}) {
  const navigation = useNavigation()
  const application = useApplicationRuntime()
  const draftGeneration = useSessionSelectionStore((state) => state.draftGeneration)
  const sessionReady = useSessionReady(selected.transport, selected.activeSession.sessionId)
  const held = useHeldUntilReady(selected, sessionReady)
  const shown =
    held.activeSession.sessionId &&
    held.transport.environmentId === selected.transport.environmentId
      ? held
      : selected
  const { activeSession, transport, error, project, worktree, ready, rootPath } = shown
  const switching = activeSession.sessionId !== selected.activeSession.sessionId
  // Read by id rather than from the provider's list: the archive browser can put a
  // filed-away session on the stage, and that list deliberately excludes them.
  const summary = useChatProjection(
    transport.environmentId,
    (state) => selectChatSessionById(state, activeSession.sessionId) ?? null,
  )
  // Activities carry the provider's context-window snapshots, and only the detail
  // projection has them — the sidebar summary stops at the turn state.
  const activities = useChatProjection(
    transport.environmentId,
    (state) =>
      selectChatSessionById(state, activeSession.sessionId)?.activities ?? EMPTY_ACTIVITIES,
  )
  const session = useSessionRailItem(summary, transport.environmentId)

  useMarkSessionSeen(summary?.id ?? null, summary ? sessionVisitAt(summary) : null)

  function handleSessionCreated(sessionId: SessionId) {
    if (!project) return
    const current = useSessionSelectionStore.getState()
    if (current.draftGeneration !== draftGeneration) return
    const draft = isDraftFor(current.selection, transport.environmentId, project.id)
    const empty =
      current.selection.kind === 'auto' &&
      activeSession.status === 'auto' &&
      activeSession.sessionId === null
    if (!draft && !empty) return
    const owner = application.getSnapshot()
    if (owner?.origin !== confirmedEnvironmentOrigin(transport.environmentId)) return
    if (owner.editor.workspaceStore.getState().rootFolder?.path !== rootPath) return

    void navigation.openChat({
      environmentId: transport.environmentId,
      projectId: project.id,
      sessionId,
      surface: 'main',
      replace: true,
    })
  }

  return (
    <section className='flex h-full min-h-0 min-w-0 flex-col overflow-hidden'>
      <Header
        switching={switching}
        contextUsage={contextUsageForActivities(activities)}
        projectTitle={project?.title ?? null}
        session={session}
      />
      <div className='mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col overflow-hidden'>
        <RenderErrorBoundary
          label='This session'
          resetKeys={[activeSession.status, activeSession.sessionId]}
        >
          <StageBody
            Draft={Draft}
            Conversation={Conversation}
            switching={switching}
            activeSession={activeSession}
            transport={transport}
            project={project}
            worktree={worktree}
            ready={ready}
            rootPath={rootPath}
            onSessionCreated={handleSessionCreated}
          />
        </RenderErrorBoundary>
      </div>
      {error ? (
        <p className='text-destructive text-2xs shrink-0 px-(--density-section-padding) py-(--density-section-gap)'>
          {error}
        </p>
      ) : null}
    </section>
  )
}
